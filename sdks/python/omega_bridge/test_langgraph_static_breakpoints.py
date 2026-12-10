"""Cloud-only static LangGraph breakpoints; real pinned SDK/SQLite/child.

SDK-only oracles reopen their own saver for each None-input continuation. No
model or external network is used; HTTP is the existing loopback child fixture.
This is not Studio activation, built TypeScript, Docker, or deployment proof.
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
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
NODES = ("first", "second", "last")
OUTPUT = {"total": 5, "steps": ["input", *NODES]}
PROMPT = {"question": "Dynamic answer?"}
ANSWER = "human-answer"
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(name):
    def execute(state):
        with Path(__file__).with_name(name + "-count").open("a") as counter:
            counter.write("x")
        return {"total": 1, "steps": [name]}
    return execute

builder = StateGraph(State)
for name in ("first", "second", "last"):
    builder.add_node(name, step(name))
builder.add_edge(START, "first")
builder.add_edge("first", "second")
builder.add_edge("second", "last")
builder.add_edge("last", END)
'''


def source(when):
    return SOURCE + "agent = builder.compile(interrupt_" + when + "=['first', 'last'])\n"


def counts(root):
    return {name: len((root / (name + "-count")).read_text())
            if (root / (name + "-count")).is_file() else 0 for name in NODES}


async def checkpoint(root):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if not P.is_pg() and not database.is_file():
        raise AssertionError("adapter_sqlite_checkpoint_missing")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("adapter_thread_checkpoint_missing")
        return saved.config["configurable"]["checkpoint_id"], {
            key: saved.checkpoint["channel_values"][key] for key in OUTPUT}


async def native_oracle(database, when):
    """Independent SDK graph, no project import, adapter, or graph-copy helper."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END

    calls, rows = [], []
    for index, value in enumerate((S.INPUT, None, None)):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            builder = StateGraph(S.OracleState)
            def step(name):
                def execute(state):
                    calls.append(name)
                    return {"total": 1, "steps": [name]}
                return execute
            for name in NODES:
                builder.add_node(name, step(name))
            for left, right in zip((START, *NODES), (*NODES, END)):
                builder.add_edge(left, right)
            graph = builder.compile(checkpointer=saver, **{"interrupt_" + when: ["first", "last"]})
            config = {"configurable": {"thread_id": "native-static"}}
            events = [event async for event in graph.astream(
                value, config, stream_mode=["updates", "values"], version="v1", durability="sync")]
            snapshot = await graph.aget_state(config)
            paused = any(isinstance(payload, dict) and "__interrupt__" in payload
                         for _, payload in events)
            if paused != (index < 2) or any(task.interrupts for task in snapshot.tasks):
                raise RuntimeError("native_static_breakpoint_shape")
            saved = await saver.aget_tuple(config)
            if saved is None or any(saved.checkpoint["channel_values"][key] != snapshot.values[key]
                                    for key in OUTPUT):
                raise RuntimeError("native_static_checkpoint_missing")
            rows.append({
                "terminal": {"kind": "interrupt", "value": {"breakpoint": when, "node": ("first", "last")[index]}}
                            if paused else {"kind": "final", "output": snapshot.values},
                "saved": snapshot.values,
                "counts": {name: calls.count(name) for name in NODES},
                "updates": [name for mode, payload in events if mode == "updates"
                            for name in payload if name != "__interrupt__"],
            })
    if rows[-1]["saved"] != OUTPUT or rows[-1]["counts"] != dict.fromkeys(NODES, 1):
        raise RuntimeError("native_static_continuation_failed")
    return rows


async def native_dynamic(database):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    rows = []
    for value in (S.INPUT, Command(resume=ANSWER)):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            builder = StateGraph(S.OracleState)
            builder.add_node("ask", lambda state: {"steps": [interrupt(PROMPT)]})
            builder.add_edge(START, "ask")
            builder.add_edge("ask", END)
            output = await builder.compile(checkpointer=saver).ainvoke(
                value, {"configurable": {"thread_id": "native-dynamic"}}, durability="sync")
            pending = output.get("__interrupt__", ())
            rows.append({"kind": "interrupt", "value": pending[0].value} if pending
                        else {"kind": "final", "output": output})
    return rows


