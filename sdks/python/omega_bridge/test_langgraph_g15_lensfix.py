"""Cloud-only G1/G5 lens regressions; pinned SDK/SQLite, no model or external network.

Uses the selection suite's CLI and byte-bound installed product. Child HTTP is
loopback only. Replay is adapter-local, not Studio or deployed replay proof.
--suite red selects the three single-runtime-child support regressions; replay
and root-pause controls retain their original policies. Declared-subgraph
integration controls additionally require the composed declared-child support.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
ROOT_PROMPT = {"question": "root"}
CHILD_PROMPT = {"question": "runtime-child"}
ANSWER = "root-answer"
GRAPHS = {"chosen": "./selected.py:agent"}
PAYLOADS = [{"progress": 1}, {"progress": 1}, {"progress": 2}]
REPLAY_OUTPUT = {"total": 5, "steps": ["input", "prepare", "writer", "finish"]}
HEADER = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def count(name):
    with Path(__file__).with_name(name).open("a") as counter:
        counter.write("x")
'''
RUNTIME_CHILD_SOURCE = HEADER + '''
async def ask(state):
    interrupt({"question": "root"})
    count("root-after")
    # Constructed only AFTER the root resume, never registered as a subgraph node.
    def child_ask(child_state):
        count("child-before")
        answer = interrupt({"question": "runtime-child"})
        count("child-after")
        return {"steps": [answer]}
    child = StateGraph(State)
    child.add_node("child_ask", child_ask)
    child.add_edge(START, "child_ask")
    child.add_edge("child_ask", END)
    await child.compile().ainvoke(state)
    return {"total": 1, "steps": ["completed"]}

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''
ROOT_SOURCE = HEADER + '''
def ask(state):
    answer = interrupt({"question": "root"})
    count("root-after")
    return {"total": 1, "steps": [answer]}

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''
SEQUENTIAL_SOURCE = ROOT_SOURCE.replace(
    'builder.add_edge("ask", END)',
    'builder.add_node("ask2", ask)\nbuilder.add_edge("ask", "ask2")\n'
    'builder.add_edge("ask2", END)',
)
DOUBLE_SOURCE = ROOT_SOURCE.replace(
    'return {"total": 1, "steps": [answer]}',
    'second = interrupt({"question": "second-root"})\n'
    '    return {"total": 1, "steps": [answer, second]}',
)


def counts(root):
    return {name: len((root / name).read_text()) if (root / name).is_file() else 0
            for name in ("root-after", "child-before", "child-after")}


async def checkpoint_id(root):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    directory = root.joinpath(".data", *parts)
    database = directory / "checkpoints.sqlite3"
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("checkpoint_missing")
        return saved.config["configurable"]["checkpoint_id"], directory / "interrupt-refused.json"


async def native_runtime_child(database, *, declared=False):
    """Independent SDK oracle: a hidden child propagates through a root-only task."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    calls = []
    async def ask(state):
        interrupt(ROOT_PROMPT)
        calls.append("root-after")
        def child_ask(child_state):
            calls.append("child-before")
            interrupt(CHILD_PROMPT)
            calls.append("child-after")
            return {"steps": ["child-complete"]}
        child = StateGraph(S.OracleState)
        child.add_node("child_ask", child_ask)
        child.add_edge(START, "child_ask")
        child.add_edge("child_ask", END)
        await child.compile().ainvoke(state)
        return {"total": 1, "steps": ["completed"]}

    builder = StateGraph(S.OracleState)
    builder.add_node("ask", ask)
    builder.add_edge(START, "ask")
    builder.add_edge("ask", END)
    if declared:
        outer = StateGraph(S.OracleState)
        outer.add_node("declared", builder.compile())
        outer.add_edge(START, "declared")
        outer.add_edge("declared", END)
        builder = outer
    rows = []
    for input in (S.INPUT, Command(resume=ANSWER), Command(resume="child-answer")):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = builder.compile(checkpointer=saver)
            config = {"configurable": {"thread_id": "native-child"}}
            await graph.ainvoke(input, config, durability="sync")
            snapshot = await graph.aget_state(config)
            if not snapshot.tasks:
                rows.append({"terminal": {"kind": "final", "output": snapshot.values}})
                continue
            if len(snapshot.tasks) != 1 or len(snapshot.tasks[0].interrupts) != 1:
                raise RuntimeError("native_runtime_child_shape")
            task = snapshot.tasks[0]
            pause = task.interrupts[0]
            rows.append({"value": pause.value, "id": pause.id, "name": task.name,
                         "path": list(task.path), "state_is_none": task.state is None})
    return rows, calls


