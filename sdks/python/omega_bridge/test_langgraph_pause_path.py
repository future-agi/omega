"""The path and the pending nodes of a marked LangGraph static pause; real pinned SDK, child and checkpointer.

A request with `"pauseMarker": true` that ends at a compiled or per-run static breakpoint gets a "breakpoint" interrupt
frame. Besides `value` ({breakpoint, node}, unchanged) that frame carries `ns`, the SDK checkpoint namespace of the graph
that paused (a list of `name:task` segments, a bare `name` for a checkpointer=True child, [] at the root), and `nodes`,
every node of that superstep the breakpoint matched, sorted, the first being `value.node`. Each case runs the same graph on
the plain SDK (an SQLite saver, no Omega code) and through the bridge child, and the frame must agree with the SDK's own
snapshot tree. Checkpoints the bridge wrote are read only through `_pg_reads`, in SQLite mode and with
OMEGA_BRIDGE_TEST_POSTGRES=1. No model or external network is used. This is not Studio activation, built TypeScript,
Docker, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import _pg_reads as P  # noqa: E402
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
LONG = "a" * 121
SOURCE = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(name):
    def execute(state):
        return {"total": 1, "steps": [name]}
    return execute

def leaf(kind, **options):
    """kind: "seq" is START -> check; "fan" is START -> a and b; "long" and "many" fan out over more names."""
    builder = StateGraph(State)
    names = {"seq": ["check"], "fan": ["a", "b"], "long": ["a" * 121, "b"], "many": ["n%03d" % i for i in range(257)]}[kind]
    for name in names:
        builder.add_node(name, step(name))
        builder.add_edge(START, name)
        builder.add_edge(name, END)
    return builder.compile(**options)

def around(name, node, saver, **options):
    builder = StateGraph(State)
    builder.add_node("first", step("first"))
    builder.add_node(name, node)
    builder.add_node("last", step("last"))
    builder.add_edge(START, "first")
    builder.add_edge("first", name)
    builder.add_edge(name, "last")
    builder.add_edge("last", END)
    return builder.compile(checkpointer=saver, **options)

def build(shape, kind, parent, child, saver=None):
    if shape == "root":
        return leaf(kind, checkpointer=saver, **parent)
    if shape == "collide":
        # The root has a node "check" of its own, and so does the declared child "review".
        builder = StateGraph(State)
        builder.add_node("check", step("check"))
        builder.add_node("review", leaf("seq", **child))
        builder.add_edge(START, "check")
        builder.add_edge("check", "review")
        builder.add_edge("review", END)
        return builder.compile(checkpointer=saver, **parent)
    if shape == "child":
        return around("sub", leaf(kind, **child), saver, **parent)
    if shape == "nested":
        middle = StateGraph(State)
        middle.add_node("inner", leaf(kind, **child))
        middle.add_edge(START, "inner")
        middle.add_edge("inner", END)
        return around("outer", middle.compile(), saver, **parent)
    raise ValueError(shape)
'''
OPTION_KEYS = {"interrupt_before": "interruptBefore", "interrupt_after": "interruptAfter"}
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
BEFORE_CHECK = {"breakpoint": "before", "node": "check"}


def source(shape, kind, parent, child):
    return SOURCE + "agent = build(%r, %r, %r, %r)\n" % (shape, kind, parent, child)


def load(root, shape, kind, parent, child):
    namespace = {"__file__": str(root / "selected.py"), "__name__": "oracle_graph"}
    exec(compile(source(shape, kind, parent, child), str(root / "selected.py"), "exec", dont_inherit=True), namespace)
    return namespace["build"]


def norm(value):
    return json.loads(ID.sub("<id>", json.dumps(value)))


def holder(state):
    """The snapshot that holds a static pause: the one started child (however deep) of `state`, else `state`."""
    for task in state.tasks:
        nested = task.state
        if nested is not None and hasattr(nested, "tasks") and nested.created_at is not None:
            return holder(nested)
    return state


def native_ns(leaf):
    namespace = leaf.config["configurable"].get("checkpoint_ns", "")
    return namespace.split("|") if namespace else []


async def native_run(root, shape, kind, parent, child, perrun, finish=False):
    """The plain SDK's first run: (ns, next of the pausing snapshot, final values or None)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    build = load(root, shape, kind, parent, child)
    async with AsyncSqliteSaver.from_conn_string(str(root / "native.sqlite3")) as saver:
        graph = build(shape, kind, parent, child, saver)
        config = {"configurable": {"thread_id": "stable"}}
        await graph.ainvoke(S.INPUT, config, durability="sync", **perrun)
        state = await graph.aget_state(config, subgraphs=True)
        found = holder(state)
        paused = (native_ns(found), sorted(found.next))
        final = None
        if finish:
            while (await graph.aget_state(config)).next:
                await graph.ainvoke(None, config, durability="sync")
            final = (await graph.aget_state(config)).values
        return paused, final


