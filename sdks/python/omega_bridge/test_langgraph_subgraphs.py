"""Cloud-only subgraph interrupts/updates; real pinned SDK, SQLite and child.

No model or external network; HTTP is the existing fixture's loopback transport.
The independent native oracle reopens SQLite and rebuilds the ROOT graph before
Command(resume=). This is not Studio activation, Docker or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
from typing import TypedDict

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
PROMPT = {"question": "Subgraph approval?", "from": "nested.ask"}
ANSWER = "approved-in-child"
OUTPUT = {"total": 3, "steps": ["input", "before", ANSWER, "after"]}
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import TypedDict
from pathlib import Path
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: int
    steps: list[str]

def before(state):
    with Path(__file__).with_name("before-count").open("a") as counter:
        counter.write("x")
    return {"total": state["total"] + 1, "steps": state["steps"] + ["before"]}

def ask(state):
    answer = interrupt({"question": "Subgraph approval?", "from": "nested.ask"})
    with Path(__file__).with_name("after-resume-count").open("a") as counter:
        counter.write("x")
    return {"steps": state["steps"] + [answer]}

def after(state):
    return {"steps": state["steps"] + ["after"]}

inner = StateGraph(State)
inner.add_node("before", before)
inner.add_node("ask", ask)
inner.add_edge(START, "before")
inner.add_edge("before", "ask")
inner.add_edge("ask", END)
outer = StateGraph(State)
outer.add_node("nested", inner.compile())
outer.add_node("after", after)
outer.add_edge(START, "nested")
outer.add_edge("nested", "after")
outer.add_edge("after", END)
agent = outer.compile()
'''
NO_PAUSE_SOURCE = SOURCE.replace(
    'interrupt({"question": "Subgraph approval?", "from": "nested.ask"})', repr(ANSWER))
ROOT_SOURCE = NO_PAUSE_SOURCE[:NO_PAUSE_SOURCE.index("inner = StateGraph(State)")] + '''
outer = StateGraph(State)
outer.add_node("before", before)
outer.add_node("ask", ask)
outer.add_node("after", after)
outer.add_edge(START, "before")
outer.add_edge("before", "ask")
outer.add_edge("ask", "after")
outer.add_edge("after", END)
agent = outer.compile()
'''
PARALLEL_SOURCE = SOURCE[:SOURCE.index("inner = StateGraph(State)")] + '''
inner = StateGraph(State)
inner.add_node("left", ask)
inner.add_node("right", ask)
inner.add_edge(START, "left")
inner.add_edge(START, "right")
inner.add_edge("left", END)
inner.add_edge("right", END)
agent = inner.compile()
'''
# Simultaneous pauses whose origin the bridge cannot prove: a root node beside a graph the other node
# invokes through a dict, which the SDK cannot discover as a subgraph (declared nested pauses resume).
NESTED_PARALLEL_SOURCE = SOURCE[:SOURCE.index("inner = StateGraph(State)")] + '''
hidden = StateGraph(State)
hidden.add_node("right", ask)
hidden.add_edge(START, "right")
hidden.add_edge("right", END)
hidden_graphs = {"graph": hidden.compile()}

async def right(state):
    return await hidden_graphs["graph"].ainvoke(state)

outer = StateGraph(State)
outer.add_node("left", ask)
outer.add_node("right", right)
outer.add_edge(START, "left")
outer.add_edge(START, "right")
outer.add_edge("left", END)
outer.add_edge("right", END)
agent = outer.compile()
'''


class OracleState(TypedDict):
    total: int
    steps: list[str]


async def native_oracle(database, pause=True):
    """SDK-only root invocation, independently built; no adapter/project import."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    rows, calls = [], []
    inputs = (S.INPUT, Command(resume=ANSWER)) if pause else (S.INPUT,)
    for value in inputs:
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            inner = StateGraph(OracleState)

            def before(state):
                calls.append("before")
                return {"total": state["total"] + 1, "steps": state["steps"] + ["before"]}

            def ask(state):
                answer = interrupt(PROMPT) if pause else ANSWER
                calls.append("after-resume")
                return {"steps": state["steps"] + [answer]}

            inner.add_node("before", before)
            inner.add_node("ask", ask)
            inner.add_edge(START, "before")
            inner.add_edge("before", "ask")
            inner.add_edge("ask", END)
            outer = StateGraph(OracleState)
            outer.add_node("nested", inner.compile())
            outer.add_node("after", lambda state: {"steps": state["steps"] + ["after"]})
            outer.add_edge(START, "nested")
            outer.add_edge("nested", "after")
            outer.add_edge("after", END)
            graph = outer.compile(checkpointer=saver)
            config = {"configurable": {"thread_id": "native-subgraph"}}
            updates, child_checkpoints, root_next = [], 0, []
            stream = graph.astream(value, config=config, subgraphs=True,
                                   stream_mode=["updates", "checkpoints"], version="v1", durability="sync")
            try:
                async for namespace, mode, payload in stream:
                    if mode == "updates" and "__interrupt__" not in payload:
                        path = [part.partition(":")[0] for part in namespace]
                        updates.extend(".".join([*path, node]) for node in payload)
                    elif mode == "checkpoints":
                        if namespace:
                            child_checkpoints += 1
                        else:
                            root_next.append(list(payload["next"]))
            finally:
                await stream.aclose()
            snapshot = await graph.aget_state(config)
            pending = [item for task in snapshot.tasks for item in task.interrupts]
            if pending:
                if len(pending) != 1:
                    raise RuntimeError("native_subgraph_interrupt_shape")
                terminal = {"kind": "interrupt", "value": pending[0].value}
            else:
                terminal = {"kind": "final", "output": snapshot.values}
            rows.append({"terminal": terminal, "updates": updates,
                         "before_count": calls.count("before"),
                         "after_resume_count": calls.count("after-resume"),
                         "child_checkpoints": child_checkpoints, "root_next": root_next})
    return rows