def replay_builder(payloads, calls, pending=False):
    from langgraph.config import get_stream_writer
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt

    builder = StateGraph(S.OracleState)
    def prepare(state):
        calls.append("prepare")
        return {"total": 1, "steps": ["prepare"]}
    def writer(state):
        calls.append("writer-enter")
        if pending:
            interrupt(ROOT_PROMPT)
        calls.append("write")
        for payload in payloads:
            get_stream_writer()(payload)
        return {"total": 1, "steps": ["writer"]}
    def finish(state):
        calls.append("finish")
        return {"total": 1, "steps": ["finish"]}
    for name, node in (("prepare", prepare), ("writer", writer), ("finish", finish)):
        builder.add_node(name, node)
    for before, after in ((START, "prepare"), ("prepare", "writer"), ("writer", "finish"), ("finish", END)):
        builder.add_edge(before, after)
    return builder


async def seed_replay(directory, payloads, pending=False):
    """Select the SDK's real before-writer checkpoint, never forge one."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    calls = []
    builder = replay_builder(payloads, calls, pending)
    state = S.HARNESS.thread_state(directory)
    config = {"configurable": {"thread_id": state["threadId"], "checkpoint_ns": ""}}
    async with AsyncSqliteSaver.from_conn_string(str(directory / "checkpoints.sqlite3")) as saver:
        graph = builder.compile(checkpointer=saver)
        await graph.ainvoke(S.INPUT, config, durability="sync")
        if pending:
            selected = await graph.aget_state(config)
            if not any(task.interrupts for task in selected.tasks):
                raise RuntimeError("native_pending_interrupt_missing")
        else:
            history = [item async for item in graph.aget_state_history(config)]
            selected, = [item for item in history if item.next == ("writer",)]
    calls.clear()
    return builder, state, selected, calls


async def native_replay(directory, payloads):
    """SDK astream(None, selected.config) oracle, independent of adapter replay."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    builder, _, selected, calls = await seed_replay(directory, payloads)
    custom, values = [], []
    async with AsyncSqliteSaver.from_conn_string(str(directory / "checkpoints.sqlite3")) as saver:
        graph = builder.compile(checkpointer=saver)
        async for mode, value in graph.astream(
            None, selected.config, stream_mode=["custom", "values"], version="v1", durability="sync"
        ):
            (custom if mode == "custom" else values).append(value)
    return custom, values[-1], calls


async def collect_replay(graph, state, selected, frames):
    generator = S.ADAPTER.replay(
        graph, None, state, checkpoint_id=selected.config["configurable"]["checkpoint_id"])
    try:
        async for frame in generator:
            frames.append(frame)
    finally:
        await generator.aclose()