def database(root):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    return root.joinpath(".data", *parts, "checkpoints.sqlite3")


async def checkpoint_with_next(root, shape, kind, parent, child, wanted):
    """The oldest root checkpoint of the bridge's thread whose next nodes are `wanted` (a checkpoint a replay starts from)."""
    build = load(root, shape, kind, parent, child)
    found = None
    async with P.checkpoint_saver(database(root)) as saver:
        graph = build(shape, kind, parent, child, saver)
        async for state in graph.aget_state_history({"configurable": {"thread_id": "stable"}}):
            if sorted(state.next) == wanted and state.config["configurable"].get("checkpoint_ns", "") == "":
                found = state.config["configurable"]["checkpoint_id"]
    return found


def run_request(runtime, resume=None, **fields):
    return runtime.request("POST", "runs", {
        "runId": "pause-path-" + secrets.token_hex(12), "entryId": "chosen",
        "threadId": "stable", "input": S.INPUT, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True, **fields})


def replay_request(runtime, checkpoint, **fields):
    return runtime.request("POST", "threads/stable/replay", {
        "entryId": "chosen", "runId": "pause-path-replay-" + secrets.token_hex(8), "checkpointId": checkpoint,
        "traceparent": "", "contentLane": True, **fields})


def json_request(runtime, endpoint, body):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def marker_path(root):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}), "static-interrupt.json")


def view(frame):
    """A frame with run-unique ids in `ns` replaced, for comparison with another run's."""
    return norm(frame)


# (name, shape, kind, compiled parent options, compiled child options, per-run options, expected frame fields, native-comparable)
# Expected: (value, ns shape with <id> markers, nodes). `ns` shapes: "" root; a segment is "name:<id>" or the bare "name".
CASES = (
    ("p1_name_collision_child_pause_names_the_subgraph_path", "collide", "seq", {}, {"interrupt_before": ["check"]}, {},
     BEFORE_CHECK, ["review:<id>"], ["check"]),
    ("p2_several_root_nodes_before_compiled", "root", "fan", {"interrupt_before": ["a", "b"]}, {}, {},
     {"breakpoint": "before", "node": "a"}, [], ["a", "b"]),
    ("p2_several_root_nodes_after_compiled", "root", "fan", {"interrupt_after": ["a", "b"]}, {}, {},
     {"breakpoint": "after", "node": "a"}, [], ["a", "b"]),
    ("p2_several_root_nodes_before_per_run_star", "root", "fan", {}, {}, {"interrupt_before": "*"},
     {"breakpoint": "before", "node": "a"}, [], ["a", "b"]),
    ("p3_several_nodes_inside_a_child_before", "child", "fan", {}, {"interrupt_before": ["a", "b"]}, {},
     {"breakpoint": "before", "node": "a"}, ["sub:<id>"], ["a", "b"]),
    ("p3_several_nodes_inside_a_child_after", "child", "fan", {}, {"interrupt_after": ["a", "b"]}, {},
     {"breakpoint": "after", "node": "a"}, ["sub:<id>"], ["a", "b"]),
    ("p4_nested_two_levels", "nested", "fan", {}, {"interrupt_before": ["a", "b"]}, {},
     {"breakpoint": "before", "node": "a"}, ["outer:<id>", "inner:<id>"], ["a", "b"]),
    ("p5_checkpointer_true_child_uses_the_bare_name", "child", "fan", {}, {"interrupt_before": ["a", "b"], "checkpointer": True}, {},
     {"breakpoint": "before", "node": "a"}, ["sub"], ["a", "b"]),
)


