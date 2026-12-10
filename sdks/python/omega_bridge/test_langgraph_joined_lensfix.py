"""Cloud-only joined-tip regressions: pinned real SDK, SQLite and child restarts.

No model/network calls; HTTP is the existing fixture's loopback transport.
Independent native graphs measure persisted pauses and cancellation settlement.
The red suite has exactly three expected behavioral failures on f7653f3a;
controls add the previously missing integration coverage, not claimed defects.
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import http.client
import importlib
import importlib.util
import json
import os
import re
from pathlib import Path
import shutil
import sys

import _pg_reads as P
import time
from typing import TypedDict
from unittest.mock import patch

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
PROMPT = {"question": "Joined approval?"}
ANSWER = "approved"
OUTPUT = {"total": 3, "steps": ["input", ANSWER]}
HEADER = '''from typing import TypedDict
from pathlib import Path
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: int
    steps: list[str]

def ask(state):
    answer = interrupt({"question": "Joined approval?"})
    with Path(__file__).with_name("answered").open("a") as counter:
        counter.write("x")
    return {"total": state["total"] + 1, "steps": state["steps"] + [answer]}

inner = StateGraph(State)
inner.add_node("ask", ask)
inner.add_edge(START, "ask")
inner.add_edge("ask", END)
'''


def source(kind="root", *, root_static=False, child_static=False):
    if kind == "root":
        return HEADER + ('agent = inner.compile(interrupt_before=["ask"])\n' if root_static
                         else 'agent = inner.compile()\n')
    child_options = 'interrupt_before=["ask"]' if child_static else ''
    outer = '\nouter = StateGraph(State)\n'
    if kind == "declared":
        outer += 'outer.add_node("nested", inner.compile(' + child_options + '))\n'
    else:
        outer += ('async def nested(state):\n    child = inner.compile(' + child_options + ')\n'
                  '    return await child.ainvoke(state)\nouter.add_node("nested", nested)\n')
    return HEADER + outer + '''outer.add_edge(START, "nested")
outer.add_edge("nested", END)
''' + ('agent = outer.compile(interrupt_before=["nested"])\n' if root_static
       else 'agent = outer.compile()\n')


CANCEL_SOURCE = '''from typing import TypedDict
from pathlib import Path
import asyncio
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: int
    steps: list[str]
    label: str
    hold: bool

async def barrier(path):
    for _ in range(1500):
        if path.exists():
            return
        await asyncio.sleep(0.01)
    raise RuntimeError("barrier timed out")

async def ask(state):
    answer = interrupt({"question": "Joined approval?"})
    label = state["label"]
    Path(label + "-started").touch()
    try:
        if state["hold"]:
            await barrier(Path(label + "-release"))
        return {"total": state["total"] + 1, "steps": state["steps"] + [answer]}
    finally:
        Path(label + "-cleanup").touch()
        if state["hold"]:
            await barrier(Path(label + "-release-cleanup"))
        Path(label + "-closed").touch()

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''


def cancel_source(static):
    return (CANCEL_SOURCE.replace('interrupt({"question": "Joined approval?"})', '"static"')
            .replace('agent = builder.compile()', 'agent = builder.compile(interrupt_before=["ask"])')
            if static else CANCEL_SOURCE)


class OracleState(TypedDict):
    total: int
    steps: list[str]
    label: str
    hold: bool


def oracle_graph(kind="root", *, root_static=False, child_static=False):
    """Independently constructed SDK graph, never imports a project or adapter."""
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt

    def approve(state):
        answer = interrupt(PROMPT)
        return {"total": state["total"] + 1, "steps": [*state["steps"], answer]}

    child = StateGraph(OracleState)
    child.add_node("ask", approve)
    child.add_edge(START, "ask")
    child.add_edge("ask", END)
    if kind == "root":
        return child.compile(interrupt_before=["ask"] if root_static else [])
    parent = StateGraph(OracleState)
    if kind == "declared":
        parent.add_node("nested", child.compile(interrupt_before=["ask"] if child_static else []))
    else:
        async def hidden(state):
            return await child.compile().ainvoke(state)
        parent.add_node("nested", hidden)
    parent.add_edge(START, "nested")
    parent.add_edge("nested", END)
    return parent.compile(interrupt_before=["nested"] if root_static else [])


def config(thread="stable"):
    return {"configurable": {"thread_id": thread}}


def scope(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread}))



def opened_saver(database):
    """Mode-selected saver: the deployment's Postgres schema for bridge-owned paths in PG mode, else SQLite."""
    if P.is_pg() and P.target(database) is not None:
        return P.saver(database)
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    return AsyncSqliteSaver.from_conn_string(str(database))

