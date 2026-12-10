"""Cloud-only G11: bounded FIFO enqueue and checkpoint rollback, real pinned SDK.

Same CLI/bindings as test_langgraph_sequential_interrupts.py. No models or external
network. Independent native LangGraph oracle; loopback uses the existing child.
Queue contract: two waiting requests per thread, 30 seconds total admission wait.
Rollback restores the pre-run SQLite checkpoint state and continuation markers;
cancelled-run checkpoints and writes are removed, not retained as an abandoned
branch. No Store or node side effects are undone. RED expectations are assertions,
never import/setup errors.
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import http.client
import importlib.util
import json
import operator
import os
from pathlib import Path
import sqlite3
import sys
import time
from typing import Annotated, TypedDict
from unittest import mock

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import Annotated, TypedDict
import asyncio
import json
import operator
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]
    label: str
    hold: bool
    cleanup: bool

async def barrier(path):
    for _ in range(6000):
        if path.exists():
            return
        await asyncio.sleep(0.01)
    raise RuntimeError("node barrier timed out")

def prepare(state):
    label = state["label"]
    Path(label + "-seen").write_text(json.dumps({key: state[key] for key in ("total", "steps")}))
    Path(label + "-prepared").touch()
    return {"total": 1, "steps": ["prepared-" + label]}

async def finish(state):
    label = state["label"]
    Path(label + "-started").touch()
    try:
        if state["hold"]:
            await barrier(Path(label + "-release"))
        return {"total": 1, "steps": ["finished-" + label]}
    finally:
        Path(label + "-cleanup").touch()
        if state["cleanup"]:
            await barrier(Path(label + "-release-cleanup"))
        Path(label + "-closed").touch()

builder = StateGraph(State)
builder.add_node("prepare", prepare)
builder.add_node("finish", finish)
builder.add_edge(START, "prepare")
builder.add_edge("prepare", "finish")
builder.add_edge("finish", END)
agent = builder.compile()
'''


CLEANUP_GATE = '''
from contextlib import asynccontextmanager
from omega_bridge.adapters import langgraph as adapter
_store = adapter._execution_store
@asynccontextmanager
async def gated_store(agent, state):
    async with _store(agent, state) as store:
        yield store
        if Path("gate-store-cleanup").exists():
            Path("gate-store-cleanup").unlink()
            Path("store-cleanup-entered").touch()
            try:
                await barrier(Path("release-store-cleanup"))
            finally:
                Path("store-cleanup-exited").touch()
adapter._execution_store = gated_store
'''


ORIGIN_PROBE = '''
from omega_bridge.adapters import langgraph as adapter
_origin = adapter._interrupt_task
async def traced_origin(graph, snapshot, saver, namespace="", **options):
    result = await _origin(graph, snapshot, saver, namespace, **options)
    if result is None:
        saved = await saver.aget_tuple(snapshot.config)
        with Path("fork-origin.txt").open("a") as evidence:
            evidence.write(repr({"namespace": namespace, "snapshot": snapshot,
                                 "saved_config": None if saved is None else saved.config,
                                 "writes": None if saved is None else saved.pending_writes}) + "\\n")
    return result
adapter._interrupt_task = traced_origin
'''


def persisted_contents(root):
    """Raw checkpoint payloads and interrupt pending writes, across namespaces."""
    if P.is_pg():
        with P.sync_conn(database(root)) as connection:
            freeze = lambda row: tuple(repr(value) for value in row.values())
            return {
                "checkpoints": {freeze(row) for row in connection.execute(
                    "SELECT * FROM checkpoints WHERE thread_id = 'stable'").fetchall()},
                "interrupts": {freeze(row) for row in connection.execute(
                    "SELECT * FROM checkpoint_writes WHERE thread_id = 'stable' AND channel = '__interrupt__'").fetchall()},
            }
    with contextlib.closing(sqlite3.connect(str(database(root)))) as connection:
        return {
            "checkpoints": set(connection.execute("SELECT * FROM checkpoints").fetchall()),
            "interrupts": set(connection.execute(
                "SELECT * FROM writes WHERE channel = '__interrupt__'").fetchall()),
        }


def request(runtime, label, *, thread="stable", strategy=None, hold=False, cleanup=False, resume=None):
    body = {"runId": label, "entryId": "chosen", "threadId": thread,
            "input": {"total": 0, "steps": [], "label": label, "hold": hold, "cleanup": cleanup},
            "previous": None, "history": [], "resume": resume, "traceparent": "", "contentLane": True}
    if strategy is not None:
        body["multitaskStrategy"] = strategy
    return runtime.request("POST", "runs", body)


def json_request(runtime, endpoint):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, b"{}", {
            "Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if not response.getheader("Content-Type", "").startswith("application/json"):
            raise AssertionError("expected_json_response")
        payload = response.read(1048577)
        if len(payload) > 1048576:
            raise AssertionError("json_response_too_large")
        return response.status, json.loads(payload)
    finally:
        connection.close()


def projection(output):
    return {key: output[key] for key in ("total", "steps")}


class OracleState(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]


async def native_oracle(database, labels):
    """Independent SDK-only sequential execution; no product/project imports."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END

    outputs = []
    for label in labels:
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            builder = StateGraph(OracleState)
            builder.add_node("prepare", lambda state: {"total": 1, "steps": ["prepared-" + label]})
            builder.add_node("finish", lambda state: {"total": 1, "steps": ["finished-" + label]})
            builder.add_edge(START, "prepare")
            builder.add_edge("prepare", "finish")
            builder.add_edge("finish", END)
            outputs.append(await builder.compile(checkpointer=saver).ainvoke(
                {"total": 0, "steps": []}, {"configurable": {"thread_id": "native"}}, durability="sync"))
    return outputs