def cases():
    class PausePath(S.Assertions):
        def project(self, shape, kind, parent, child):
            return S.project(source(shape, kind, parent, child), GRAPHS)

        def oracle(self, root, shape, kind, parent, child, perrun, finish=False):
            (root / "oracle").mkdir()
            (root / "oracle" / "selected.py").write_text(source(shape, kind, parent, child), encoding="utf-8")
            return asyncio.run(native_run(root / "oracle", shape, kind, parent, child, perrun, finish))

        def paused(self, frames):
            frame = self.terminal(frames, "interrupt")
            for each in frames:
                S.REGISTRY.validate_frame(each)
            return frame

        def check_case(self, case):
            name, shape, kind, parent, child, perrun, value, ns, nodes = case
            with self.project(shape, kind, parent, child) as root:
                (native_namespace, native_next), _ = self.oracle(root, shape, kind, parent, child, perrun)
                self.assertEqual(norm(native_namespace), ns, name)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = run_request(runtime, None, pauseMarker=True,
                                                 **{OPTION_KEYS[key]: item for key, item in perrun.items()})
                    self.assertEqual(status, 200)
                    frame = self.paused(frames)
                    self.assertEqual(frame["pause"], "breakpoint")
                    self.assertEqual(frame["value"], value)
                    # The namespace is the SDK's own, down to the task id of each segment.
                    self.assertEqual(sorted(frame), ["kind", "nodes", "ns", "pause", "value"], name)
                    self.assertEqual(norm(frame["ns"]), ns)
                    self.assertEqual(frame["nodes"], nodes)
                    self.assertEqual(frame["nodes"][0], frame["value"]["node"])
                    if value["breakpoint"] == "before":
                        configured = perrun.get("interrupt_before", child.get("interrupt_before", parent.get("interrupt_before")))
                        expected = native_next if configured == "*" else sorted(set(native_next) & set(configured))
                        self.assertEqual(frame["nodes"], expected, name)

        def check_replay(self, case):
            name, shape, kind, parent, child, perrun, value, ns, nodes = case
            with self.project(shape, kind, parent, child) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                options = {OPTION_KEYS[key]: item for key, item in perrun.items()}
                status, frames = run_request(runtime, None, pauseMarker=True, **options)
                self.assertEqual(status, 200)
                first = self.paused(frames)
                for _ in range(4):
                    status, frames = run_request(runtime, True, pauseMarker=True, **options)
                    self.assertEqual(status, 200)
                    if frames[-1]["kind"] == "final":
                        break
                    self.assertEqual(frames[-1]["kind"], "interrupt")
                self.assertEqual(frames[-1]["kind"], "final")
                wanted = ["review"] if shape == "collide" else ["__start__"]
                checkpoint = asyncio.run(checkpoint_with_next(root, shape, kind, parent, child, wanted))
                self.assertIsNotNone(checkpoint, name)
                status, frames = replay_request(runtime, checkpoint, pauseMarker=True, **options)
                self.assertEqual(status, 200)
                replayed = self.paused(frames)
                self.assertEqual(replayed["pause"], "breakpoint")
                self.assertEqual(replayed["value"], value)
                self.assertEqual(sorted(replayed), ["kind", "nodes", "ns", "pause", "value"], name)
                self.assertEqual(norm(replayed["ns"]), ns)
                self.assertEqual(replayed["nodes"], nodes)
                self.assertEqual(norm(replayed["ns"]), norm(first["ns"]))

        def test_p6_without_pause_marker_the_frame_is_the_plain_breakpoint_frame(self):
            for case in CASES:
                name, shape, kind, parent, child, perrun, value, ns, nodes = case
                with self.project(shape, kind, parent, child) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = run_request(runtime, None, **{OPTION_KEYS[key]: item for key, item in perrun.items()})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.paused(frames), {"kind": "interrupt", "value": value}, name)

        def test_p7_marker_file_keeps_its_format_and_continue_and_thread_copy_still_work(self):
            for case in (CASES[0], CASES[1], CASES[4]):
                name, shape, kind, parent, child, perrun, value, ns, nodes = case
                with self.project(shape, kind, parent, child) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    options = {OPTION_KEYS[key]: item for key, item in perrun.items()}
                    status, frames = run_request(runtime, None, pauseMarker=True, **options)
                    self.assertEqual(status, 200)
                    self.paused(frames)
                    marker = json.loads(marker_path(root).read_text())
                    self.assertEqual(len(marker), 4, name)
                    self.assertEqual(marker[0], "stable")
                    self.assertEqual(marker[2], value, name)
                    self.assertEqual(sorted(marker[2]), ["breakpoint", "node"], name)
                    self.assertEqual(len(marker[3]), 2)
                    status, copied = json_request(runtime, "threads/stable/copy", {"entryId": "chosen", "targetThreadId": "copy"})
                    self.assertEqual((status, copied), (200, {"status": "copied", "threadId": "copy"}), name)
                    status, frames = run_request(runtime, True, pauseMarker=True, **options)
                    self.assertEqual(status, 200)
                    self.assertIn(frames[-1]["kind"], ("final", "interrupt"), name)
                    self.assertNotIn("error", [frame["kind"] for frame in frames], name)

        def test_p9_continue_runs_every_pending_node_and_ends_as_native(self):
            for case in (CASES[1], CASES[4]):
                name, shape, kind, parent, child, perrun, value, ns, nodes = case
                with self.project(shape, kind, parent, child) as root:
                    _, native = self.oracle(root, shape, kind, parent, child, perrun, finish=True)
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = run_request(runtime, None, pauseMarker=True)
                        self.assertEqual(status, 200)
                        self.paused(frames)
                        status, frames = run_request(runtime, True, pauseMarker=True)
                        self.assertEqual(status, 200)
                        final = self.terminal(frames)
                        self.assertEqual(final["output"], native, name)
                        self.assertEqual(sorted(set(final["output"]["steps"]) & {"a", "b"}), ["a", "b"], name)

        def test_p10_names_over_the_bounds_omit_both_fields(self):
            for kind, value, parent in (("long", {"breakpoint": "before", "node": LONG}, {"interrupt_before": [LONG, "b"]}),
                                        ("many", {"breakpoint": "before", "node": "n000"}, {"interrupt_before": "*"})):
                with self.project("root", kind, parent, {}) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = run_request(runtime, None, pauseMarker=True)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.paused(frames), {"kind": "interrupt", "pause": "breakpoint", "value": value}, kind)

    def check(case):
        def test(self):
            self.check_case(case)
        return test

    def replay(case):
        def test(self):
            self.check_replay(case)
        return test
    for case in CASES:
        setattr(PausePath, "test_" + case[0], check(case))
    for case in (CASES[0], CASES[1]):
        setattr(PausePath, "test_p8_replay_of_" + case[0], replay(case))
    return (PausePath,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--only")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_pause_path_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    selected = [(cls, name) for cls in cases() for name in sorted(vars(cls))
                if name.startswith("test_") and (args.only is None or args.only in name)]

    class Result(S.Result):
        """PAUSE_PATH_DETAIL=1 keeps each failure's text in the report, for debugging only."""
        def addFailure(self, test, error):
            super().addFailure(test, error)
            if os.environ.get("PAUSE_PATH_DETAIL") == "1":
                self.rows[-1]["detail"] = self._exc_info_to_string(error, test)

        def addError(self, test, error):
            super().addError(test, error)
            if os.environ.get("PAUSE_PATH_DETAIL") == "1":
                self.rows[-1]["detail"] = self._exc_info_to_string(error, test)
    result, bindings, versions = Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-pause-path-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"] + ("" if row["status"] == "PASS" else "  :: " + str(row["reason"])[:300].replace("\n", " ")), flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR pause_path_fixture", flush=True)
        raise SystemExit(2)