def cases():
    class Checks(S.Assertions):
        def root_pause(self, runtime, resume=None, prompt=ROOT_PROMPT):
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": prompt})

        def refused(self, frames):
            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
            self.assertFalse(any(frame["kind"] == "interrupt" for frame in frames))

        def runtime_child(self, stage, source=RUNTIME_CHILD_SOURCE):
            declared = source != RUNTIME_CHILD_SOURCE
            with S.project(source, GRAPHS) as root:
                oracle, calls = asyncio.run(native_runtime_child(root / "oracle.sqlite3", declared=declared))
                self.assertEqual([row["value"] for row in oracle[:2]], [ROOT_PROMPT, CHILD_PROMPT])
                if not declared:
                    self.assertTrue(all(row["state_is_none"] and row["name"] == "ask" for row in oracle[:2]))
                self.assertTrue(all(isinstance(row["id"], str) and row["id"] for row in oracle[:2]))
                self.assertNotEqual(oracle[0]["id"], oracle[1]["id"])
                self.assertEqual(calls, ["root-after", "child-before", "root-after", "child-before", "child-after"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.root_pause(runtime)
                    self.root_pause(runtime, resume=ANSWER, prompt=CHILD_PROMPT)
                    paused_id, marker = asyncio.run(checkpoint_id(root))
                    self.assertFalse(marker.exists())
                    self.assertEqual(counts(root), {"root-after": 1, "child-before": 1, "child-after": 0})
                    if stage == "retry":
                        status, frames = S.request(runtime, "chosen", resume="child-answer")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames), oracle[-1]["terminal"])
                        status, frames = S.request(runtime, "chosen", resume="extra-answer")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                    pid = runtime.process.pid
                self.assertIsNotNone(runtime.process.poll())
                if stage == "restart":
                    with S.child(root) as restarted:
                        self.assertNotEqual(restarted.process.pid, pid)
                        self.ready(restarted, ["chosen"])
                        status, frames = S.request(restarted, "chosen", resume="child-answer")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames), oracle[-1]["terminal"])
                self.assertFalse(marker.exists())
                if stage == "first":
                    self.assertEqual(asyncio.run(checkpoint_id(root))[0], paused_id)
                else:
                    self.assertEqual(counts(root), {"root-after": 2, "child-before": 2, "child-after": 1})

    class RuntimeChildSupport(Checks):
        def test_runtime_created_child_interrupt_supported_on_first_hit(self):
            self.runtime_child("first")

        def test_runtime_created_child_resumes_then_extra_answer_is_refused(self):
            self.runtime_child("retry")

        def test_runtime_created_child_resumes_after_restart(self):
            self.runtime_child("restart")

    class ReplayAndRootControls(Checks):
        def test_runtime_child_inside_declared_subgraph_resumes_after_restart(self):
            source = RUNTIME_CHILD_SOURCE + '''
outer = StateGraph(State)
outer.add_node("declared", agent)
outer.add_edge(START, "declared")
outer.add_edge("declared", END)
agent = outer.compile()
'''
            self.runtime_child("restart", source)

        def test_declared_subgraph_chain_preserves_leaf_origin_across_restart(self):
            source = ROOT_SOURCE + '''
for name in ("inner", "outer"):
    parent = StateGraph(State)
    parent.add_node(name, agent)
    parent.add_edge(START, name)
    parent.add_edge(name, END)
    agent = parent.compile()
'''
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.root_pause(runtime)
                with S.child(root) as restarted:
                    status, frames = S.request(restarted, "chosen", resume=ANSWER)
                    self.assertEqual(status, 200)
                    # Each parent's additive reducers merge its completed child state.
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": {
                        "total": 7, "steps": ["input", "input", "input", ANSWER]}})
                self.assertEqual(counts(root)["root-after"], 1)

        def test_replay_custom_frames_exact_duplicates_order_before_terminal(self):
            async def exercise(root):
                oracle_dir, adapter_dir = root / "oracle", root / "adapter"
                oracle_dir.mkdir()
                adapter_dir.mkdir()
                custom, output, oracle_calls = await native_replay(oracle_dir, PAYLOADS)
                self.assertEqual(custom, PAYLOADS)
                self.assertEqual(output, REPLAY_OUTPUT)
                self.assertEqual(oracle_calls, ["writer-enter", "write", "finish"])
                builder, state, selected, calls = await seed_replay(adapter_dir, PAYLOADS)
                self.assertEqual(selected.next, ("writer",))
                self.assertEqual(selected.values, {"total": 3, "steps": ["input", "prepare"]})
                frames = []
                await collect_replay(builder.compile(), state, selected, frames)
                expected = [{"kind": "custom", "name": "langgraph", "data": value} for value in custom]
                expected += [
                    {"kind": "update", "node": "writer", "data": {"event": "graph_update"}},
                    {"kind": "update", "node": "finish", "data": {"event": "graph_update"}},
                    {"kind": "final", "output": output},
                ]
                self.assertEqual(frames, expected)
                self.assertEqual(json.dumps(frames, sort_keys=True, allow_nan=False),
                                 json.dumps(expected, sort_keys=True, allow_nan=False))
                self.assertEqual(self.terminal(frames), expected[-1])
                self.assertEqual(calls, oracle_calls)
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)
            with S.project() as root:
                asyncio.run(exercise(root))

        def test_replay_strict_json_refuses_invalid_custom_payload(self):
            async def exercise(root):
                for index, payload in enumerate((float("nan"), {1, 2})):
                    oracle_dir, adapter_dir = root / f"oracle-{index}", root / f"adapter-{index}"
                    oracle_dir.mkdir()
                    adapter_dir.mkdir()
                    custom, output, _ = await native_replay(oracle_dir, [payload])
                    self.assertEqual(len(custom), 1)
                    self.assertEqual(output, REPLAY_OUTPUT)
                    with self.assertRaises((TypeError, ValueError)):
                        json.dumps(custom, allow_nan=False)
                    builder, state, selected, calls = await seed_replay(adapter_dir, [payload])
                    frames = []
                    with self.assertRaises((TypeError, ValueError)):
                        await collect_replay(builder.compile(), state, selected, frames)
                    self.assertFalse(any(frame["kind"] in {"custom", "final"} for frame in frames))
                    self.assertEqual(calls[:2], ["writer-enter", "write"])
            with S.project() as root:
                asyncio.run(exercise(root))

        def test_replay_pending_interrupt_pauses_again_at_the_writer(self):
            # Flipped: a selected checkpoint with a pending interrupt used to be refused; native replay
            # reaches the interrupt again, and so does the bridge (see test_langgraph_time_travel.py).
            async def exercise(root):
                builder, state, selected, calls = await seed_replay(root, PAYLOADS, pending=True)
                self.assertEqual(selected.next, ("writer",))
                pauses = [pause.value for task in selected.tasks for pause in task.interrupts]
                self.assertEqual(pauses, [ROOT_PROMPT])
                frames = []
                await collect_replay(builder.compile(), state, selected, frames)
                self.assertEqual(frames[-1], {"kind": "interrupt", "value": ROOT_PROMPT})
            with S.project() as root:
                asyncio.run(exercise(root))

        def test_static_declared_root_node_interrupt_still_supported(self):
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.root_pause(runtime)
                status, frames = S.request(runtime, "chosen", resume=ANSWER)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {
                    "kind": "final", "output": {"total": 3, "steps": ["input", ANSWER]}})
                self.assertEqual(counts(root)["root-after"], 1)

        def test_sequential_root_nodes_supported_across_restart(self):
            with S.project(SEQUENTIAL_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.root_pause(runtime)
                    self.root_pause(runtime, resume=ANSWER)
                with S.child(root) as restarted:
                    status, frames = S.request(restarted, "chosen", resume="second-answer")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": {
                        "total": 4, "steps": ["input", ANSWER, "second-answer"]}})
                self.assertEqual(counts(root)["root-after"], 2)

        def test_two_interrupts_in_one_root_node_still_supported(self):
            with S.project(DOUBLE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.root_pause(runtime)
                self.root_pause(runtime, resume=ANSWER, prompt={"question": "second-root"})
                status, frames = S.request(runtime, "chosen", resume="second-answer")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": {
                    "total": 3, "steps": ["input", ANSWER, "second-answer"]}})

    return RuntimeChildSupport, ReplayAndRootControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_g15_lensfix_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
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
    record = {"schema": "langgraph-g15-lensfix-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "real SDK and installed Python child; adapter-local replay; no Studio/deployment claim",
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
        print("SETUP_ERROR g15_lensfix_fixture", flush=True)
        raise SystemExit(2)