async def persisted(database, graph, thread="stable", *, checkpoint_id=None):
    """Read the SDK's own snapshots and pending-write channels after reopening."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    pg_owned = P.is_pg() and P.target(database) is not None
    if not pg_owned and not database.is_file():
        raise AssertionError("checkpoint_missing")
    async with opened_saver(database) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        lookup = config(thread)
        if checkpoint_id is not None:
            lookup["configurable"]["checkpoint_id"] = checkpoint_id
        snapshot = await live.aget_state(lookup, subgraphs=True)
        saved = await saver.aget_tuple(lookup)
        if saved is None:
            raise AssertionError("persisted_root_missing")
        def shape(state):
            return {"values": state.values, "next": list(state.next), "tasks": [
                {"name": task.name, "interrupts": [pause.value for pause in task.interrupts],
                 "child": shape(task.state) if hasattr(task.state, "tasks") else None}
                for task in state.tasks]}
        null_task = "00000000-0000-0000-0000-000000000000"
        return {"id": saved.config["configurable"]["checkpoint_id"],
                "shape": shape(snapshot),
                "writes": sorted(channel for _, channel, _ in saved.pending_writes or ()),
                # Scope, owning task, value type and value per pending write: enough to tell a
                # cancelled attempt's bookkeeping from any other write.
                "detail": sorted((("global" if task_id == null_task else "task"), str(task_id), channel,
                                  type(value).__name__, repr(value)[:200])
                                 for task_id, channel, value in saved.pending_writes or ()),
                "taskIds": sorted(str(task.id) for task in snapshot.tasks)}


async def native_turn(database, graph, value, *, durability="sync"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    async with opened_saver(database) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        return await live.ainvoke(value, config(), durability=durability)


async def nested_static_oracle(database, *, root_static):
    """A declared child compiled with its own interrupt_before, with or without a root breakpoint before it."""
    from langgraph.types import Command
    inputs = [S.INPUT, *([None] if root_static else []), None, Command(resume=ANSWER)]
    rows = []
    for index, value in enumerate(inputs):
        graph = oracle_graph("declared", root_static=root_static, child_static=True)
        output = await native_turn(database, graph, value)
        pauses = output.get("__interrupt__", ())
        if root_static and index == 0:
            terminal = {"kind": "interrupt", "value": {"breakpoint": "before", "node": "nested"}}
        elif pauses:
            terminal = {"kind": "interrupt", "value": pauses[0].value}
        elif index < len(inputs) - 1:
            terminal = {"kind": "interrupt", "value": {"breakpoint": "before", "node": "ask"}}
        else:
            terminal = {"kind": "final", "output": output}
        rows.append({"terminal": terminal, **await persisted(database, graph)})
    return rows


async def native_oracle(database, kind="root", *, root_static=False, durability="sync"):
    from langgraph.types import Command
    inputs = (S.INPUT, None, Command(resume=ANSWER)) if root_static else (S.INPUT, Command(resume=ANSWER))
    rows = []
    for index, value in enumerate(inputs):
        graph = oracle_graph(kind, root_static=root_static)
        output = await native_turn(database, graph, value, durability=durability)
        pauses = output.get("__interrupt__", ())
        terminal = ({"kind": "interrupt", "value": {"breakpoint": "before", "node": "nested" if kind == "declared" else "ask"}}
                    if root_static and index == 0 else
                    {"kind": "interrupt", "value": pauses[0].value} if pauses else
                    {"kind": "final", "output": output})
        rows.append({"terminal": terminal, **await persisted(database, graph)})
    return rows


def request(runtime, *, resume=None, thread="stable", run="joined", input=None, **options):
    return runtime.request("POST", "runs", {
        "runId": run, "entryId": "chosen", "threadId": thread,
        "input": S.INPUT if input is None else input, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True, **options,
    })


def json_request(runtime, method, endpoint, body):
    """Use the child's authenticated loopback transport without POST/SSE parsing."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    headers = {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"}
    try:
        connection.request(method, "/omega-bridge/v1/" + endpoint,
                           json.dumps(body, allow_nan=False).encode(), headers)
        response = connection.getresponse()
        if not response.getheader("Content-Type", "").startswith("application/json"):
            raise AssertionError("expected_json_response")
        payload = response.read(1048577)
        if len(payload) > 1048576:
            raise AssertionError("json_response_too_large")
        return response.status, json.loads(payload)
    finally:
        connection.close()