def database(root, thread="stable"):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread})
    return root.joinpath(".data", *parts, "checkpoints.sqlite3")


def checkpoint_rows(root):
    # Inspect all namespaces and pending-write identities, not just latest state.
    if P.is_pg():
        with P.sync_conn(database(root)) as connection:
            return {table: [tuple(row.values()) for row in connection.execute(
                f"SELECT checkpoint_ns, checkpoint_id FROM {relation} WHERE thread_id = 'stable' "
                "ORDER BY checkpoint_ns, checkpoint_id").fetchall()]
                    for table, relation in (("checkpoints", "checkpoints"), ("writes", "checkpoint_writes"))}
    with contextlib.closing(sqlite3.connect(str(database(root)))) as connection:
        return {table: connection.execute(
            f"SELECT checkpoint_ns, checkpoint_id FROM {table} ORDER BY checkpoint_ns, checkpoint_id").fetchall()
                for table in ("checkpoints", "writes")}


async def native_fork_oracle(path, *, seed):
    """Real SDK cancellation then checkpoint time travel, without adapter imports.

    A never-started native thread supplies the fresh-branch oracle. Existing
    checkpoints use the SDK's checkpoint_id directly, not sequential replay.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END

    started = asyncio.Event()
    seen = {}
    label = "seed"
    def prepare(state):
        seen[label] = projection(state)
        return {"total": 1, "steps": ["prepared-" + label]}
    async def finish(state):
        if label == "first":
            started.set()
            await asyncio.Event().wait()
        return {"total": 1, "steps": ["finished-" + label]}
    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        builder = StateGraph(OracleState)
        builder.add_node("prepare", prepare)
        builder.add_node("finish", finish)
        builder.add_edge(START, "prepare")
        builder.add_edge("prepare", "finish")
        builder.add_edge("finish", END)
        graph = builder.compile(checkpointer=saver)
        config = {"configurable": {"thread_id": "native"}}
        if seed:
            await graph.ainvoke({"total": 0, "steps": []}, config, durability="sync")
        before = await graph.aget_state(config)
        label = "first"
        owner = asyncio.create_task(graph.ainvoke({"total": 0, "steps": []}, config, durability="sync"))
        await asyncio.wait_for(started.wait(), 5)
        owner.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await owner
        label = "second"
        fork = before.config if seed else {"configurable": {"thread_id": "native-fresh"}}
        output = await graph.ainvoke({"total": 0, "steps": []}, fork, durability="sync")
        return {"before": seen[label], "output": projection(output)}


async def native_nested_fork_oracle(path, *, full_config):
    """SDK-only persisted nested pause, cancelled new input, historical resume.

    Compare the SDK snapshot's complete config with G11's ID-only selection;
    retain the exact snapshot/write identities in assertion evidence, not logs.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    class State(TypedDict):
        label: str
        hold: bool
        answer: str
        finished: bool

    started = asyncio.Event()

    def build(saver):
        def ask(state):
            return {} if state["label"] == "first" else {"answer": interrupt("nested-question")}

        async def finish(state):
            if state["hold"]:
                started.set()
                await asyncio.Event().wait()
            return {"finished": True}

        child = StateGraph(State)
        child.add_node("ask", ask)
        child.add_node("finish", finish)
        child.add_edge(START, "ask")
        child.add_edge("ask", "finish")
        child.add_edge("finish", END)
        root = StateGraph(State)
        root.add_node("child", child.compile())
        root.add_edge(START, "child")
        root.add_edge("child", END)
        return root.compile(checkpointer=saver)

    config = {"configurable": {"thread_id": "native-nested"}}
    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        graph = build(saver)
        await graph.ainvoke({"label": "seed", "hold": False}, config, durability="sync")
        before = await graph.aget_state(config, subgraphs=True)
    selected = before.config if full_config else {"configurable": {
        "thread_id": "native-nested", "checkpoint_id": before.config["configurable"]["checkpoint_id"]}}
    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        graph = build(saver)
        owner = asyncio.create_task(graph.ainvoke({"label": "first", "hold": True}, config, durability="sync"))
        try:
            await asyncio.wait_for(started.wait(), 5)
        finally:
            owner.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await owner
        snapshot = await graph.aget_state(selected, subgraphs=True)
        saved = await saver.aget_tuple(snapshot.config)
        evidence = {"snapshot": repr(snapshot), "root_writes": repr(saved.pending_writes), "child_writes": []}
        for task in snapshot.tasks:
            if hasattr(task.state, "tasks"):
                nested = await saver.aget_tuple(task.state.config)
                evidence["child_writes"].append(None if nested is None else repr(nested.pending_writes))
        try:
            output = await asyncio.wait_for(graph.ainvoke(Command(resume="fork"), selected, durability="sync"), 5)
        except Exception as error:
            return {**evidence, "error": type(error).__name__}
        return {**evidence, "output": output}


async def history(root):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    opened = P.saver(database(root)) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database(root)))
    async with opened as saver:
        return [saved async for saved in saver.alist({"configurable": {"thread_id": "stable", "checkpoint_ns": ""}})]