async def native_parallel_oracle(database):
    """Exact root-only control, including its native non-reducer write conflict."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.errors import InvalidUpdateError
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    rows, calls, ids = [], [], {}
    for name in (None, "left", "right"):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            def ask(state):
                answer = interrupt(PROMPT)
                calls.append(answer)
                return {"steps": state["steps"] + [answer]}

            builder = StateGraph(OracleState)
            for node in ("left", "right"):
                builder.add_node(node, ask)
                builder.add_edge(START, node)
                builder.add_edge(node, END)
            graph = builder.compile(checkpointer=saver)
            config = {"configurable": {"thread_id": "native-parallel"}}
            value = S.INPUT if name is None else Command(resume={ids[name]: ANSWER + "-" + name})
            try:
                output = await graph.ainvoke(value, config, durability="sync")
            except InvalidUpdateError:
                rows.append({"kind": "error", "code": "InvalidUpdateError", "calls": list(calls)})
            else:
                if name is None:
                    snapshot = await graph.aget_state(config, subgraphs=True)
                    ids = {task.name: task.interrupts[0].id for task in snapshot.tasks}
                rows.append({"kind": "interrupt", "values": [pause.value for pause in output.get("__interrupt__", ())],
                             "calls": list(calls)})
    return rows


async def parallel_root_snapshot(root):
    """Read adapter SQLite with the SDK, not the adapter's origin classifier."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        graph = importlib.import_module("selected").agent.builder.compile(checkpointer=saver)
        snapshot = await graph.aget_state({"configurable": {"thread_id": "stable"}}, subgraphs=True)
        saved = await saver.aget_tuple(snapshot.config)
        return snapshot, saved.pending_writes


async def root_checkpoint_ids(database, thread):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        return [item.config["configurable"]["checkpoint_id"] async for item in saver.alist(
            {"configurable": {"thread_id": thread, "checkpoint_ns": ""}})]


async def collect_replay(graph, state, checkpoint_id):
    stream = S.ADAPTER.replay(graph, None, state, checkpoint_id=checkpoint_id)
    try:
        return [frame async for frame in stream]
    finally:
        await stream.aclose()