def cases():
    class StaticBreakpoints(S.Assertions):
        def stage(self, runtime, root, expected, resume):
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            terminal = expected["terminal"]
            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            self.assertEqual(counts(root), expected["counts"])
            self.assertEqual([frame["node"] for frame in frames if frame["kind"] == "update"],
                             expected["updates"])
            saved_id, saved = asyncio.run(checkpoint(root))
            self.assertTrue(saved_id)
            self.assertEqual(saved, expected["saved"])

        def sequence(self, when, restart=False, answer=True):
            with S.project(source(when), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", when))
                if restart:
                    pids = set()
                    for index, expected in enumerate(oracle):
                        with S.child(root) as runtime:
                            self.assertNotIn(runtime.process.pid, pids)
                            pids.add(runtime.process.pid)
                            self.ready(runtime, ["chosen"])
                            self.stage(runtime, root, expected, None if index == 0 else answer)
                        self.assertIsNotNone(runtime.process.poll())
                else:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for index, expected in enumerate(oracle):
                            self.stage(runtime, root, expected, None if index == 0 else answer)
                completed = asyncio.run(checkpoint(root))
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen", resume=answer)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                self.assertEqual(asyncio.run(checkpoint(root)), completed)
                self.assertEqual(counts(root), dict.fromkeys(NODES, 1))

        def test_static_breakpoints_advertise_checkpoint_replay(self):
            # Flipped: replay on breakpoint graphs works now (test_langgraph_time_travel.py).
            for when in ("before", "after"):
                with S.project(source(when), GRAPHS) as root:
                    with S.child(root) as runtime:
                        entry, = self.ready(runtime, ["chosen"])
                        self.assertEqual(entry["checkpointReplay"], "idle-root-sdk-v1")
                        self.assertEqual(entry["threadCopy"], "idle-full-history-v1")
                        self.assertEqual(counts(root), dict.fromkeys(NODES, 0))

        def test_before_sequence_matches_native_same_child(self):
            self.sequence("before")

        def test_after_sequence_including_terminal_node_matches_native(self):
            self.sequence("after")

        def test_before_sequence_survives_every_child_restart(self):
            self.sequence("before", restart=True)

        def test_after_sequence_survives_every_child_restart(self):
            self.sequence("after", restart=True)

        def test_every_non_null_json_resume_continues_static_breakpoint(self):
            for answer in (False, 0, "", {}, [], "continue", {"answer": True}):
                self.sequence("before", answer=answer)
                self.sequence("after", answer=answer)

        def test_static_then_dynamic_then_static_keeps_resume_kinds_distinct(self):
            mixed = SOURCE.replace('builder.add_node(name, step(name))',
                'builder.add_node(name, (lambda state: {"total": 1, "steps": [interrupt({"question": "Dynamic answer?"})]}) if name == "second" else step(name))')
            mixed += 'agent = builder.compile(interrupt_before=["first"], interrupt_after=["last"])\n'
            expected = (
                {"kind": "interrupt", "value": {"breakpoint": "before", "node": "first"}},
                {"kind": "interrupt", "value": PROMPT},
                {"kind": "interrupt", "value": {"breakpoint": "after", "node": "last"}},
                {"kind": "final", "output": {"total": 5, "steps": ["input", "first", ANSWER, "last"]}},
            )
            with S.project(mixed, GRAPHS) as root:
                for resume, terminal in zip((None, False, ANSWER, {}), expected, strict=True):
                    with S.child(root) as runtime:
                        status, frames = S.request(runtime, "chosen", resume=resume)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
                        S.REGISTRY.validate_frame(frames[-1])
                self.assertEqual(counts(root), {"first": 1, "second": 0, "last": 1})
                self.assertEqual(asyncio.run(checkpoint(root))[1], expected[-1]["output"])

        def test_new_completed_checkpoint_does_not_reuse_old_static_pause(self):
            conditional = SOURCE.replace('builder.add_edge(START, "first")',
                'builder.add_conditional_edges(START, lambda state: "first" if state["total"] == 2 else "last")')
            conditional += 'agent = builder.compile(interrupt_before=["first"])\n'
            with S.project(conditional, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"],
                                     {"breakpoint": "before", "node": "first"})
                    paused = asyncio.run(checkpoint(root))[0]
                    status, frames = S.request(runtime, "chosen")  # Fresh input, not resume.
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"],
                                     {"total": 5, "steps": ["input", "input", "last"]})
                completed = asyncio.run(checkpoint(root))
                self.assertNotEqual(completed[0], paused)
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen", resume=True)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                self.assertEqual(asyncio.run(checkpoint(root)), completed)
                self.assertEqual(counts(root), {"first": 0, "second": 0, "last": 1})

    class StaticControls(S.Assertions):
        def test_dynamic_interrupt_resume_still_matches_native(self):
            dynamic = SOURCE.split("builder = StateGraph(State)")[0] + '''
builder = StateGraph(State)
builder.add_node("ask", lambda state: {"steps": [interrupt({"question": "Dynamic answer?"})]})
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''
            with S.project(dynamic, GRAPHS) as root:
                oracle = asyncio.run(native_dynamic(root / "dynamic.sqlite3"))
                self.assertEqual(oracle, [{"kind": "interrupt", "value": PROMPT},
                    {"kind": "final", "output": {"total": 2, "steps": ["input", ANSWER]}}])
                for resume, expected in zip((None, ANSWER), oracle, strict=True):
                    with S.child(root) as runtime:
                        status, frames = S.request(runtime, "chosen", resume=resume)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, expected["kind"]), expected)
                        S.REGISTRY.validate_frame(frames[-1])

        def test_resume_without_pending_is_unsupported(self):
            with S.project(SOURCE + "agent = builder.compile()\n", GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen", resume=False)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], OUTPUT)
                completed = asyncio.run(checkpoint(root))
                with S.child(root) as runtime:
                    status, frames = S.request(runtime, "chosen", resume={})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                self.assertEqual(asyncio.run(checkpoint(root)), completed)
                self.assertEqual(counts(root), dict.fromkeys(NODES, 1))

        def test_replay_of_static_checkpoint_is_no_longer_refused(self):
            for when in ("before", "after"):
                with S.project(source(when), GRAPHS) as root:
                    module = importlib.import_module("selected")
                    data = root / ".direct"
                    data.mkdir()
                    state = S.HARNESS.thread_state(data)
                    async def exercise():
                        frames = await S.HARNESS.collect(S.ADAPTER, module.agent, S.INPUT, state)
                        # BASE refuses static run; both BASE and FINAL must refuse replay.
                        self.assertIn(self.terminal(frames, frames[-1]["kind"])["kind"], ("error", "interrupt"))
                        before = await S.ADAPTER.native_history(module.agent, state, limit=10)
                        seen = counts(root)
                        replayed = [frame async for frame in S.ADAPTER.replay(
                            module.agent, None, state, checkpoint_id=before[0]["checkpoint_id"])]
                        self.assertIn(replayed[-1]["kind"], ("interrupt", "final"))
                        self.assertNotEqual(replayed[-1]["kind"], "error")
                    asyncio.run(exercise())

    return StaticBreakpoints, StaticControls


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
    spec = importlib.util.spec_from_file_location("_static_breakpoint_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                for when in ("before", "after"):
                    native_rows[when] = asyncio.run(native_oracle(root / (when + ".sqlite3"), when))
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-static-breakpoint-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_static_oracles": native_rows,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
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
        print("SETUP_ERROR static_breakpoint_fixture", flush=True)
        raise SystemExit(2)