def cases():
    class Helpers(S.Assertions):
        def wait(self, condition, timeout=5):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and not condition():
                time.sleep(0.01)
            self.assertTrue(condition(), "deterministic_barrier_not_reached")

        def marker(self, root, name):
            self.wait(lambda: (root / name).exists())

        def result(self, future, kind="final"):
            self.wait(future.done, timeout=10)
            status, frames = future.result()
            self.assertEqual(status, 200)
            return self.terminal(frames, kind)

        def branch(self, saved):
            by_id = {item.config["configurable"]["checkpoint_id"]: item for item in saved}
            branch, current = [], saved[0]
            while True:
                identity = current.config["configurable"]["checkpoint_id"]
                self.assertNotIn(identity, branch, "checkpoint_parent_cycle")
                branch.append(identity)
                if current.parent_config is None:
                    return branch
                parent = current.parent_config["configurable"]["checkpoint_id"]
                self.assertIn(parent, by_id, "checkpoint_parent_missing")
                current = by_id[parent]

        def native_files_only(self, root):
            leaf = database(root).parent
            if P.is_pg():
                # Postgres mode: the native chain lives in the deployment schema, so the thread's directory holds no
                # native file; an ordinary run must still leave no non-native files there.
                self.assertFalse(leaf.exists() and any(leaf.iterdir()), "ordinary_run_created_non_native_files")
                return
            allowed = {"checkpoints.sqlite3" + suffix for suffix in ("", "-wal", "-shm", "-journal")}
            self.assertTrue(leaf.is_dir())
            self.assertTrue(set(path.name for path in leaf.iterdir()) <= allowed,
                            "ordinary_run_created_non_native_files")
            self.assertTrue(all(path.is_file() for path in leaf.iterdir()))

        def admitted(self, runtime, label, future):
            # Duplicate runId is an observable reservation; no scheduler sleeps or
            # runtime monkeypatches are needed to establish FIFO arrival order.
            def reserved():
                if future.done():
                    self.assertEqual(future.result()[0], 200, "strategy_refused_before_admission")
                    self.fail("queued_run_finished_before_predecessor")
                return request(runtime, label) == (409, {"error": "run_active"})
            self.wait(reserved)

        @contextlib.contextmanager
        def running(self, *, seed=False, cleanup=False, source=SOURCE):
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                if seed:
                    status, frames = request(runtime, "seed")
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                with ThreadPoolExecutor(max_workers=4) as pool:
                    first = pool.submit(request, runtime, "first", hold=True, cleanup=cleanup)
                    try:
                        self.marker(root, "first-started")
                        yield root, runtime, pool, first
                    finally:
                        for label in ("first", "second", "third", "overflow"):
                            (root / (label + "-release")).touch()
                            (root / (label + "-release-cleanup")).touch()

    class EnqueueRollbackRegressions(Helpers):
        def test_enqueue_three_runs_fifo_and_native_checkpoint_chain(self):
            with self.running() as (root, runtime, pool, first):
                expected = asyncio.run(native_oracle(root / "native.sqlite3", ("first", "second", "third")))
                second = pool.submit(request, runtime, "second", strategy="enqueue", hold=True)
                self.admitted(runtime, "second", second)
                third = pool.submit(request, runtime, "third", strategy="enqueue")
                self.admitted(runtime, "third", third)
                self.assertFalse((root / "second-prepared").exists())
                self.assertFalse((root / "third-prepared").exists())
                self.assertEqual(runtime.request("DELETE", "threads/stable"), (409, {"error": "thread_busy"}))
                (root / "first-release").touch()
                self.assertEqual(projection(self.result(first)["output"]), expected[0])
                self.marker(root, "second-started")
                self.assertFalse((root / "third-prepared").exists())
                (root / "second-release").touch()
                self.assertEqual(projection(self.result(second)["output"]), expected[1])
                self.assertEqual(projection(self.result(third)["output"]), expected[2])
                self.assertEqual(json.loads((root / "second-seen").read_text()), expected[0])
                self.assertEqual(json.loads((root / "third-seen").read_text()), expected[1])
                saved = asyncio.run(history(root))
                self.assertEqual(projection(saved[0].checkpoint["channel_values"]), expected[2])
                for child, parent in zip(saved, saved[1:]):
                    self.assertEqual(child.parent_config, parent.config)

        def test_enqueue_five_waiters_all_run_in_fifo_order(self):
            with self.running() as (root, runtime, pool, first):
                labels = ["w1", "w2", "w3", "w4", "w5"]
                everyone = ["first", *labels]
                with ThreadPoolExecutor(max_workers=len(labels)) as waiters:
                    waiting = []
                    for label in labels:
                        future = waiters.submit(request, runtime, label, strategy="enqueue")
                        self.admitted(runtime, label, future)
                        waiting.append(future)
                    (root / "first-release").touch()
                    self.result(first)
                    steps = [self.result(future)["output"]["steps"] for future in waiting]
                self.assertEqual(steps, [[item for name in everyone[:i + 2] for item in ("prepared-" + name, "finished-" + name)]
                                         for i in range(len(labels))])

        def test_enqueue_bound_is_64_and_the_next_request_is_refused_without_cancelling_owner(self):
            with self.running() as (root, runtime, pool, first):
                with ThreadPoolExecutor(max_workers=70) as many:
                    waiting = []
                    for index in range(64):
                        label = "w%d" % index
                        future = many.submit(request, runtime, label, strategy="enqueue")
                        self.admitted(runtime, label, future)
                        waiting.append(future)
                    self.assertEqual(request(runtime, "overflow", strategy="enqueue"),
                                     (409, {"error": "thread_queue_full"}))
                    self.assertFalse(first.done())
                    self.assertFalse((root / "first-cleanup").exists())
                    self.assertFalse((root / "overflow-prepared").exists())
                    (root / "first-release").touch()
                    self.result(first)
                    for future in waiting:
                        self.wait(future.done, timeout=60)
                        self.assertEqual(future.result()[0], 200)
                    self.assertEqual(json.loads((root / "w63-seen").read_text())["steps"][-1], "finished-w62")

        def test_rollback_restores_pre_run_checkpoint_and_removes_cancelled_branch(self):
            """Restore the pre-run chain; remove cancelled rows before replacement."""
            with S.project(SOURCE, GRAPHS) as root:
                expected = asyncio.run(native_fork_oracle(root / "native.sqlite3", seed=True))
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=2) as pool:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime, "seed")
                    self.assertEqual(status, 200)
                    self.assertEqual(projection(self.terminal(frames)["output"]), expected["before"])
                    pre_run = asyncio.run(history(root))[0].config["configurable"]["checkpoint_id"]
                    before = checkpoint_rows(root)
                    first = pool.submit(request, runtime, "first", hold=True, cleanup=True)
                    try:
                        self.marker(root, "first-started")
                        cancelled_ids = set(checkpoint_rows(root)["checkpoints"]) - set(before["checkpoints"])
                        self.assertTrue(cancelled_ids)
                        second = pool.submit(request, runtime, "second", strategy="rollback")
                        self.admitted(runtime, "second", second)
                        self.marker(root, "first-cleanup")
                        self.assertFalse(second.done())
                        self.assertFalse((root / "second-prepared").exists())
                        self.assertEqual(request(runtime, "third"), (409, {"error": "thread_busy"}))
                        self.assertEqual(runtime.request("DELETE", "threads/stable"), (409, {"error": "thread_busy"}))
                        (root / "first-release-cleanup").touch()
                        self.result(first, "cancelled")
                        self.assertEqual(projection(self.result(second)["output"]), expected["output"])
                        self.assertEqual(json.loads((root / "second-seen").read_text()), expected["before"])
                        after = checkpoint_rows(root)
                        self.assertTrue(set(before["checkpoints"]) <= set(after["checkpoints"]))
                        self.assertTrue(cancelled_ids.isdisjoint(after["checkpoints"]))
                        saved = asyncio.run(history(root))
                        branch = self.branch(saved)
                        self.assertIn(pre_run, branch)
                        self.assertFalse({identity for _, identity in cancelled_ids}.intersection(branch))
                        self.assertEqual(projection(saved[0].checkpoint["channel_values"]), expected["output"])
                        self.native_files_only(root)
                    finally:
                        (root / "first-release").touch()
                        (root / "first-release-cleanup").touch()
                with S.child(root) as restarted:
                    status, frames = request(restarted, "third")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["steps"],
                                     expected["output"]["steps"] + ["prepared-third", "finished-third"])

        def test_rollback_first_run_restores_empty_native_state(self):
            """Restore an empty thread before its replacement starts a native chain."""
            with self.running() as (root, runtime, pool, first):
                cancelled_ids = set(checkpoint_rows(root)["checkpoints"])
                second = pool.submit(request, runtime, "second", strategy="rollback")
                # On BASE rollback is 400, so classify the feature refusal as RED.
                status, frames = second.result(timeout=10)
                self.assertEqual(status, 200)
                output = projection(self.terminal(frames)["output"])
                expected = asyncio.run(native_fork_oracle(root / "native.sqlite3", seed=False))
                self.assertEqual(output, expected["output"])
                self.assertEqual(json.loads((root / "second-seen").read_text()), expected["before"])
                self.result(first, "cancelled")
                self.assertTrue(cancelled_ids.isdisjoint(checkpoint_rows(root)["checkpoints"]))
                saved = asyncio.run(history(root))
                branch = self.branch(saved)
                self.assertFalse({identity for _, identity in cancelled_ids}.intersection(branch))
                self.assertEqual(projection(saved[0].checkpoint["channel_values"]), expected["output"])
                self.assertEqual(self.terminal(request(runtime, "third")[1])["output"]["steps"],
                                 expected["output"]["steps"] + ["prepared-third", "finished-third"])

    class EnqueueRollbackControls(Helpers):
        def test_different_threads_remain_concurrent(self):
            with self.running() as (root, runtime, pool, first):
                second = pool.submit(request, runtime, "second", thread="other", hold=True)
                self.marker(root, "second-started")
                self.assertFalse(first.done())
                self.assertFalse(second.done())
                for label in ("first", "second"):
                    (root / (label + "-release")).touch()
                for label, future in (("first", first), ("second", second)):
                    self.assertEqual(self.result(future)["output"]["steps"],
                                     ["prepared-" + label, "finished-" + label])

        def test_unknown_strategy_is_still_400(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value in ("invalid", "", {}, [], False):
                    self.assertEqual(request(runtime, "unknown", strategy=value)[0], 400)
                self.assertFalse((root / "unknown-prepared").exists())

        def test_native_oracle_reopens_checkpoint_chain(self):
            with S.project() as root:
                rows = asyncio.run(native_oracle(root / "native.sqlite3", ("one", "two", "three")))
                self.assertEqual([row["total"] for row in rows], [2, 4, 6])
                self.assertEqual(rows[-1]["steps"], [part + label for label in ("one", "two", "three")
                                                    for part in ("prepared-", "finished-")])

    class LensFixRegressions(Helpers):
        def cancelled_middle_waiter(self, *, scoped):
            source = SOURCE + '''
from contextlib import asynccontextmanager
from omega_bridge.adapters import langgraph as adapter
_store = adapter._execution_store
@asynccontextmanager
async def traced_store(agent, state):
    with Path("sdk-scopes").open("a") as scopes:
        scopes.write(state["runId"] + "\\n")
    async with _store(agent, state) as store:
        yield store
adapter._execution_store = traced_store
'''
            with self.running(source=source) as (root, runtime, pool, first):
                expected = asyncio.run(native_oracle(root / "native.sqlite3", ("first", "third", "overflow")))
                second = pool.submit(request, runtime, "second", strategy="enqueue")
                self.admitted(runtime, "second", second)
                third = pool.submit(request, runtime, "third", strategy="enqueue", hold=True)
                self.admitted(runtime, "third", third)
                before = checkpoint_rows(root)
                scopes = root / "sdk-scopes"
                self.assertEqual(scopes.read_text().splitlines(), ["first"])
                endpoint = ("threads/stable/runs/second/cancel?action=rollback&wait=true" if scoped
                            else "runs/second/cancel")
                started = time.monotonic()
                cancelling = pool.submit(json_request, runtime, endpoint)
                self.assertEqual(cancelling.result(timeout=5), (202, {"status": "requested"}))
                self.assertEqual(second.result(timeout=5), (200, [{"kind": "cancelled"}]))
                self.wait(lambda: json_request(runtime, "runs/second/cancel") ==
                          (404, {"error": "run_not_active"}), timeout=1)
                self.assertLess(time.monotonic() - started, 5, "waiting_cancel_did_not_settle_promptly")
                self.assertFalse(first.done(), "cancelled_waiter_cancelled_owner")
                self.assertFalse(third.done(), "cancelled_middle_waiter_released_later_waiter")
                self.assertFalse((root / "second-prepared").exists())
                self.assertFalse((root / "third-prepared").exists())
                self.assertEqual(checkpoint_rows(root), before, "waiting_cancel_changed_checkpoints")
                self.assertEqual(scopes.read_text().splitlines(), ["first"], "cancelled_waiter_opened_sdk_scope")
                self.assertEqual(json_request(runtime, "runs/second/cancel"),
                                 (404, {"error": "run_not_active"}))
                # Admission of another waiter proves the cancelled queue slot was
                # released while its original owner is STILL running.
                fourth = pool.submit(request, runtime, "overflow", strategy="enqueue")
                self.admitted(runtime, "overflow", fourth)
                self.assertFalse((root / "overflow-prepared").exists())
                self.assertFalse(first.done())
                (root / "first-release").touch()
                self.assertEqual(projection(self.result(first)["output"]), expected[0])
                self.marker(root, "third-started")
                self.assertFalse((root / "overflow-prepared").exists())
                (root / "third-release").touch()
                self.assertEqual(projection(self.result(third)["output"]), expected[1])
                self.assertEqual(projection(self.result(fourth)["output"]), expected[2])
                self.assertEqual(scopes.read_text().splitlines(), ["first", "third", "overflow"])
                self.assertEqual(json.loads((root / "third-seen").read_text()), expected[0])
                self.assertEqual(json.loads((root / "overflow-seen").read_text()), expected[1])

        def test_cancel_waiting_middle_run_releases_slot_and_preserves_fifo(self):
            self.cancelled_middle_waiter(scoped=False)

        def test_thread_cancel_rollback_waiting_middle_run_wait_true_is_prompt_and_fifo(self):
            self.cancelled_middle_waiter(scoped=True)

        def test_ordinary_threaded_runs_without_optional_copy_versions(self):
            source = SOURCE + '''
from omega_bridge.adapters import langgraph as adapter
adapter.supports_thread_copy = lambda agent: False
'''
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for label, strategy in (("ordinary", None), ("queued", "enqueue"), ("interrupt", "interrupt")):
                    status, frames = request(runtime, label, strategy=strategy)
                    self.assertEqual(status, 200, "optional_rollback_gate_blocked_ordinary_execution")
                    self.terminal(frames)
                with ThreadPoolExecutor(max_workers=1) as pool:
                    owner = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.marker(root, "first-started")
                        status, frames = request(runtime, "second", strategy="rollback")
                        self.assertEqual(status, 200, "rollback_inherits_optional_copy_versions")
                        self.assertNotIn("prepared-first", self.terminal(frames)["output"]["steps"])
                        self.result(owner, "cancelled")
                    finally:
                        (root / "first-release").touch()

        def test_ordinary_runs_create_only_native_checkpoint_files(self):
            with self.running(seed=True) as (root, runtime, pool, first):
                self.native_files_only(root)
                (root / "first-release").touch()
                self.result(first)
                self.native_files_only(root)
                self.terminal(request(runtime, "second")[1])
                self.native_files_only(root)

        def test_copy_thread_after_killed_ordinary_child_has_no_stray_directories(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.terminal(request(runtime, "seed")[1])
                    first = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.marker(root, "first-started")
                        self.native_files_only(root)
                        runtime.process.kill()
                        runtime.process.wait(timeout=5)
                        with contextlib.suppress(Exception):
                            first.result(timeout=5)
                    finally:
                        (root / "first-release").touch()
                self.native_files_only(root)
                with S.child(root) as restarted:
                    # Copy returns JSON, unlike the pinned helper's POST-200/SSE contract.
                    connection = http.client.HTTPConnection("127.0.0.1", restarted.port, timeout=20)
                    try:
                        connection.request("POST", "/omega-bridge/v1/threads/stable/copy",
                                           json.dumps({"entryId": "chosen", "targetThreadId": "copy"}).encode(),
                                           {"Authorization": "Bearer " + restarted.token,
                                            "Content-Type": "application/json"})
                        response = connection.getresponse()
                        self.assertTrue(response.getheader("Content-Type", "").startswith("application/json"))
                        payload = response.read(1048577)
                        self.assertLessEqual(len(payload), 1048576)
                        status, body = response.status, json.loads(payload)
                    finally:
                        connection.close()
                    self.assertEqual((status, body), (200, {"status": "copied", "threadId": "copy"}))
                    status, frames = request(restarted, "copy-run", thread="copy")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["steps"],
                                     ["prepared-seed", "finished-seed", "prepared-first",
                                      "prepared-copy-run", "finished-copy-run"])

        def test_ordinary_execution_without_getuid_or_o_directory(self):
            # Simulate missing POSIX APIs in the real child, not in the test host.
            source = SOURCE + """
import os
for name in ("getuid", "O_DIRECTORY"):
    if hasattr(os, name):
        delattr(os, name)
"""
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for label, strategy in (("ordinary", None), ("queued", "enqueue"), ("interrupt", "interrupt")):
                    status, frames = request(runtime, label, strategy=strategy)
                    self.assertEqual(status, 200, "ordinary_execution_requires_posix_snapshot_apis")
                    self.terminal(frames)
                    self.native_files_only(root)
                with ThreadPoolExecutor(max_workers=1) as pool:
                    first = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.marker(root, "first-started")
                        status, frames = request(runtime, "second", strategy="rollback")
                        self.assertEqual(status, 200)
                        self.assertNotIn("prepared-first", self.terminal(frames)["output"]["steps"])
                        self.result(first, "cancelled")
                        self.native_files_only(root)
                    finally:
                        (root / "first-release").touch()

        def test_rollback_waits_for_initial_checkpoint_capture_before_cancellation(self):
            source = SOURCE + '''
from omega_bridge.adapters import langgraph as adapter
_capture = getattr(adapter, "_run_checkpoint", None)
async def gated_capture(saver, config, on_start, checkpoint_id=...):
    if Path("hold-capture").exists():
        Path("capture-started").touch()
        await barrier(Path("release-capture"))
    await _capture(saver, config, on_start, checkpoint_id)
if _capture is not None:
    adapter._run_checkpoint = gated_capture
'''
            with S.project(source, GRAPHS) as root, S.child(root) as runtime, ThreadPoolExecutor(max_workers=2) as pool:
                self.ready(runtime, ["chosen"])
                self.terminal(request(runtime, "seed")[1])
                (root / "hold-capture").touch()
                first = pool.submit(request, runtime, "first", hold=True)
                try:
                    self.marker(root, "capture-started")
                    second = pool.submit(request, runtime, "second", strategy="rollback")
                    self.admitted(runtime, "second", second)
                    self.assertFalse(second.done())
                    self.assertFalse((root / "first-prepared").exists())
                    (root / "release-capture").touch()
                    self.result(first, "cancelled")
                    self.assertEqual(self.result(second)["output"]["steps"],
                                     ["prepared-seed", "finished-seed", "prepared-second", "finished-second"])
                finally:
                    (root / "release-capture").touch()
                    (root / "first-release").touch()

        def test_rollback_new_interrupt_reads_fork_head_and_resumes_after_restart(self):
            source = SOURCE.replace('        return {"total": 1, "steps": ["finished-" + label]}',
                                    '        if label == "second":\n'
                                    '            from langgraph.types import interrupt\n'
                                    '            interrupt("fork-question")\n'
                                    '        return {"total": 1, "steps": ["finished-" + label]}')
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.terminal(request(runtime, "seed")[1])
                    pre_run = asyncio.run(history(root))[0].config["configurable"]["checkpoint_id"]
                    first = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.marker(root, "first-started")
                        status, frames = request(runtime, "second", strategy="rollback")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, "interrupt")["value"], "fork-question")
                        self.result(first, "cancelled")
                        self.assertIn(pre_run, self.branch(asyncio.run(history(root))))
                    finally:
                        (root / "first-release").touch()
                with S.child(root) as restarted:
                    status, frames = request(restarted, "resume", resume=True)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["steps"],
                                     ["prepared-seed", "finished-seed", "prepared-second", "finished-second"])

        def static_cleanup_fork(self, later_interrupt):
            compile_call = ('builder.compile(interrupt_before=["finish"], interrupt_after=["finish"])'
                            if later_interrupt else 'builder.compile(interrupt_before=["finish"])')
            source = SOURCE.replace("builder.compile()", compile_call) + CLEANUP_GATE
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.terminal(request(runtime, "seed")[1], "interrupt")
                    pre_run = asyncio.run(history(root))[0].config["configurable"]["checkpoint_id"]
                    before = persisted_contents(root)
                    original_rows = set(checkpoint_rows(root)["checkpoints"])
                    marker = database(root).parent / "static-interrupt.json"
                    self.assertEqual(json.loads(marker.read_text())[:2], ["stable", pre_run])
                    (root / "gate-store-cleanup").touch()
                    owner = pool.submit(request, runtime, "owner", resume=True)
                    try:
                        self.marker(root, "store-cleanup-entered")
                        # The SDK has finished; cancellation is inside owned-store cleanup,
                        # after the old static marker was deleted or replaced by a later one.
                        self.assertFalse(owner.done())
                        if later_interrupt:
                            self.assertNotEqual(json.loads(marker.read_text())[1], pre_run)
                        else:
                            self.assertFalse(marker.exists())
                        abandoned = set(checkpoint_rows(root)["checkpoints"]) - original_rows
                        self.assertTrue(abandoned)
                        status, frames = request(runtime, "replacement", strategy="rollback", resume=True)
                        self.assertEqual(status, 200)
                        self.result(owner, "cancelled")
                        self.marker(root, "store-cleanup-exited")
                        self.terminal(frames, "interrupt" if later_interrupt else "final")
                        saved = asyncio.run(history(root))
                        self.assertIn(pre_run, self.branch(saved))
                        self.assertFalse({identity for namespace, identity in abandoned if namespace == ""}
                                         .intersection(self.branch(saved)))
                        self.assertEqual(projection(saved[0].checkpoint["channel_values"]),
                                         {"total": 2, "steps": ["prepared-seed", "finished-seed"]})
                        self.assertTrue(before["checkpoints"] <= persisted_contents(root)["checkpoints"])
                    finally:
                        (root / "release-store-cleanup").touch()
                with S.child(root) as restarted:
                    status, frames = request(restarted, "restart-resume", resume=True)
                    self.assertEqual(status, 200)
                    if later_interrupt:
                        self.assertEqual(projection(self.terminal(frames)["output"]),
                                         {"total": 2, "steps": ["prepared-seed", "finished-seed"]})
                    else:
                        self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                    self.assertFalse(marker.exists())

        def test_rollback_static_checkpoint_after_marker_deleted_during_store_cleanup(self):
            self.static_cleanup_fork(later_interrupt=False)

        def test_rollback_static_checkpoint_after_later_marker_during_store_cleanup(self):
            self.static_cleanup_fork(later_interrupt=True)

        def test_rollback_persisted_nested_interrupt_preserves_namespaces_and_restart_resume(self):
            source = SOURCE[:SOURCE.index("builder = StateGraph(State)")] + '''
from langgraph.types import interrupt

class NestedState(TypedDict):
    label: str
    hold: bool
    answer: str
    finished: bool

def ask(state):
    if state["label"] == "first":
        return {}
    return {"answer": interrupt("nested-question")}

async def child_finish(state):
    if state["hold"]:
        Path("first-started").touch()
        await barrier(Path("first-release"))
    return {"finished": True}

child = StateGraph(NestedState)
child.add_node("ask", ask)
child.add_node("finish", child_finish)
child.add_edge(START, "ask")
child.add_edge("ask", "finish")
child.add_edge("finish", END)
builder = StateGraph(NestedState)
builder.add_node("child", child.compile())
builder.add_edge(START, "child")
builder.add_edge("child", END)
agent = builder.compile()
''' + ORIGIN_PROBE
            with S.project(source, GRAPHS) as root:
                native = {name: asyncio.run(native_nested_fork_oracle(root / (name + ".sqlite3"), full_config=full))
                          for name, full in (("native-id-only", False), ("native-full-config", True))}
                for name, row in native.items():
                    self.assertEqual(row.get("output"),
                                     {"label": "seed", "hold": False, "answer": "fork", "finished": True},
                                     name + ": " + repr(native))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.terminal(request(runtime, "seed")[1], "interrupt")["value"],
                                     "nested-question")
                # Start the fork from a genuinely persisted child checkpoint after restart.
                before = persisted_contents(root)
                self.assertTrue(before["interrupts"])
                rows = checkpoint_rows(root)
                self.assertTrue(any(namespace for namespace, _ in rows["checkpoints"]))
                self.assertTrue(any(namespace for namespace, _ in rows["writes"]))
                pre_run = asyncio.run(history(root))[0].config["configurable"]["checkpoint_id"]
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    owner = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.marker(root, "first-started")
                        abandoned = set(checkpoint_rows(root)["checkpoints"]) - set(rows["checkpoints"])
                        self.assertTrue(abandoned)
                        status, frames = request(runtime, "replacement", strategy="rollback", resume="fork")
                        self.assertEqual(status, 200)
                        origin = root / "fork-origin.txt"
                        self.assertEqual(frames[-1]["kind"], "final",
                                         repr(native) + (chr(10) + origin.read_text() if origin.is_file() else ""))
                        self.assertEqual(self.terminal(frames)["output"],
                                         {"label": "seed", "hold": False, "answer": "fork", "finished": True})
                        self.result(owner, "cancelled")
                        after = persisted_contents(root)
                        for table in before:
                            self.assertTrue(before[table] <= after[table], table + "_payload_changed")
                        branch = self.branch(asyncio.run(history(root)))
                        self.assertIn(pre_run, branch)
                        self.assertFalse({identity for namespace, identity in abandoned if namespace == ""}
                                         .intersection(branch))
                    finally:
                        (root / "first-release").touch()
                with S.child(root) as restarted:
                    self.assertEqual(self.terminal(request(restarted, "again")[1], "interrupt")["value"],
                                     "nested-question")
                    self.assertEqual(self.terminal(request(restarted, "answer", resume="restart")[1])["output"],
                                     {"label": "again", "hold": False, "answer": "restart", "finished": True})

        def test_rollback_restores_persisted_pending_interrupts_and_lists_them_after_restart(self):
            """Restore pre-run payloads, including after restart. FLIPPED (compose-3 slice 3): a runtime-created child beside a
            root pause is proven and listed now, so there is no refusal identity to restore."""
            source = SOURCE[:SOURCE.index("builder = StateGraph(State)")] + '''
from langgraph.types import interrupt

def left(state):
    interrupt("left-" + state["label"])
    return {"steps": ["unexpected-left"]}

def right_pause(state):
    interrupt("right-" + state["label"])
    return {"steps": ["unexpected-right"]}

# A runtime-created child (a graph invoked through a dict, so the SDK cannot discover it as a subgraph)
# beside a root pause: the bridge proves each origin, so both pauses are listed.
hidden = StateGraph(State)
hidden.add_node("right_pause", right_pause)
hidden.add_edge(START, "right_pause")
hidden.add_edge("right_pause", END)
hidden_graphs = {"graph": hidden.compile()}

async def right(state):
    return await hidden_graphs["graph"].ainvoke(state)

builder = StateGraph(State)
builder.add_node("left", left)
builder.add_node("right", right)
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
''' + CLEANUP_GATE
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(len(self.terminal(request(runtime, "seed")[1], "interrupt")["value"]), 2)
                before = persisted_contents(root)
                self.assertGreaterEqual(len(before["interrupts"]), 2)
                pre_run = asyncio.run(history(root))[0].config["configurable"]["checkpoint_id"]
                refusal = database(root).parent / "interrupt-refused.json"
                self.assertFalse(refusal.exists())
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    (root / "gate-store-cleanup").touch()
                    owner = pool.submit(request, runtime, "first")
                    try:
                        self.marker(root, "store-cleanup-entered")
                        later = asyncio.run(history(root))[0].config["configurable"]["checkpoint_id"]
                        self.assertNotEqual(later, pre_run)
                        self.assertFalse(refusal.exists())
                        settled = persisted_contents(root)
                        status, frames = request(runtime, "replacement", strategy="rollback", resume=True)
                        self.assertEqual(status, 200)
                        self.terminal(frames, "error")  # a bare resume cannot answer two pending pauses
                        self.result(owner, "cancelled")
                        self.assertFalse(refusal.exists())
                        self.assertEqual(before, persisted_contents(root))
                        for table in before:
                            self.assertTrue(before[table] <= settled[table])
                        self.assertIn(pre_run, self.branch(asyncio.run(history(root))))
                    finally:
                        (root / "release-store-cleanup").touch()
                with S.child(root) as restarted:
                    self.terminal(request(restarted, "resume", resume=True)[1], "error")
                    self.assertFalse(refusal.exists())
                    self.assertEqual(before, persisted_contents(root))

        def test_waiter_outlasts_a_long_running_owner(self):
            with self.running() as (root, runtime, pool, first):
                started = time.monotonic()
                second = pool.submit(request, runtime, "second", strategy="enqueue")
                self.admitted(runtime, "second", second)
                third = pool.submit(request, runtime, "third", strategy="enqueue")
                self.admitted(runtime, "third", third)
                time.sleep(35)  # past the old 30-second admission deadline
                self.assertGreaterEqual(time.monotonic() - started, 34)
                self.assertFalse(second.done())
                self.assertFalse(third.done())
                self.assertFalse(first.done())
                self.assertFalse((root / "second-prepared").exists())
                (root / "first-release").touch()
                self.result(first)
                self.assertEqual(self.result(second)["output"]["steps"],
                                 ["prepared-first", "finished-first", "prepared-second", "finished-second"])
                self.assertEqual(self.result(third)["output"]["steps"][-2:], ["prepared-third", "finished-third"])

        def test_disconnected_waiter_leaves_the_queue_and_later_waiters_keep_order(self):
            with self.running() as (root, runtime, pool, first):
                connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
                body = {"runId": "second", "entryId": "chosen", "threadId": "stable",
                        "input": {"total": 0, "steps": [], "label": "second", "hold": False, "cleanup": False},
                        "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": True,
                        "multitaskStrategy": "enqueue"}
                connection.request("POST", "/omega-bridge/v1/runs", json.dumps(body).encode(), {
                    "Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
                self.wait(lambda: request(runtime, "second") == (409, {"error": "run_active"}))
                third = pool.submit(request, runtime, "third", strategy="enqueue")
                self.admitted(runtime, "third", third)
                connection.close()
                # The reservation goes away without the owner finishing: a duplicate id is no longer "run_active".
                self.wait(lambda: request(runtime, "second") != (409, {"error": "run_active"}), timeout=10)
                self.assertFalse(first.done())
                self.assertFalse(third.done())
                self.assertFalse((root / "second-prepared").exists())
                (root / "first-release").touch()
                self.result(first)
                self.assertEqual(self.result(third)["output"]["steps"],
                                 ["prepared-first", "finished-first", "prepared-third", "finished-third"])
                self.assertFalse((root / "second-prepared").exists())
                self.terminal(request(runtime, "after")[1])  # no orphan active entry left on the thread

    return EnqueueRollbackRegressions, EnqueueRollbackControls, LensFixRegressions


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls", "lensfix"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_enqueue_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls, lensfix = cases()
    classes = {"red": (red,), "controls": (controls,), "lensfix": (lensfix,),
               "all": (controls, red, lensfix)}[args.suite]
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            S.HARNESS.TERMINALS.add("cancelled")
            with S.project() as root:
                if asyncio.run(native_oracle(root / "preflight.sqlite3", ("one", "two")))[-1]["total"] != 4:
                    raise RuntimeError("native_oracle_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            # Preserve the bound HTTP/SSE parser, changing only its client timeout.
            # A 20-second socket timeout cannot observe the real 30-second queue expiry.
            connection = S.HARNESS.http.client.HTTPConnection
            def long_connection(*args, **kwargs):
                return connection(*args, **{**kwargs, "timeout": 75})
            with mock.patch.object(S.HARNESS.http.client, "HTTPConnection", long_connection):
                for cls, name in selected:
                    cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-enqueue-rollback-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; real SDK; no model, external network, Studio or deployment claim",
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
        print("SETUP_ERROR enqueue_rollback_fixture", flush=True)
        raise SystemExit(2)