def cases():
    class Subgraphs(S.Assertions):
        def stage(self, runtime, root, answer, expected):
            status, frames = S.request(runtime, "chosen", resume=answer)
            self.assertEqual(status, 200)
            terminal = expected["terminal"]
            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
            for name, key in (("before-count", "before_count"), ("after-resume-count", "after_resume_count")):
                path = root / name
                self.assertEqual(len(path.read_text()) if path.exists() else 0, expected[key])
            return frames

        def assert_updates(self, frames, paths):
            nodes = [frame["node"] for frame in frames if frame["kind"] == "update"]
            self.assertEqual(len(nodes), len(paths))
            for node, path in zip(nodes, paths, strict=True):
                self.assertRegex(node, r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
                if "." in path:
                    self.assertTrue(node.startswith(path + "."), (node, path))
                else:
                    self.assertEqual(node, path)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)

        def test_subgraph_interrupt_and_root_resume_match_native(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for answer, row in zip((None, ANSWER), oracle, strict=True):
                        self.stage(runtime, root, answer, row)

        def test_subgraph_resume_after_child_restart_matches_native(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
                with S.child(root) as first:
                    self.ready(first, ["chosen"])
                    self.stage(first, root, None, oracle[0])
                    pid = first.process.pid
                self.assertIsNotNone(first.process.poll())
                with S.child(root) as restarted:
                    self.assertNotEqual(restarted.process.pid, pid)
                    self.ready(restarted, ["chosen"])
                    self.stage(restarted, root, ANSWER, oracle[1])

        def test_subgraph_updates_are_namespaced_and_final_is_root_state(self):
            with S.project(NO_PAUSE_SOURCE, GRAPHS) as root:
                row = asyncio.run(native_oracle(root / "oracle.sqlite3", pause=False))[0]
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    frames = self.stage(runtime, root, None, row)
                    self.assert_updates(frames, row["updates"])
                    self.assertEqual(frames[-1], {"kind": "final", "output": OUTPUT})

        def test_long_unsafe_child_names_have_distinct_bounded_ids(self):
            # Names differ beyond the wire limit: truncation alone would alias them.
            first, second = "child with spaces-" * 5 + "a", "child with spaces-" * 5 + "b"
            source = NO_PAUSE_SOURCE.replace('"before", before', repr(first) + ', before')
            source = source.replace('"ask", ask', repr(second) + ', ask')
            source = source.replace('START, "before"', 'START, ' + repr(first))
            source = source.replace('"before", "ask"', repr(first) + ', ' + repr(second))
            source = source.replace('"ask", END', repr(second) + ', END')
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = S.request(runtime, "chosen")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                nodes = [frame["node"] for frame in frames if frame["kind"] == "update"]
                self.assertEqual(len(nodes), 4)
                self.assertEqual(len(set(nodes)), 4)
                self.assertEqual(nodes[-2:], ["nested", "after"])
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)

        def test_root_replay_emits_namespaced_subgraph_updates(self):
            with S.project(NO_PAUSE_SOURCE, GRAPHS) as root:
                row = asyncio.run(native_oracle(root / "oracle.sqlite3", pause=False))[0]
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = S.HARNESS.thread_state(data)
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                self.assertEqual(self.terminal(frames), row["terminal"])
                history = asyncio.run(S.ADAPTER.native_history(graph, state, limit=20))
                pending = [item for item in history if item["next"] == ["nested"]]
                self.assertEqual(len(pending), 1)
                frames = asyncio.run(collect_replay(graph, state, pending[0]["checkpoint_id"]))
                self.assertEqual(self.terminal(frames), row["terminal"])
                self.assert_updates(frames, row["updates"])

    class SubgraphControls(S.Assertions):
        def test_root_only_serialized_frames_are_byte_identical(self):
            expected = (b'[{"kind": "update", "node": "before", "data": {"event": "graph_update"}}, '
                        b'{"kind": "update", "node": "ask", "data": {"event": "graph_update"}}, '
                        b'{"kind": "update", "node": "after", "data": {"event": "graph_update"}}, '
                        b'{"kind": "final", "output": {"total": 3, '
                        b'"steps": ["input", "before", "approved-in-child", "after"]}}]')
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = S.request(runtime, "chosen")
                self.assertEqual(status, 200)
                self.assertEqual(json.dumps(frames, allow_nan=False).encode(), expected)

        def test_parallel_root_interrupts_resume_by_id_after_restart_match_native(self):
            # G13 supersedes root-only refusal: nested.ask is prompt data, not either task's origin.
            with S.project(PARALLEL_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_parallel_oracle(root / "parallel-oracle.sqlite3"))
                self.assertEqual(oracle, [
                    {"kind": "interrupt", "values": [PROMPT, PROMPT], "calls": []},
                    {"kind": "interrupt", "values": [PROMPT], "calls": [ANSWER + "-left"]},
                    {"kind": "error", "code": "InvalidUpdateError", "calls": [ANSWER + "-left", ANSWER + "-right"]},
                ])
                ids, task_ids, previous = {}, {}, None
                for name, expected in zip((None, "left", "right"), oracle, strict=True):
                    with S.child(root) as runtime:
                        if previous is not None:
                            self.assertIsNotNone(previous.poll())
                            self.assertNotEqual(runtime.process.pid, previous.pid)
                        self.ready(runtime, ["chosen"])
                        answer = None if name is None else {
                            "__omega_command__": {"resume_map": {ids[name]: ANSWER + "-" + name}}}
                        status, frames = S.request(runtime, "chosen", resume=answer)
                        self.assertEqual(status, 200)
                        terminal = self.terminal(frames, expected["kind"])
                        if name is None:
                            snapshot, _ = asyncio.run(parallel_root_snapshot(root))
                            self.assertEqual(snapshot.config["configurable"].get("checkpoint_ns", ""), "")
                            self.assertEqual({task.name for task in snapshot.tasks}, {"left", "right"})
                            self.assertEqual(len(snapshot.tasks), 2)
                            for task in snapshot.tasks:
                                self.assertIsNone(task.state)
                                self.assertEqual(len(task.interrupts), 1)
                                self.assertEqual(task.interrupts[0].value, PROMPT)
                                ids[task.name] = task.interrupts[0].id
                                task_ids[task.name] = task.id
                            self.assertEqual(len(set(ids.values())), 2)
                            self.assertTrue(all(isinstance(value, str) and value for value in ids.values()))
                            self.assertCountEqual(terminal["value"], [
                                {"id": ids[node], "value": prompt}
                                for node, prompt in zip(("left", "right"), expected["values"], strict=True)])
                        elif name == "left":
                            self.assertEqual(terminal, {"kind": "interrupt", "value": expected["values"][0]})
                            _, writes = asyncio.run(parallel_root_snapshot(root))
                            self.assertEqual({task_id: value for task_id, channel, value in writes if channel == "steps"},
                                             {task_ids["left"]: ["input", ANSWER + "-left"]})
                        else:
                            # Both exact source nodes write LastValue steps; native also
                            # rejects their concurrent writes AFTER both answers arrive.
                            self.assertEqual(terminal["code"], "adapter_failed")
                        counter = root / "after-resume-count"
                        self.assertEqual(len(counter.read_text()) if counter.exists() else 0, len(expected["calls"]))
                        self.assertFalse((root / "before-count").exists())
                    previous = runtime.process
                    self.assertIsNotNone(previous.poll())

        def test_simultaneous_root_and_runtime_child_interrupts_are_listed_after_restart(self):
            # FLIPPED (compose-3 slice 3): a runtime-created child pause beside a root pause is proven origin by
            # origin and listed by id, instead of refused. Oracle equality: test_langgraph_runtime_child_native R3.
            with S.project(NESTED_PARALLEL_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = S.request(runtime, "chosen", resume=None)
                    self.assertEqual(status, 200)
                    first = self.terminal(frames, "interrupt")["value"]
                    self.assertEqual(len(first), 2)
                with S.child(root) as restarted:
                    status, frames = S.request(restarted, "chosen", resume=None)
                    self.assertEqual(status, 200)
                    again = self.terminal(frames, "interrupt")["value"]
                    # resume=None starts a fresh run, so the task-bound ids differ; the questions do not.
                    self.assertEqual([row["value"] for row in again], [row["value"] for row in first])
                self.assertFalse((root / "after-resume-count").exists())

        def test_checkpoint_identity_frames_remain_root_only(self):
            with S.project(NO_PAUSE_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", pause=False))[0]
                self.assertGreater(oracle["child_checkpoints"], 0)
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "checkpointIdentity": True}
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                self.assertEqual(self.terminal(frames), oracle["terminal"])
                checkpoints = [frame for frame in frames if frame["kind"] == "checkpoint"]
                roots = asyncio.run(root_checkpoint_ids(data / "checkpoints.sqlite3", state["threadId"]))
                self.assertTrue(checkpoints)
                self.assertEqual([frame["next"] for frame in checkpoints], oracle["root_next"])
                self.assertEqual(sorted(frame["checkpointId"] for frame in checkpoints), sorted(roots))
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)

        def test_resume_without_pending_subgraph_interrupt_stays_unsupported(self):
            with S.project(NO_PAUSE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for completed in (False, True):
                    if completed:
                        status, frames = S.request(runtime, "chosen")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                    status, frames = S.request(runtime, "chosen", resume=ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")

    return Subgraphs, SubgraphControls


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
    spec = importlib.util.spec_from_file_location("_subgraph_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, []
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                native_rows = asyncio.run(native_oracle(root / "native-preflight.sqlite3"))
            if [row["terminal"] for row in native_rows] != [
                {"kind": "interrupt", "value": PROMPT}, {"kind": "final", "output": OUTPUT},
            ] or [row["updates"] for row in native_rows] != [
                ["nested.before"], ["nested.ask", "nested", "after"],
            ] or any(row["before_count"] != 1 for row in native_rows):
                raise RuntimeError("native_subgraph_interrupts_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-subgraph-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_subgraph_oracle": native_rows,
              "scope": "installed Python child plus direct adapter replay/identity; no Studio or deployment claim",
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
        print("SETUP_ERROR subgraph_fixture", flush=True)
        raise SystemExit(2)
