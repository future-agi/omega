"""Cloud-only RED: replay from a SUBGRAPH's own checkpoint, as native (#8813 item c); real pinned SDK, SQLite and child.

Native behaviour (plain langgraph 1.2.22 + sqlite saver, child compiled with checkpointer=True, observed by the
oracle below): `parent.ainvoke(None, {thread_id, checkpoint_ns: "sub", checkpoint_id: <the child's own id>})`
resolves that namespaced checkpoint, finishes the run from it and writes no new ROOT checkpoint. The bridge's
replay() has no namespace (it calls _native_store without allow_subgraphs and looks up checkpoint_ns "") and refuses.
This is RED on cc2b2c50: the fix needs adapters/langgraph.py replay(), the bootstrap replay body
(checkpoint_ns) and the studio-adapter-bridge capability (protocol.ts/events.ts/client.ts) -- see the report.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
import _pg_reads as P  # noqa: E402

S = None
SOURCE = '''import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

child = StateGraph(State)
child.add_node("one", lambda state: {"steps": ["one"]})
child.add_node("two", lambda state: {"steps": ["two"]})
child.add_edge(START, "one")
child.add_edge("one", "two")
child.add_edge("two", END)
outer = StateGraph(State)
outer.add_node("sub", child.compile(checkpointer=True))
outer.add_node("after", lambda state: {"steps": ["after"]})
outer.add_edge(START, "sub")
outer.add_edge("sub", "after")
outer.add_edge("after", END)
agent = outer.compile()
'''
GRAPHS = {"chosen": "./selected.py:agent"}


def pause_source(own):
    """Child node `two` calls interrupt(); `own` selects checkpointer=True (bare namespace) or the inherited one (name:task)."""
    return '''import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

def two(state):
    return {"steps": ["two:" + str(interrupt("ask-two"))]}

child = StateGraph(State)
child.add_node("one", lambda state: {"steps": ["one"]})
child.add_node("two", two)
child.add_edge(START, "one")
child.add_edge("one", "two")
child.add_edge("two", END)
outer = StateGraph(State)
outer.add_node("sub", child.compile(CHECKPOINTER))
outer.add_node("after", lambda state: {"steps": ["after"]})
outer.add_edge(START, "sub")
outer.add_edge("sub", "after")
outer.add_edge("after", END)
agent = outer.compile()
'''.replace("CHECKPOINTER", "checkpointer=True" if own else "")


BREAKPOINT_SOURCE = '''import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

builder = StateGraph(State)
builder.add_node("a", lambda state: {"steps": ["a"]})
builder.add_node("b", lambda state: {"steps": ["b"]})
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("b", END)
agent = builder.compile(interrupt_before=["b"])
'''


def scope(root):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}))


async def native(database):
    """The same program on plain langgraph: replay from the child's own checkpoint (steps == ['one'])."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    import types

    module = types.ModuleType("_subgraph_replay_oracle")
    sys.modules[module.__name__] = module
    exec(SOURCE, module.__dict__)
    namespace = module.__dict__
    async with P.checkpoint_saver(database) as saver:
        graph = namespace["outer"].compile(checkpointer=saver)
        config = {"configurable": {"thread_id": "stable"}}
        await graph.ainvoke({"steps": []}, config)
        rows = [row async for row in saver.alist(config)]
        target = [row for row in rows if row.config["configurable"]["checkpoint_ns"] == "sub"
                  and row.checkpoint["channel_values"].get("steps") == ["one"]][0]
        roots = lambda items: sum(1 for item in items if not item.config["configurable"]["checkpoint_ns"])
        output = await graph.ainvoke(None, target.config)
        after = [row async for row in saver.alist(config)]
        return {"output": output, "root_before": roots(rows), "root_after": roots(after)}