def sidecars(directory):
    return {name: json.loads((directory / name).read_text())
            for name in ("static-interrupt.json", "interrupt-refused.json") if (directory / name).exists()}


async def native_cancellation(database, static):
    """Measure the same native SDK stream and persisted cancellation boundary."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt
    started, cleanup, release, closed = (asyncio.Event() for _ in range(4))

    async def approve(state):
        answer = "static" if static else interrupt(PROMPT)
        started.set()
        try:
            if state["hold"]:
                await asyncio.Event().wait()
            return {"total": state["total"] + 1, "steps": [*state["steps"], answer]}
        finally:
            if state["hold"]:
                cleanup.set()
                await release.wait()
            closed.set()

    builder = StateGraph(OracleState)
    builder.add_node("ask", approve)
    builder.add_edge(START, "ask")
    builder.add_edge("ask", END)
    graph = builder.compile(interrupt_before=["ask"] if static else [])

    async def turn(value):
        # Values-only ainvoke can use the SDK's single-task cancellation fast path;
        # the adapter uses multiplexed/subgraph astream, whose runner commits cancelled-task writes.
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
            output = None
            async for namespace, mode, chunk in live.astream(
                    value, config(), stream_mode=["messages", "updates", "values", "custom"],
                    version="v1", durability="sync", subgraphs=True):
                if not namespace and mode == "values":
                    output = chunk
            return output

    async def resume_persisted():
        # Node entry does not order the SDK's asynchronous command write: wait for persistence explicitly.
        while "__resume__" not in (await persisted(database, graph))["writes"]:
            await asyncio.sleep(0.01)

    first = {**S.INPUT, "label": "first", "hold": True}
    second = {**S.INPUT, "label": "second", "hold": False}
    await turn(first)
    paused = await persisted(database, graph)
    task = asyncio.create_task(turn(None if static else Command(resume=ANSWER)))
    try:
        await asyncio.wait_for(started.wait(), 5)
        if not static:
            await asyncio.wait_for(resume_persisted(), 5)
        task.cancel()
        await asyncio.wait_for(cleanup.wait(), 5)
        during = await persisted(database, graph)
        release.set()
        with contextlib.suppress(asyncio.CancelledError):
            await task
        if not task.cancelled() or not closed.is_set():
            raise AssertionError("native_cancel_not_settled")
    finally:
        release.set()
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    settled = await persisted(database, graph)
    await turn(second)
    successor = await persisted(database, graph)
    settled = await persisted(database, graph, checkpoint_id=settled["id"])
    output = await turn(None if static else Command(resume=ANSWER))
    return {"paused": paused, "during": during, "settled": settled, "successor": successor, "output": output}


def cases():
    class Checks(S.Assertions):
        def saved(self, root, graph, thread="stable"):
            return asyncio.run(persisted(scope(root, thread) / "checkpoints.sqlite3", graph, thread))

        def compare_saved(self, actual, expected):
            self.assertEqual(actual["shape"], expected["shape"])
            self.assertEqual(actual["writes"], expected["writes"])

        def compare_cancelled(self, actual, expected, answer):
            # A cancelled attempt's own bookkeeping is SDK scheduling. The runner records an
            # __error__ (CancelledError) for the cancelled task, and a task-local __resume__
            # ([answer]) once the node has consumed its answer, only when cancellation lands after
            # those points; native runs vary the same way. Only exactly those records may differ.
            self.assertEqual(actual["shape"], expected["shape"])
            # A static continuation consumes no answer: its resume records must match native exactly.
            bookkeeping = ("__error__",) if answer is None else ("__error__", "__resume__")
            # Interrupt ids hash the owning task's namespace, and native and adapter task ids differ.
            unscoped = lambda value: re.sub(r"id='[0-9a-f]{32}'", "id=<task-scoped>", value)
            other = lambda saved: sorted((scope, channel, kind, unscoped(value)) for scope, _, channel, kind, value in saved["detail"]
                                         if channel not in bookkeeping)
            self.assertEqual(other(actual), other(expected))
            for saved in (actual, expected):
                for scope, task_id, channel, kind, value in saved["detail"]:
                    if channel == "__error__":
                        # The SDK persists a cancelled task's error as the string "CancelledError()".
                        self.assertIn((scope, kind, value), {("task", "str", repr("CancelledError()")),
                                                             ("task", "CancelledError", "CancelledError()")})
                        self.assertIn(task_id, saved["taskIds"])
                    elif channel == "__resume__" and answer is not None:
                        self.assertIn((scope, value), {("global", repr(answer)), ("task", repr([answer]))})
                        if scope == "task":
                            self.assertIn(task_id, saved["taskIds"])
            global_resume = lambda saved: sorted(value for scope, _, channel, _, value in saved["detail"]
                                                 if channel == "__resume__" and scope == "global")
            self.assertEqual(global_resume(actual), global_resume(expected))

        def stage(self, runtime, root, graph, expected, **options):
            status, frames = request(runtime, **options)
            self.assertEqual(status, 200)
            terminal = expected["terminal"]
            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
            self.compare_saved(self.saved(root, graph), expected)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)

        def sequence(self, kind, *, root_static=False, durability="sync"):
            with S.project(source(kind, root_static=root_static), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", kind,
                                                   root_static=root_static, durability=durability))
                self.assertEqual(oracle[-1]["terminal"], {"kind": "final", "output": OUTPUT})
                answers = (None, True, ANSWER) if root_static else (None, ANSWER)
                pids = set()
                for index, (answer, expected) in enumerate(zip(answers, oracle, strict=True)):
                    with S.child(root) as runtime:
                        self.assertNotIn(runtime.process.pid, pids)
                        pids.add(runtime.process.pid)
                        self.ready(runtime, ["chosen"])
                        self.stage(runtime, root, graph, expected, resume=answer, durability=durability)
                    self.assertIsNotNone(runtime.process.poll())
                    saved = self.saved(root, graph)
                    if root_static and index == 0:
                        self.assertEqual(sidecars(scope(root)), {"static-interrupt.json": [
                            "stable", saved["id"], expected["terminal"]["value"], ["", saved["id"]]]})
                        self.assertFalse((root / "answered").exists())
                    else:
                        self.assertEqual(sidecars(scope(root)), {})
                    if expected["terminal"]["kind"] == "interrupt" and not (root_static and index == 0):
                        self.assertIn("__interrupt__", saved["writes"])
                self.assertEqual((root / "answered").read_text(), "x")

        def wait(self, condition, timeout=8):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and not condition():
                time.sleep(0.01)
            self.assertTrue(condition(), "barrier_not_reached")

        def future(self, future, kind):
            self.wait(future.done, 12)
            status, frames = future.result()
            self.assertEqual(status, 200)
            return self.terminal(frames, kind)

    class JoinedRegressions(Checks):
        def test_root_before_declared_child_restarts_into_dynamic_pause_then_finishes(self):
            self.sequence("declared", root_static=True)
            # A root breakpoint configuration must not bless the later child pause: that pause is proven on its own.
            with S.project(source("declared", root_static=True, child_static=True), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                oracle = asyncio.run(nested_static_oracle(root / "oracle.sqlite3", root_static=True))
                self.assertEqual([row["terminal"]["value"] for row in oracle[:3]], [
                    {"breakpoint": "before", "node": "nested"}, {"breakpoint": "before", "node": "ask"}, PROMPT])
                for answer, expected in zip((None, True, True, ANSWER), oracle, strict=True):
                    with S.child(root) as runtime:
                        status, frames = request(runtime, resume=answer)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, expected["terminal"]["kind"]), expected["terminal"])
                    self.compare_saved(self.saved(root, graph), expected)
                self.assertEqual((root / "answered").read_text(), "x")

        def copy_direct(self, graph, source_dir, target):
            # Synthetic companion bytes are opaque to checkpoint copying, not opened.
            companions = [source_dir / ("store.sqlite3" + suffix) for suffix in ("-wal", "-shm", "-journal")
                          if not (source_dir / ("store.sqlite3" + suffix)).exists()]
            try:
                for path in companions:
                    path.write_bytes(b"store-only-companion")
                before = {path.name: S.digest(path) for path in source_dir.iterdir()}
                with patch("shutil.copyfile", wraps=shutil.copyfile) as copied:
                    try:
                        S.ADAPTER.copy_thread(graph, entry_id="chosen", source_thread_id="unit-thread", target_thread_id="target",
                                              source_data_dir=str(source_dir), target_data_dir=str(target))
                    except (ValueError, OSError):
                        self.fail("run_then_copy_refused")
                self.assertEqual({path.name: S.digest(path) for path in source_dir.iterdir()}, before)
                self.assertTrue(all(not Path(call.args[0]).name.startswith("store.sqlite3")
                                    for call in copied.call_args_list))
                self.assertEqual({path.name for path in target.iterdir()}, {"checkpoints.sqlite3"})
            finally:
                for path in companions:
                    path.unlink(missing_ok=True)

        def test_direct_unused_store_does_not_break_run_then_copy(self):
            with S.project() as root:
                graph = importlib.import_module("selected").agent
                source_dir, target = root / "direct", root / "target"
                source_dir.mkdir(mode=0o700)
                target.mkdir(mode=0o700)
                state = S.HARNESS.thread_state(source_dir)
                expected = asyncio.run(S.native_turn(root / "native.sqlite3", "unit-thread"))
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                self.assertEqual(self.terminal(frames)["output"], expected)
                self.assertTrue(S.ADAPTER.supports_thread_copy(graph))
                self.assertTrue((source_dir / "store.sqlite3").is_file())
                self.assertFalse((root / ".direct.langgraph-store").exists())
                self.copy_direct(graph, source_dir, target)
                target_state = {**state, "runId": "unit-run-target", "threadId": "target", "dataDir": str(target)}  # a run id per run
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, target_state))
                expected = asyncio.run(S.native_turn(root / "native.sqlite3", "unit-thread"))
                self.assertEqual(self.terminal(frames)["output"], expected)
                self.assertTrue((target / "store.sqlite3").is_file())
                self.assertFalse((root / ".target.langgraph-store").exists())
            self.used_direct_store()

        def used_direct_store(self):
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
            from langgraph.config import get_store
            from langgraph.graph import StateGraph, START, END
            from langgraph.store.sqlite.aio import AsyncSqliteStore

            class MemoryState(TypedDict):
                found: dict | None

            async def remember(state):
                item = await get_store().aget(("prefs",), "favorite")
                return {"found": None if item is None else item.value}

            builder = StateGraph(MemoryState)
            builder.add_node("remember", remember)
            builder.add_edge(START, "remember")
            builder.add_edge("remember", END)
            graph = builder.compile()
            with S.project() as root:
                boundary, target = root / "boundary", root / "target"
                boundary.mkdir(mode=0o700)
                source_dir = boundary / "direct"
                source_dir.mkdir(mode=0o700)
                target.mkdir(mode=0o700)
                state = S.HARNESS.thread_state(source_dir)

                async def seed(value):
                    async with AsyncSqliteStore.from_conn_string(str(source_dir / "store.sqlite3")) as store:
                        await store.setup()
                        await store.aput(("prefs",), "favorite", value)

                async def replay():
                    async with AsyncSqliteSaver.from_conn_string(str(source_dir / "checkpoints.sqlite3")) as saver:
                        native = builder.compile(checkpointer=saver)
                        snapshots = [snapshot async for snapshot in native.aget_state_history(config("unit-thread"))]
                    checkpoint = next(snapshot.config["configurable"]["checkpoint_id"]
                                      for snapshot in snapshots if snapshot.next == ("remember",))
                    return [frame async for frame in S.ADAPTER.replay(graph, None, state, checkpoint_id=checkpoint)]

                # Seed the original layout before the adapter opens it; no migration.
                asyncio.run(seed({"color": "blue"}))
                boundary.chmod(0o500)
                try:
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, {"found": None}, state))
                    self.assertEqual(self.terminal(frames)["output"], {"found": {"color": "blue"}})
                    asyncio.run(seed({"color": "green"}))
                    self.assertEqual(self.terminal(asyncio.run(replay()))["output"], {"found": {"color": "green"}})
                    self.assertEqual({path.name for path in boundary.iterdir()}, {"direct"})
                    self.copy_direct(graph, source_dir, target)
                    source_store_before = S.digest(source_dir / "store.sqlite3")
                    target_state = {**state, "runId": "unit-run-target", "threadId": "target", "dataDir": str(target)}  # a run id per run
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, {"found": None}, target_state))
                    self.assertEqual(self.terminal(frames)["output"], {"found": None})
                    self.assertTrue((target / "store.sqlite3").is_file())
                    self.assertEqual(S.digest(source_dir / "store.sqlite3"), source_store_before)
                finally:
                    boundary.chmod(0o700)

        def test_registry_static_pause_copy_rebinds_target_and_resumes_after_restart(self):
            with S.project(source(root_static=True), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", root_static=True))
                with S.child(root) as runtime:
                    self.stage(runtime, root, graph, oracle[0])
                    original = sidecars(scope(root))
                    before = self.saved(root, graph)
                    self.assertEqual(json_request(runtime, "POST", "threads/stable/copy", {
                        "entryId": "chosen", "targetThreadId": "target"}),
                        (200, {"status": "copied", "threadId": "target"}))
                    self.assertEqual(sidecars(scope(root)), original)
                    self.assertEqual(self.saved(root, graph), before)
                    self.assertEqual(sidecars(scope(root, "target")), {"static-interrupt.json": [
                        "target", before["id"], oracle[0]["terminal"]["value"], ["", before["id"]]]})
                    if P.is_pg():
                        # No checkpoints file exists in PG mode; the copied rows are in the target thread's schema.
                        self.assertTrue(asyncio.run(persisted(scope(root, "target") / "checkpoints.sqlite3", graph, "target")))
                    for name in ("checkpoints.sqlite3", "static-interrupt.json"):
                        if P.is_pg() and name == "checkpoints.sqlite3":
                            continue
                        self.assertEqual((scope(root, "target") / name).stat().st_mode & 0o777, 0o600)
                for answer, expected in zip((True, ANSWER), oracle[1:], strict=True):
                    with S.child(root) as restarted:
                        status, frames = request(restarted, thread="target", resume=answer)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, expected["terminal"]["kind"]), expected["terminal"])
                        self.compare_saved(self.saved(root, graph, "target"), expected)
                    self.assertEqual(sidecars(scope(root, "target")), {})
                    self.assertEqual(sidecars(scope(root)), original)
                    self.assertEqual(self.saved(root, graph), before)

    class JoinedControls(Checks):
        def test_exit_root_dynamic_pause_persists_and_resumes_after_restart(self):
            self.sequence("root", durability="exit")

        def test_exit_declared_child_pause_persists_and_resumes_after_restart(self):
            self.sequence("declared", durability="exit")

        def test_exit_runtime_child_pause_persists_and_resumes_after_restart(self):
            # Exit persistence now supplies the same single-chain origin proof as
            # sync/async durability; nested static and replay refusals stay below.
            self.sequence("runtime", durability="exit")

        def test_nested_static_pause_matches_native_after_every_restart(self):
            # Was refused: a child compiled with its own interrupt_before now pauses, resumes and finishes as native does.
            with S.project(source("declared", child_static=True), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                oracle = asyncio.run(nested_static_oracle(root / "oracle.sqlite3", root_static=False))
                self.assertEqual([row["terminal"]["kind"] for row in oracle], ["interrupt", "interrupt", "final"])
                self.assertEqual(oracle[0]["terminal"]["value"], {"breakpoint": "before", "node": "ask"})
                self.assertEqual(oracle[1]["terminal"]["value"], PROMPT)
                for answer, expected in zip((None, True, ANSWER), oracle, strict=True):
                    with S.child(root) as runtime:
                        status, frames = request(runtime, resume=answer)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, expected["terminal"]["kind"]), expected["terminal"])
                    self.compare_saved(self.saved(root, graph), expected)
                self.assertEqual((root / "answered").read_text(), "x")

        def cancellation(self, static):
            with S.project(cancel_source(static), GRAPHS) as root:
                native = asyncio.run(native_cancellation(root / "oracle.sqlite3", static))
                graph = importlib.import_module("selected").agent
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=2) as pool:
                    first_input = {**S.INPUT, "label": "first", "hold": True}
                    second_input = {**S.INPUT, "label": "second", "hold": False}
                    status, frames = request(runtime, run="initial", input=first_input)
                    self.assertEqual(status, 200)
                    self.terminal(frames, "interrupt")
                    paused = self.saved(root, graph)
                    self.compare_saved(paused, native["paused"])
                    initial_sidecars = sidecars(scope(root))
                    self.assertEqual(initial_sidecars, {"static-interrupt.json": [
                        "stable", paused["id"], {"breakpoint": "before", "node": "ask"}, ["", paused["id"]]]} if static else {})
                    first = pool.submit(request, runtime, run="resuming", resume=True if static else ANSWER)
                    try:
                        self.wait(lambda: (root / "first-started").exists())
                        if not static:
                            self.wait(lambda: "__resume__" in self.saved(root, graph)["writes"])
                        successor = pool.submit(request, runtime, run="replacement", input=second_input,
                                                multitaskStrategy="interrupt")
                        self.wait(lambda: (root / "first-cleanup").exists())
                        self.assertFalse(successor.done())
                        self.assertFalse((root / "second-started").exists())
                        # A Continue spends its static-pause marker as it takes it; the cancelled run leaves none behind.
                        self.assertEqual(sidecars(scope(root)), {})
                        during = self.saved(root, graph)
                        self.compare_cancelled(during, native["during"], None if static else ANSWER)
                        self.assertEqual(during["id"], paused["id"])
                        self.assertEqual(runtime.request("DELETE", "threads/stable"), (409, {"error": "thread_busy"}))
                        (root / "first-release-cleanup").touch()
                        self.assertEqual(self.future(first, "cancelled"), {"kind": "cancelled"})
                        self.assertTrue((root / "first-closed").exists())
                        terminal = self.future(successor, "interrupt")
                        self.assertEqual(terminal["value"], {"breakpoint": "before", "node": "ask"} if static else PROMPT)
                        saved = self.saved(root, graph)
                        self.compare_saved(saved, native["successor"])
                        settled = asyncio.run(persisted(scope(root) / "checkpoints.sqlite3", graph,
                                                         checkpoint_id=paused["id"]))
                        self.compare_cancelled(settled, native["settled"], None if static else ANSWER)
                        self.assertEqual(native["settled"]["id"], native["paused"]["id"])
                        self.assertNotEqual(saved["id"], paused["id"])
                        self.assertEqual(saved["shape"]["values"]["steps"], ["input"])
                        self.assertEqual(sidecars(scope(root)), {"static-interrupt.json": [
                            "stable", saved["id"], terminal["value"], ["", saved["id"]]]} if static else {})
                    finally:
                        (root / "first-release").touch()
                        (root / "first-release-cleanup").touch()
                with S.child(root) as restarted:
                    status, frames = request(restarted, resume=True if static else ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": native["output"]})
                self.assertEqual(sidecars(scope(root)), {})
                self.assertEqual(self.saved(root, graph)["shape"]["next"], [])

        def test_interrupt_strategy_during_dynamic_resume_matches_native_checkpoint(self):
            self.cancellation(False)

        def test_interrupt_strategy_during_static_resume_keeps_sidecar_consistent(self):
            self.cancellation(True)

        def test_copy_rejects_invalid_static_metadata_and_preserves_filesystem_guards(self):
            with S.project(source(root_static=True), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                with S.child(root) as runtime:
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.terminal(frames, "interrupt")
                directory = scope(root)
                marker = directory / "static-interrupt.json"
                valid = marker.read_text()
                target = root / "target"
                target.mkdir(mode=0o700)
                def copy():
                    S.ADAPTER.copy_thread(graph, entry_id="chosen", source_thread_id="stable", target_thread_id="target",
                                          source_data_dir=str(directory), target_data_dir=str(target))
                for invalid in ('null', '{}', '["other", "id", {}]',
                                json.dumps(["stable", "missing", {"breakpoint": "before", "node": "ask"}])):
                    marker.write_text(invalid)
                    with self.assertRaises(ValueError):
                        copy()
                    self.assertEqual(list(target.iterdir()), [])
                    self.assertEqual(marker.read_text(), invalid)
                marker.write_text(valid)
                for name in ("unknown-file", "interrupt-refused.json"):
                    extra = directory / name
                    extra.write_text("[]")
                    try:
                        with self.assertRaises(ValueError):
                            copy()
                        self.assertEqual(list(target.iterdir()), [])
                    finally:
                        extra.unlink()
                marker.unlink()
                backing = root / "backing"
                backing.write_text(valid)
                marker.symlink_to(backing)
                try:
                    with self.assertRaises(ValueError):
                        copy()
                finally:
                    marker.unlink()
                os.link(backing, marker)
                try:
                    with self.assertRaises(ValueError):
                        copy()
                finally:
                    marker.unlink()
                marker.write_text(valid)
                # Ignored store artifacts still obey every source-file safety check.
                for suffix in ("", "-wal", "-shm", "-journal"):
                    extra = directory / ("store.sqlite3" + suffix)
                    for kind in ("symlink", "hardlink", "directory"):
                        if kind == "symlink":
                            extra.symlink_to(backing)
                        elif kind == "hardlink":
                            os.link(backing, extra)
                        else:
                            extra.mkdir()
                        try:
                            with self.assertRaises(ValueError):
                                copy()
                            self.assertEqual(list(target.iterdir()), [])
                            self.assertEqual(marker.read_text(), valid)
                        finally:
                            if kind == "directory":
                                extra.rmdir()
                            else:
                                extra.unlink()
                # Publishing two artifacts must still roll back only our own links.
                real_link = os.link
                def fail_database(src, dst, *args, **kwargs):
                    if Path(dst).name == "checkpoints.sqlite3":
                        raise OSError("injected_publish_failure")
                    return real_link(src, dst, *args, **kwargs)
                with patch("os.link", side_effect=fail_database):
                    with self.assertRaises((ValueError, OSError)):
                        copy()
                self.assertEqual(list(target.iterdir()), [])
                self.assertEqual(marker.read_text(), valid)

    return JoinedRegressions, JoinedControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_joined_lensfix_selection", selection)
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
            helper = Path(args.bridge_root) / "omega_bridge/adapters/_langgraph_thread_copy.py"
            bindings["omega_bridge/adapters/_langgraph_thread_copy.py"] = S.digest(helper)
            S.HARNESS.TERMINALS.add("cancelled")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-joined-lensfix-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child and direct copy; native SDK oracles; no Studio/deployment claim",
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
        print("SETUP_ERROR joined_lensfix_fixture", flush=True)
        raise SystemExit(2)
