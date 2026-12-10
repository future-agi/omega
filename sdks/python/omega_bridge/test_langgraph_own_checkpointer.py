"""Cloud-only tests: Python LangGraph graphs compiled with their own checkpointer load, run and keep state operations.

LangGraph Platform replaces any checkpointer a graph brings with its own ("Any checkpointer configured for a graph
will be replaced by the one that is automatically configured"). The bridge does the same: every execution already
runs on a copy that carries the adapter-owned SQLite saver, so the user's saver is never touched. A graph compiled
with checkpointer=False carries no persistence promise: it loads and runs, and the state operations stay unadvertised.
Each variant sits in the catalog next to the same graph compiled without a saver. The native oracle is an
independent in-process run of the same graph on its own saver. Real SDK and the existing loopback child.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.util
import io
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
HEAD = '''from typing import Annotated, TypedDict
import operator
import sqlite3
from pathlib import Path
from langgraph.graph import StateGraph, START, END
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.checkpoint.sqlite import SqliteSaver

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def first(state):
    return {"total": 1, "steps": ["first"]}

def middle(state):
    return {"total": 10, "steps": ["middle"]}

def last(state):
    return {"total": 100, "steps": ["last"]}

def build():
    builder = StateGraph(State)
    builder.add_node("first", first)
    builder.add_node("middle", middle)
    builder.add_node("last", last)
    builder.add_edge(START, "first")
    builder.add_edge("first", "middle")
    builder.add_edge("middle", "last")
    builder.add_edge("last", END)
    return builder

user_saver = InMemorySaver()
user_connection = sqlite3.connect(str(Path(__file__).with_name("user.db")), check_same_thread=False)
sqlite_saver = SqliteSaver(user_connection)
agent = build().compile()
'''
VARIANTS = {
    "memory": "own = build().compile(checkpointer=user_saver)\n",
    "sqlite": "own = build().compile(checkpointer=sqlite_saver)\n",
    "factory": "def own_factory():\n    return build().compile(checkpointer=user_saver)\n",
    "inherit": "own = build().compile(checkpointer=True)\n",
}
TARGET = {"memory": "own", "sqlite": "own", "factory": "own_factory", "inherit": "own"}
INPUT = {"total": 0, "steps": []}
EDIT = {"total": 5, "steps": ["edit"]}
CAPABILITIES = ("stateEdit", "checkpointReplay", "threadCopy", "stateEditContinue")
OWN_METHODS = tuple("test_" + name + "_graph_loads_runs_and_keeps_every_state_operation"
                    for name in ("memory", "sqlite", "factory", "inherit"))
OPS_METHODS = tuple("test_" + name + "_replay_fork_copy_run_and_equal_native"
                    for name in ("memory", "sqlite", "factory", "inherit"))
DATA_METHODS = (
    "test_user_sqlite_store_is_byte_identical_after_every_operation",
    "test_user_memory_saver_stays_empty",
    "test_a_repeated_run_id_on_one_thread_does_not_accumulate_exactly_as_native",
    "test_loading_prints_one_notice_per_entry_and_never_mutates_the_export",
    "test_checkpointer_false_loads_and_runs_without_state_operations",
    "test_C08_checkpoint_identity_is_refused_before_graph_execution_without_replay",
)


def envelope(**fields):
    return {"__omega_command__": fields}


def request(runtime, entry, *, thread="t", resume=None, inp=INPUT, **extra):
    return runtime.request("POST", "runs", {
        "runId": "own-" + secrets.token_hex(12), "entryId": entry, "threadId": thread, "input": inp,
        "previous": None, "history": [], "resume": resume, "traceparent": "", "contentLane": True, **extra})


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


async def native_oracle(source, target):
    """The same graph on its own InMemorySaver, in-process: run, history, edit at a past checkpoint, continue."""
    from langgraph.checkpoint.memory import InMemorySaver
    import tempfile
    with tempfile.TemporaryDirectory(prefix="own-oracle-") as directory:
        import types
        module = types.ModuleType("own_oracle_selected")
        module.__file__ = str(Path(directory) / "selected.py")
        sys.modules[module.__name__] = module
        namespace = module.__dict__
        exec(source, namespace)
        graph = namespace["build"]().compile(checkpointer=InMemorySaver())
        config = {"configurable": {"thread_id": "native"}}
        output = await graph.ainvoke(INPUT, config)
        history = [row async for row in graph.aget_state_history(config)]
        past = next(row for row in history if row.next == ("middle",))
        edited = await graph.aupdate_state(past.config, EDIT, as_node="first")
        final = await graph.ainvoke(None, edited)
    sys.modules.pop("own_oracle_selected", None)
    return {"output": output, "shape": [(row.next, row.values) for row in history], "final": final}


async def native_ops(source):
    """Replay from a mid checkpoint, fork with a state edit, with the copy checked against its own source."""
    from langgraph.checkpoint.memory import InMemorySaver
    import tempfile
    import types
    with tempfile.TemporaryDirectory(prefix="own-ops-oracle-") as directory:
        module = types.ModuleType("own_ops_oracle_selected")
        module.__file__ = str(Path(directory) / "selected.py")
        sys.modules[module.__name__] = module
        exec(source, module.__dict__)
        graph = module.__dict__["build"]().compile(checkpointer=InMemorySaver())
        config = {"configurable": {"thread_id": "native"}}
        await graph.ainvoke(INPUT, config)
        past = [row async for row in graph.aget_state_history(config) if row.next == ("middle",)][0]
        replayed = await graph.ainvoke(None, past.config)
        edited = await graph.aupdate_state(past.config, EDIT, as_node="first")
        forked = (await graph.aget_state(edited)).values
    sys.modules.pop("own_ops_oracle_selected", None)
    return {"replay": replayed, "fork": forked}


def post(runtime, path, body):
    """A JSON POST (thread copy answers JSON, not an event stream)."""
    import http.client
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + path, json.dumps(body).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577) or b"null")
    finally:
        connection.close()


def cases():
    class OwnCheckpointer(S.Assertions):
        def project(self, variant, extra=""):
            source = HEAD + VARIANTS[variant] + extra
            graphs = {"plain": "./selected.py:agent", "own": "./selected.py:" + TARGET[variant]}
            return S.project(source, graphs), source

        def entries(self, runtime):
            status, description = runtime.get("describe")
            self.assertEqual(status, 200)
            by_id = {entry["id"]: entry for entry in description["entries"]}
            self.assertEqual(sorted(by_id), ["own", "plain"])
            for entry in by_id.values():
                self.assertNotIn("loadError", entry)
            return by_id

        def discover(self, root):
            try:
                return S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
            except Exception as error:
                self.fail("discovery_refused: " + str(error))

        def final(self, frames, kind="final"):
            return self.terminal(frames, kind)

        def check_variant(self, variant):
            project, source = self.project(variant)
            with project as root:
                native = asyncio.run(native_oracle(source, TARGET[variant]))
                with S.child(root) as runtime:
                    by_id = self.entries(runtime)
                    for name in CAPABILITIES:
                        self.assertEqual(by_id["own"].get(name), by_id["plain"].get(name), name)
                    self.assertTrue(all(by_id["own"].get(name) for name in CAPABILITIES), by_id["own"])
                    for entry in ("plain", "own"):
                        status, frames = request(runtime, entry)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.final(frames)["output"], native["output"], entry)
                    # State edit at a past checkpoint, then edit-and-continue, equal to the native edit.
                    checkpoints = {}
                    for entry in ("plain", "own"):
                        checkpoints[entry] = (self.history(root, entry))
                        self.assertEqual([(tuple(row["next"]), row["values"]) for row in checkpoints[entry]],
                                         native["shape"], entry)
                        past = next(row for row in checkpoints[entry] if tuple(row["next"]) == ("middle",))
                        status, frames = request(runtime, entry, thread="edit", resume=None)
                        past = next(row for row in (self.history(root, entry, "edit"))
                                    if tuple(row["next"]) == ("middle",))
                        status, frames = request(runtime, entry, thread="edit", resume=envelope(
                            update=EDIT, as_node="first", checkpoint_id=past["checkpoint_id"], **{"continue": True}))
                        self.assertEqual(status, 200)
                        self.assertEqual(self.final(frames)["output"], native["final"], entry)

        def check_operations(self, variant):
            project, source = self.project(variant)
            with project as root:
                native = asyncio.run(native_ops(source))
                module = importlib.import_module("selected")
                if variant == "sqlite":
                    module.user_connection.commit()
                    before = sha(root / "user.db")
                with S.child(root) as runtime:
                    self.entries(runtime)
                    outputs = {}
                    for entry in ("plain", "own"):
                        status, frames = request(runtime, entry, thread="src-" + entry)
                        self.assertEqual(status, 200)
                        self.assertNotEqual(frames[-1]["kind"], "error", entry)
                        past = next(row for row in self.history(root, entry, "src-" + entry)
                                    if tuple(row["next"]) == ("middle",))
                        # Replay from the mid checkpoint.
                        status, frames = runtime.request("POST", "threads/src-" + entry + "/replay", {
                            "entryId": entry, "runId": "replay-" + secrets.token_hex(8),
                            "checkpointId": past["checkpoint_id"], "traceparent": "", "contentLane": True})
                        self.assertEqual(status, 200, entry)
                        self.assertEqual(self.final(frames)["output"], native["replay"], entry)
                        # Fork: a state edit at that checkpoint answers the edited values.
                        status, frames = request(runtime, entry, thread="src-" + entry, resume=envelope(
                            update=EDIT, as_node="first", checkpoint_id=past["checkpoint_id"]))
                        self.assertEqual(status, 200, entry)
                        self.assertNotEqual(frames[-1]["kind"], "error", entry)
                        self.assertEqual(self.final(frames)["output"], native["fork"], entry)
                        # Copy, then run on the copy: it continues like a second turn on the same native thread.
                        status, copied = post(runtime, "threads/src-" + entry + "/copy",
                                              {"entryId": entry, "targetThreadId": "copy-" + entry})
                        self.assertEqual((status, copied), (200, {"status": "copied", "threadId": "copy-" + entry}), entry)
                        status, frames = request(runtime, entry, thread="copy-" + entry)
                        self.assertEqual(status, 200)
                        self.assertNotEqual(frames[-1]["kind"], "error", entry)
                        outputs[entry] = self.final(frames)["output"]
                        # The copy continues exactly as its source does.
                        status, frames = request(runtime, entry, thread="src-" + entry)
                        self.assertEqual(self.final(frames)["output"], outputs[entry], entry)
                    self.assertEqual(outputs["own"], outputs["plain"])
                    # Both entries ran every operation; the own-saver entry must give what the plain graph gave.
                if variant == "sqlite":
                    module.user_connection.commit()
                    self.assertEqual(sha(root / "user.db"), before)  # The user's own database is untouched by every operation.

        def history(self, root, entry, thread="t"):
            from omega_bridge.adapters import langgraph as adapter
            catalog = self.discover(root)
            agent = catalog[entry][2]
            parts = S.REGISTRY.state_parts({"entryId": entry, "threadId": thread})
            data = root.joinpath(".data", *parts)
            state = {"threadId": thread, "runId": "history", "dataDir": str(data), "contentLane": True, "entryId": entry}
            self.use(root)
            return asyncio.run(adapter.native_history(agent, state, limit=50))

        def use(self, root):
            """Postgres mode: point the in-process adapter at the deployment's schema, as the bridge child sees it."""
            if not P.is_pg():
                return
            data = root / ".data"
            if P.target(data) is None:
                data.mkdir(parents=True, exist_ok=True)
                S.HARNESS._postgres_uri_path(data)
            S.ADAPTER.persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_POSTGRES_URI_PATH": str(P._uri_file(data))}, "own-checkpointer-test")

    def own_case(variant):
        def method(self):
            self.check_variant(variant)
        return method

    def ops_case(variant):
        def method(self):
            try:
                self.check_operations(variant)
            except Exception:
                if os.environ.get("OWN_DEBUG"):
                    import traceback
                    Path(os.environ["OWN_DEBUG"]).write_text(traceback.format_exc())
                raise
        return method

    for _variant in VARIANTS:
        setattr(OwnCheckpointer, "test_" + _variant + "_replay_fork_copy_run_and_equal_native", ops_case(_variant))
        setattr(OwnCheckpointer, "test_" + _variant + "_graph_loads_runs_and_keeps_every_state_operation",
                own_case(_variant))

    class OwnCheckpointerData(OwnCheckpointer):
        def operate(self, root, runtime):
            status, frames = request(runtime, "own")
            self.assertEqual(self.final(frames)["output"]["total"], 111)
            status, frames = request(runtime, "own", thread="u", resume=None)
            past = next(row for row in (self.history(root, "own", "u")) if tuple(row["next"]) == ("middle",))
            status, frames = request(runtime, "own", thread="u", resume=envelope(
                update=EDIT, as_node="first", checkpoint_id=past["checkpoint_id"]))
            self.assertEqual(status, 200)
            status, frames = request(runtime, "own", thread="u", resume=envelope(
                update=EDIT, as_node="first", checkpoint_id=past["checkpoint_id"], **{"continue": True}))
            self.assertEqual(status, 200)

        def test_user_sqlite_store_is_byte_identical_after_every_operation(self):
            project, _ = self.project("sqlite")
            with project as root:
                module = importlib.import_module("selected")
                database = root / "user.db"
                module.user_connection.commit()
                before = sha(database)
                rows = module.user_connection.execute("SELECT count(*) FROM sqlite_master").fetchone()
                with S.child(root) as runtime:
                    self.entries(runtime)
                    self.operate(root, runtime)
                module.user_connection.commit()
                self.assertEqual(sha(database), before)
                self.assertEqual(module.user_connection.execute("SELECT count(*) FROM sqlite_master").fetchone(), rows)
                state = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "own", "threadId": "t"}))
                if P.is_pg():  # the rows are the deployment's own, under this entry's scoped thread id
                    self.assertTrue(P.thread_checkpoint_rows(state / "checkpoints.sqlite3", "t", entry="own"))
                else:
                    self.assertTrue((state / "checkpoints.sqlite3").is_file())

        def test_user_memory_saver_stays_empty(self):
            project, _ = self.project("memory")
            with project as root:
                module = importlib.import_module("selected")
                catalog = self.discover(root)
                data = root / ".direct"
                data.mkdir()
                from omega_bridge.adapters import langgraph as adapter
                state = {**S.HARNESS.thread_state(data), "entryId": "own"}
                self.use(root)
                for total in (111, 222):  # the bridge store carries the thread across both turns
                    # Every run has its own run id (the platform's run identity is per run); only the thread repeats.
                    frames = asyncio.run(S.HARNESS.collect(adapter, catalog["own"][2], INPUT, {**state, "runId": f"unit-run-{total}"}))
                    self.assertEqual(self.final(frames)["output"]["total"], total)
                self.assertEqual(list(module.user_saver.list(None)), [])
                if P.is_pg():
                    self.assertTrue(P.thread_checkpoint_rows(root / ".data" / "x" / "checkpoints.sqlite3", state["threadId"], entry="own"))
                else:
                    self.assertTrue((data / "checkpoints.sqlite3").is_file())

        def test_a_repeated_run_id_on_one_thread_does_not_accumulate_exactly_as_native(self):
            # C2 (compose-2 carry): why a repeated run id on the same thread gave 111 twice instead of 111, 222. It is the SDK:
            # langgraph 1.2.22 treats a configurable run_id it has already seen on the thread as that run again, so the oracle below
            # (no bridge involved) does the same. The bridge forwards the platform run identity unchanged, and Studio and the
            # platform give every run its own run id, so there is nothing to fix in the product.
            project, source = self.project("memory")
            with project as root:
                module = importlib.import_module("selected")
                catalog = self.discover(root)
                data = root / ".direct"
                data.mkdir()
                from omega_bridge.adapters import langgraph as adapter
                state = S.HARNESS.thread_state(data)

                async def native():
                    from langgraph.checkpoint.memory import InMemorySaver
                    graph = module.build().compile(checkpointer=InMemorySaver())
                    config = {"configurable": {"thread_id": "t", "run_id": "same-run"}}
                    return [(await graph.ainvoke(INPUT, config))["total"] for _ in range(2)]
                self.assertEqual(asyncio.run(native()), [111, 111])
                totals = [self.final(asyncio.run(S.HARNESS.collect(adapter, catalog["own"][2], INPUT, {**state, "runId": "same-run"})))["output"]["total"]
                          for _ in range(2)]
                self.assertEqual(totals, [111, 111])

        def test_loading_prints_one_notice_per_entry_and_never_mutates_the_export(self):
            project, _ = self.project("memory")
            with project as root:
                module = importlib.import_module("selected")
                saver, channels = module.own.checkpointer, module.own.channels
                captured = io.StringIO()
                with contextlib.redirect_stderr(captured):
                    catalog = self.discover(root)
                self.assertEqual(sorted(catalog), ["own", "plain"])
                lines = [line for line in captured.getvalue().splitlines() if "own checkpointer" in line]
                self.assertEqual(lines, ["graph own: own checkpointer (InMemorySaver) replaced; threads live in the bridge store"])
                self.assertIs(module.own.checkpointer, saver)
                self.assertIs(saver, module.user_saver)
                self.assertIs(module.own.channels, channels)

        def test_checkpointer_false_loads_and_runs_without_state_operations(self):
            source = HEAD + "own = build().compile(checkpointer=False)\n"
            with S.project(source, {"plain": "./selected.py:agent", "own": "./selected.py:own"}) as root:
                with S.child(root) as runtime:
                    by_id = self.entries(runtime)
                    for name in CAPABILITIES:
                        self.assertNotIn(name, by_id["own"], name)
                    status, frames = request(runtime, "own")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.final(frames)["output"]["total"], 111)

        def test_C08_checkpoint_identity_is_refused_before_graph_execution_without_replay(self):
            source = HEAD.replace('def first(state):', 'def first(state):\n'
                                  '    Path(__file__).with_name("node-ran").touch()')
            source += "own = build().compile(checkpointer=False)\n"
            graphs = {"plain": "./selected.py:agent", "own": "./selected.py:own"}
            with S.project(source, graphs) as root, S.child(root) as runtime:
                self.assertNotIn("checkpointReplay", self.entries(runtime)["own"])
                self.assertEqual(request(runtime, "own", checkpointIdentity=True),
                                 (400, {"error": "Invalid run request"}))
                self.assertFalse((root / "node-ran").exists())

                status, frames = request(runtime, "own")
                self.assertEqual(status, 200)
                self.assertEqual(self.final(frames)["output"]["total"], 111)
                self.assertTrue((root / "node-ran").is_file())

    return OwnCheckpointer, OwnCheckpointerData


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_own_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    own, data = cases()
    selected = [(own, name) for name in OWN_METHODS + OPS_METHODS] + [(data, name) for name in DATA_METHODS]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-own-checkpointer-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; real SDK; no Studio/deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR own_checkpointer_fixture", flush=True)
        raise SystemExit(2)