@contextlib.contextmanager
def as_deployment(root):
    """Postgres mode: run in-process adapter calls against the bridge child's deployment schema exactly as the child
    process configures it (persistence.configure on the child's own URI file); SQLite mode: no-op."""
    if not P.is_pg():
        yield
        return
    data = root.joinpath(".data").resolve()
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    uri_file = P._uri_file(data) or Path(S.HARNESS._postgres_uri_path(data))
    persistence = S.ADAPTER.persistence
    saved = dict(persistence._ACTIVE)
    persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_POSTGRES_URI_PATH": str(uri_file)}, data)
    try:
        yield
    finally:
        persistence._ACTIVE.update(saved)


async def bridge_replay(root, checkpoint_id):
    with as_deployment(root):
        return await _bridge_replay(root, checkpoint_id)


async def _bridge_replay(root, checkpoint_id):
    events = S.ADAPTER.replay(importlib.import_module("selected").agent, None,
        {"dataDir": str(scope(root)), "entryId": "chosen", "threadId": "stable", "runId": "subgraph-replay",
         "resume": None, "contentLane": True, "checkpoint_ns": "sub"}, checkpoint_id=checkpoint_id)
    try:
        return [frame async for frame in events]
    finally:
        await events.aclose()


async def sub_checkpoint(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with P.checkpoint_saver(database) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": "stable"}})]
        return [row.config["configurable"]["checkpoint_id"] for row in rows
                if row.config["configurable"]["checkpoint_ns"] == "sub"
                and row.checkpoint["channel_values"].get("steps") == ["one"]][0]


async def root_count(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with P.checkpoint_saver(database) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": "stable", "checkpoint_ns": ""}})]
        return len(rows)


def run_body(**fields):
    return {"runId": "r-" + os.urandom(6).hex(), "entryId": "chosen", "threadId": "stable", "input": {"steps": []},
            "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": True, **fields}


async def namespaced_checkpoint(database, own):
    """The child's own checkpoint whose steps are ['one'] (a bare `sub`, or the inherited `sub:<task id>`)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with P.checkpoint_saver(database) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": "stable"}})]
        for row in rows:
            ns = row.config["configurable"]["checkpoint_ns"]
            if ns and (ns == "sub") == own and row.checkpoint["channel_values"].get("steps") == ["one"]:
                return ns, row.config["configurable"]["checkpoint_id"]
    raise AssertionError("namespaced_checkpoint_missing")


async def head_id(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with P.checkpoint_saver(database) as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable", "checkpoint_ns": ""}})
        return saved.config["configurable"]["checkpoint_id"]


async def all_rows(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with P.checkpoint_saver(database) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": "stable"}})]
        return sorted((row.config["configurable"]["checkpoint_ns"], row.config["configurable"]["checkpoint_id"],
                       json.dumps(row.checkpoint["channel_values"], sort_keys=True, default=str),
                       json.dumps(row.pending_writes, default=str)) for row in rows)


async def native_pause_replay(database, own):
    """Plain langgraph: pause, replay from the child's checkpoint, the pending interrupt, then resume to the end."""
    import types
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    module = types.ModuleType("_subgraph_pause_oracle")
    sys.modules[module.__name__] = module
    exec(pause_source(own).replace("outer.compile()", "outer"), module.__dict__)
    async with P.checkpoint_saver(database) as saver:
        graph = module.outer.compile(checkpointer=saver) if hasattr(module.outer, "compile") else module.outer
        config = {"configurable": {"thread_id": "stable"}}
        first = await graph.ainvoke({"steps": []}, config)
        rows = [row async for row in saver.alist(config)]
        target = [row for row in rows if row.config["configurable"]["checkpoint_ns"]
                  and row.checkpoint["channel_values"].get("steps") == ["one"]][0]
        replayed = await graph.ainvoke(None, target.config)
        snapshot = await graph.aget_state(config, subgraphs=True)
        final = await graph.ainvoke(Command(resume="B"), config)
        return {"first": first["__interrupt__"][0].value, "replayed": replayed["__interrupt__"][0].value,
                "pending": [[task.name, [pause.value for pause in task.interrupts]] for task in snapshot.tasks],
                "final": final}


def cases():
    class SubgraphReplay(S.Assertions):
        def pause_then_replay_then_resume(self, own, restart):
            source = pause_source(own)
            with S.project(source, GRAPHS) as root:
                expected = asyncio.run(native_pause_replay(root / "oracle.sqlite3", own))
                self.assertEqual(expected["replayed"], "ask-two")
                self.assertEqual(expected["pending"], [["sub", ["ask-two"]]])
                self.assertEqual(expected["final"], {"steps": ["one", "two:B", "after"]})
                with contextlib.ExitStack() as stack:
                    runtime = stack.enter_context(S.child(root))
                    self.ready(runtime, ["chosen"])
                    status, frames = runtime.request("POST", "runs", run_body())
                    self.assertEqual((status, self.terminal(frames, "interrupt")["value"]), (200, "ask-two"))
                    namespace, target = asyncio.run(namespaced_checkpoint(scope(root) / "checkpoints.sqlite3", own))
                    status, frames = runtime.request("POST", "threads/stable/replay", {
                        "entryId": "chosen", "runId": "pause-replay", "checkpointId": target, "checkpoint_ns": namespace,
                        "traceparent": "", "contentLane": True})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], expected["replayed"])
                    if restart:  # The pause must survive a child restart before it is answered.
                        stack.close()
                        stack = contextlib.ExitStack()
                        runtime = stack.enter_context(S.child(root))
                        self.ready(runtime, ["chosen"])
                    status, frames = runtime.request("POST", "runs", run_body(resume="B"))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected["final"]})
                    stack.close()

        def test_pause_below_a_subgraph_replay_is_answerable_and_finishes_as_native(self):
            self.pause_then_replay_then_resume(True, False)

        def test_pause_below_a_subgraph_replay_survives_a_child_restart(self):
            self.pause_then_replay_then_resume(True, True)

        def test_inherited_checkpointer_namespace_replays_as_native(self):
            self.pause_then_replay_then_resume(False, False)

        def test_bogus_resume_ids_after_a_subgraph_replay_pause_are_refused_without_changing_checkpoints(self):
            with S.project(pause_source(True), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(runtime.request("POST", "runs", run_body())[0], 200)
                namespace, target = asyncio.run(namespaced_checkpoint(scope(root) / "checkpoints.sqlite3", True))
                status, frames = runtime.request("POST", "threads/stable/replay", {
                    "entryId": "chosen", "runId": "pause-replay", "checkpointId": target, "checkpoint_ns": namespace,
                    "traceparent": "", "contentLane": True})
                self.assertEqual(self.terminal(frames, "interrupt")["value"], "ask-two")
                before = asyncio.run(all_rows(scope(root) / "checkpoints.sqlite3"))
                status, frames = runtime.request("POST", "runs", run_body(resume={"__omega_command__": {"resume_map": {"no-such-id": "B"}}}))
                self.assertEqual(self.terminal(frames, "error")["kind"], "error")
                self.assertEqual(asyncio.run(all_rows(scope(root) / "checkpoints.sqlite3")), before)
                status, frames = runtime.request("POST", "runs", run_body(resume="B"))
                self.assertEqual(self.terminal(frames)["output"], {"steps": ["one", "two:B", "after"]})
                # An answered pause's old checkpoint is no longer a pending one: a second resume has nothing to answer.
                after = asyncio.run(all_rows(scope(root) / "checkpoints.sqlite3"))
                status, frames = runtime.request("POST", "runs", run_body(resume="C"))
                self.assertEqual(self.terminal(frames, "error")["kind"], "error")
                self.assertEqual(asyncio.run(all_rows(scope(root) / "checkpoints.sqlite3")), after)

        def test_edit_then_continue_at_a_static_breakpoint_matches_native(self):
            with S.project(BREAKPOINT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                entry = self.ready(runtime, ["chosen"])[0]
                self.assertIn("stateEditContinue", entry)
                status, frames = runtime.request("POST", "runs", run_body())
                self.assertEqual((status, self.terminal(frames, "interrupt")["value"]), (200, {"breakpoint": "before", "node": "b"}))
                head = asyncio.run(head_id(scope(root) / "checkpoints.sqlite3"))
                status, frames = runtime.request("POST", "runs", run_body(resume={"__omega_command__": {
                    "update": {"steps": ["edit"]}, "checkpoint_id": head, "continue": True}}))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": {"steps": ["a", "edit", "b"]}})

        def test_replay_from_the_subgraphs_own_checkpoint_matches_native(self):
            with S.project(SOURCE, GRAPHS) as root:
                expected = asyncio.run(native(root / "oracle.sqlite3"))
                self.assertEqual(expected["output"], {"steps": ["one", "two", "after"]})
                self.assertEqual(expected["root_before"], expected["root_after"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = runtime.request("POST", "runs", {
                        "runId": "sub-" + os.urandom(6).hex(), "entryId": "chosen", "threadId": "stable",
                        "input": {"steps": []}, "previous": None, "history": [], "resume": None,
                        "traceparent": "", "contentLane": True})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["kind"], "final")
                database = scope(root) / "checkpoints.sqlite3"
                target = asyncio.run(sub_checkpoint(database))
                try:
                    frames = asyncio.run(bridge_replay(root, target))
                except ValueError:
                    self.fail("subgraph_checkpoint_replay_refused")  # RED on cc2b2c50: native resolves it
                self.assertEqual(frames[-1], {"kind": "final", "output": expected["output"]})

        def seeded(self, root, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = runtime.request("POST", "runs", {
                "runId": "sub-" + os.urandom(6).hex(), "entryId": "chosen", "threadId": "stable",
                "input": {"steps": []}, "previous": None, "history": [], "resume": None,
                "traceparent": "", "contentLane": True})
            self.assertEqual((status, self.terminal(frames)["kind"]), (200, "final"))
            return asyncio.run(sub_checkpoint(scope(root) / "checkpoints.sqlite3"))

        def test_http_replay_route_accepts_checkpoint_ns_and_adds_no_root_checkpoint(self):
            with S.project(SOURCE, GRAPHS) as root:
                expected = asyncio.run(native(root / "oracle.sqlite3"))
                with S.child(root) as runtime:
                    target = self.seeded(root, runtime)
                    before = asyncio.run(root_count(scope(root) / "checkpoints.sqlite3"))
                    status, frames = runtime.request("POST", "threads/stable/replay", {
                        "entryId": "chosen", "runId": "sub-replay", "checkpointId": target, "checkpoint_ns": "sub",
                        "traceparent": "", "contentLane": True})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], expected["output"])
                    self.assertEqual(asyncio.run(root_count(scope(root) / "checkpoints.sqlite3")), before)

        def test_undeclared_or_missing_namespaces_and_foreign_ids_are_refused_and_the_thread_stays_answerable(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    target = self.seeded(root, runtime)
                    for namespace, checkpoint in (("nope", target), ("sub:task-id", target), ("sub", "missing-id"), ("", target), ("a:b:c", target)):
                        status, refused = runtime.request("POST", "threads/stable/replay", {
                            "entryId": "chosen", "runId": "r-" + os.urandom(4).hex(), "checkpointId": checkpoint,
                            **({"checkpoint_ns": namespace} if namespace else {}), "traceparent": "", "contentLane": True})
                        # Refused either at admission (4xx) or as one error terminal; never a final.
                        self.assertTrue(status != 200 or self.terminal(refused, "error")["kind"] == "error", (namespace, checkpoint))
                    status, frames = runtime.request("POST", "runs", {
                        "runId": "after-" + os.urandom(4).hex(), "entryId": "chosen", "threadId": "stable",
                        "input": {"steps": []}, "previous": None, "history": [], "resume": None,
                        "traceparent": "", "contentLane": True})
                    self.assertEqual((status, self.terminal(frames)["kind"]), (200, "final"))

    return (SubgraphReplay,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all",), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_subgraph_replay_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    selected = [(cls, name) for cls in cases() for name in sorted(vars(cls)) if name.startswith("test_")]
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
    record = {"schema": "langgraph-subgraph-replay-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child and adapter; deterministic real SDK; no deployment claim",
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
        print("SETUP_ERROR subgraph_replay_fixture", flush=True)
        raise SystemExit(2)
