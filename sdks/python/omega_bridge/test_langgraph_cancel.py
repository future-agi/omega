"""Cloud-only cancellation coverage; pinned native SDK, SQLite and child HTTP.

Controls exercise the existing /runs/{run}/cancel bridge operation, including
settlement, pending parallel-node writes and explicit checkpoint continuation.
The RED candidates expose the missing Platform-shaped thread/run transport.
Run them by name against the unchanged bootstrap before applying source changes.
Rollback's target is the independently measured pre-run native checkpoint; this
is not a claim that native astream itself implements Platform rollback. The
fallback restores the prior SDK checkpoint database, not external side effects.
No model/external-network calls, no Studio or deployment claim. Not run locally.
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

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
INPUT = {"total": 0, "events": ["input"], "completed": False,
         "slow_value": "absent", "hold": False}
MODES = ["messages", "updates", "values", "custom"]
EXPECTED_RED = [
    "CancelRegressions.test_multitask_rollback_of_historical_state_edit_restores_base_writes_after_restart",
    "CancelRegressions.test_platform_cancel_defaults_to_interrupt",
    "CancelRegressions.test_platform_cancel_refuses_wrong_thread_and_bad_actions_without_cancelling",
    "CancelRegressions.test_platform_interrupt_cancels_running_graph_and_preserves_native_checkpoint",
    "CancelRegressions.test_platform_rollback_capture_is_bounded_by_head_not_history",
    "CancelRegressions.test_platform_rollback_crash_recovers_pre_run_database_and_markers_after_restart",
    "CancelRegressions.test_platform_rollback_history_replay_and_head_pending_writes_match_pre_run",
    "CancelRegressions.test_platform_rollback_of_historical_replay_restores_selected_pending_writes",
    "CancelRegressions.test_platform_rollback_of_historical_state_edit_restores_base_writes_after_restart",
    "CancelRegressions.test_platform_rollback_restores_pre_run_native_checkpoint",
    "CancelRegressions.test_platform_rollback_without_prior_checkpoint_restores_empty_thread",
]
EXPECTED_CONTROLS = [
    "CancelControls.test_REGRESSION_cancelled_run_is_not_a_dynamic_interrupt",
    "CancelControls.test_http_cancel_checkpoint_survives_restart_and_replay",
    "CancelControls.test_http_cancel_refuses_unknown_run_without_creating_checkpoint",
    "CancelControls.test_http_cancel_waits_for_cleanup_and_replay_continues_checkpoint",
    "CancelControls.test_native_multiplexed_cancellation_retains_only_completed_node_writes",
]
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import asyncio
import operator
from langgraph.config import get_stream_writer
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    events: Annotated[list[str], operator.add]
    completed: bool
    slow_value: str
    hold: bool

def mark(name):
    with Path(__file__).with_name(name + "-count").open("a") as counter:
        counter.write("x")

async def barrier(name):
    path = Path(__file__).with_name(name)
    for _ in range(1500):
        if path.exists():
            return
        await asyncio.sleep(0.01)
    raise RuntimeError("barrier timed out")

async def before(state):
    mark("before")
    return {"total": 2, "events": ["before"]}

async def fast(state):
    mark("fast")
    return {"total": 1, "events": ["fast"], "completed": True}

async def slow(state):
    mark("slow")
    try:
        if state["hold"]:
            get_stream_writer()({"phase": "partial", "candidate": "not-committed"})
            Path(__file__).with_name("slow-started").touch()
            await barrier("release-node")
        return {"total": 10, "events": ["slow"], "slow_value": "committed"}
    finally:
        if state["hold"]:
            Path(__file__).with_name("cleanup-started").touch()
            await barrier("release-cleanup")
            Path(__file__).with_name("slow-closed").touch()

builder = StateGraph(State)
builder.add_node("before", before)
builder.add_node("fast", fast)
builder.add_node("slow", slow)
builder.add_edge(START, "before")
builder.add_edge("before", "fast")
builder.add_edge("before", "slow")
builder.add_edge("fast", END)
builder.add_edge("slow", END)
agent = builder.compile()
'''


class OracleState(TypedDict):
    total: Annotated[int, operator.add]
    events: Annotated[list[str], operator.add]
    completed: bool
    slow_value: str
    hold: bool


def config(checkpoint=None):
    settings = {"thread_id": "stable"}
    if checkpoint is not None:
        settings.update(checkpoint_id=checkpoint, checkpoint_ns="")
    return {"configurable": settings}


def native_graph(saver, signals=None, calls=None):
    """Independent SDK graph: no project, adapter, registry or copy imports."""
    from langgraph.config import get_stream_writer
    from langgraph.graph import StateGraph, START, END

    def record(name):
        if calls is not None:
            calls[name] += 1

    async def prepare(state):
        record("before")
        return {"total": 2, "events": ["before"]}

    async def completed(state):
        record("fast")
        return {"total": 1, "events": ["fast"], "completed": True}

    async def blocked(state):
        record("slow")
        try:
            if state["hold"]:
                get_stream_writer()({"phase": "partial", "candidate": "not-committed"})
                signals["started"].set()
                await signals["release_node"].wait()
            return {"total": 10, "events": ["slow"], "slow_value": "committed"}
        finally:
            if state["hold"]:
                signals["cleanup"].set()
                await signals["release_cleanup"].wait()
                signals["closed"].set()

    builder = StateGraph(OracleState)
    builder.add_node("before", prepare)
    builder.add_node("fast", completed)
    builder.add_node("slow", blocked)
    builder.add_edge(START, "before")
    builder.add_edge("before", "fast")
    builder.add_edge("before", "slow")
    builder.add_edge("fast", END)
    builder.add_edge("slow", END)
    return builder.compile(checkpointer=saver)


async def persisted(database, child=False):
    """Reopen the SDK saver; exclude nondeterministic IDs only from comparison.

    Compare actual pending application-write values, not merely their presence.
    Keep every pending write's scope, owner, type and full value representation
    so cancellation comparisons can allow only the SDK's exact task-local
    cancellation record, never an arbitrary error or another task's writes.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    pg = child and P.is_pg()
    if pg:
        # Postgres mode: the child's deployment schema; a thread with no checkpoints is the same "missing" state.
        if not P.thread_checkpoint_rows(database, "stable"):
            raise AssertionError("checkpoint_missing")
        opened = P.saver(database)
    else:
        if not database.is_file():
            raise AssertionError("checkpoint_missing")
        opened = AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        graph = native_graph(saver)
        snapshot = await graph.aget_state(config(), subgraphs=True)
        saved = await saver.aget_tuple(config())
        if saved is None:
            raise AssertionError("checkpoint_missing")
        writes = saved.pending_writes or ()
        application = [{"channel": channel, "value": value}
                       for _, channel, value in writes if channel in INPUT]
        application.sort(key=lambda row: (row["channel"], json.dumps(row["value"], sort_keys=True)))
        null_task = "00000000-0000-0000-0000-000000000000"
        return {"id": saved.config["configurable"]["checkpoint_id"], "shape": {
            "values": snapshot.values, "next": list(snapshot.next),
            "tasks": sorted([{"name": task.name, "failed": task.error is not None,
                              "interrupts": [pause.value for pause in task.interrupts]}
                             for task in snapshot.tasks], key=lambda row: row["name"]),
            "write_channels": sorted(channel for _, channel, _ in writes),
            "application_writes": application},
            "detail": sorted(("global" if str(task_id) == null_task else "task",
                              str(task_id), channel, type(value).__name__, repr(value))
                             for task_id, channel, value in writes),
            "taskDetails": {str(task.id): {"name": task.name,
                                         "error": (type(task.error).__name__, repr(task.error))}
                            for task in snapshot.tasks}}


async def native_cancellation(database):
    """Cancel the SAME multiplexed/subgraph astream, never values-only ainvoke."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    signals = {name: asyncio.Event() for name in
               ("started", "cleanup", "closed", "release_node", "release_cleanup")}
    calls = dict.fromkeys(("before", "fast", "slow"), 0)

    async def turn(value, checkpoint=None):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            events = native_graph(saver, signals, calls).astream(
                value, config(checkpoint), stream_mode=MODES, version="v1",
                durability="sync", subgraphs=True)
            output = None
            try:
                async for namespace, mode, payload in events:
                    if mode == "values" and not namespace:
                        output = payload
            finally:
                await events.aclose()
            return output

    baseline_output = await turn(INPUT)
    baseline = await persisted(database)
    task = asyncio.create_task(turn({**INPUT, "hold": True}))
    try:
        await asyncio.wait_for(signals["started"].wait(), 5)

        async def fast_persisted():
            while not any(row == {"channel": "completed", "value": True}
                          for row in (await persisted(database))["shape"]["application_writes"]):
                await asyncio.sleep(0.01)

        await asyncio.wait_for(fast_persisted(), 5)
        task.cancel()
        await asyncio.wait_for(signals["cleanup"].wait(), 5)
        during = await persisted(database)
        signals["release_cleanup"].set()
        with contextlib.suppress(asyncio.CancelledError):
            await asyncio.wait_for(task, 5)
        if not task.cancelled() or not signals["closed"].is_set():
            raise RuntimeError("native_cancellation_not_settled")
    finally:
        signals["release_node"].set()
        signals["release_cleanup"].set()
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait_for(task, 5)
    settled = await persisted(database)
    cancelled_calls = dict(calls)
    output = await turn(None, settled["id"])
    continued, continued_calls = await persisted(database), dict(calls)
    # Native fork from the original checkpoint gives the next ordinary run's
    # reducer semantics without emulating the bridge's rollback implementation.
    rollback_output = await turn(INPUT, baseline["id"])
    return {"baseline_output": baseline_output, "baseline": baseline,
            "during": during, "settled": settled, "cancelled_calls": cancelled_calls,
            "output": output, "continued": continued, "calls": continued_calls,
            "rollback_output": rollback_output, "after_rollback": await persisted(database)}


def json_request(runtime, endpoint, body=None):
    """Existing authenticated loopback JSON transport, not POST/SSE parsing."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint,
                           json.dumps({} if body is None else body).encode(), {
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


def request(runtime, run, *, hold=False, resume=None):
    return runtime.request("POST", "runs", {
        "runId": run, "entryId": "chosen", "threadId": "stable",
        "input": {**INPUT, "hold": hold}, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True})


def database(root):
    return root.joinpath(".data", *S.REGISTRY.state_parts(
        {"entryId": "chosen", "threadId": "stable"}), "checkpoints.sqlite3")


def counts(root):
    return {name: len((root / (name + "-count")).read_text())
            for name in ("before", "fast", "slow")}


def has_database(root):
    """SQLite: the thread's checkpoint file exists. Postgres: the thread has checkpoint rows in the deployment schema."""
    if P.is_pg():
        return bool(P.thread_checkpoint_rows(database(root), "stable"))
    return database(root).exists()


def database_size(root):
    """SQLite: the file size. Postgres: the stored bytes of the thread's rows (checkpoint JSON, blobs, writes)."""
    if P.is_pg():
        with P.sync_conn(database(root)) as connection:
            return connection.execute(
                "SELECT (SELECT coalesce(sum(octet_length(checkpoint::text) + octet_length(metadata::text)), 0) FROM checkpoints WHERE thread_id = 'stable')"
                " + (SELECT coalesce(sum(octet_length(blob)), 0) FROM checkpoint_blobs WHERE thread_id = 'stable')"
                " + (SELECT coalesce(sum(octet_length(blob)), 0) FROM checkpoint_writes WHERE thread_id = 'stable') AS n").fetchone()["n"]
    return database(root).stat().st_size


def checkpoint_rows(root):
    """Exact SDK payloads, task owners and writes, not only the restored tip."""
    if P.is_pg():
        with P.sync_conn(database(root)) as connection:
            return {table: [tuple(row.values()) for row in connection.execute(
                        "SELECT * FROM " + relation + " WHERE thread_id = 'stable' ORDER BY " + order).fetchall()]
                    for table, relation, order in (
                        ("checkpoints", "checkpoints", "checkpoint_ns, checkpoint_id"),
                        ("writes", "checkpoint_writes", "checkpoint_ns, checkpoint_id, task_id, idx"))}
    with contextlib.closing(sqlite3.connect(str(database(root)))) as connection:
        return {table: connection.execute("SELECT * FROM " + table + " ORDER BY rowid").fetchall()
                for table in ("checkpoints", "writes")}


def history(runtime):
    return json_request(runtime, "threads/stable/history", {"entryId": "chosen", "limit": 100})


def replay(runtime, run, checkpoint):
    return runtime.request("POST", "threads/stable/replay", {
        "entryId": "chosen", "runId": run, "checkpointId": checkpoint,
        "traceparent": "", "contentLane": True})


def cases():
    class Checks(S.Assertions):
        def wait(self, condition, timeout=8):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                if condition():
                    return
                time.sleep(0.01)
            self.fail("barrier_not_reached")

        def saved(self, root):
            return asyncio.run(persisted(database(root), child=True))

        def compare_cancelled(self, actual, expected):
            # Multiplexed astream MAY persist this exact error for the cancelled
            # pending task, depending on SDK scheduling. Native varies too. Its
            # failed flag may differ only when backed by that same error record.
            cancellation_errors = {("str", repr("CancelledError()")),
                                   ("CancelledError", "CancelledError()")}

            def comparable(saved):
                cancelled, other_writes = set(), []
                for scope, task_id, channel, kind, value in saved["detail"]:
                    owner = None
                    if scope == "task":
                        self.assertIn(task_id, saved["taskDetails"])
                        owner = saved["taskDetails"][task_id]["name"]
                    else:
                        self.assertEqual(scope, "global")
                    if channel == "__error__":
                        self.assertEqual(scope, "task")
                        self.assertIn((kind, value), cancellation_errors)
                        self.assertIn(owner, saved["shape"]["next"])
                        self.assertIn(saved["taskDetails"][task_id]["error"], cancellation_errors)
                        self.assertNotIn(owner, cancelled)
                        cancelled.add(owner)
                    else:
                        # This fixture never submits a resume answer. In
                        # particular, __resume__ is NOT optional bookkeeping here.
                        other_writes.append((scope, owner, channel, kind, value))
                tasks = []
                for task in saved["shape"]["tasks"]:
                    if task["name"] in cancelled:
                        self.assertTrue(task["failed"])
                        task = {**task, "failed": False}
                    tasks.append(task)
                errors = sorted((task["name"], ("NoneType", "None")
                                 if task["name"] in cancelled else task["error"])
                                for task in saved["taskDetails"].values())
                shape = {**saved["shape"], "tasks": tasks,
                         "write_channels": [channel for channel in saved["shape"]["write_channels"]
                                            if channel != "__error__"]}
                return shape, sorted(other_writes), errors

            self.assertEqual(comparable(actual), comparable(expected))

        def frames(self, response, kind):
            status, frames = response
            self.assertEqual(status, 200)
            terminal = self.terminal(frames, kind)
            for frame in frames:
                # cancelled is a bootstrap terminal, not an adapter frame kind.
                if frame["kind"] != "cancelled":
                    S.REGISTRY.validate_frame(frame)
            return terminal, frames

        def oracle(self, root):
            native = asyncio.run(native_cancellation(root / "oracle.sqlite3"))
            self.assertEqual(native["baseline_output"], {
                **INPUT, "total": 13, "events": ["input", "before", "fast", "slow"],
                "completed": True, "slow_value": "committed"})
            self.assertEqual(native["settled"]["shape"]["values"], {
                **INPUT, "hold": True, "total": 16,
                "events": ["input", "before", "fast", "slow", "input", "before", "fast"],
                "completed": True})
            self.assertEqual(native["settled"]["shape"]["application_writes"], [
                {"channel": "completed", "value": True},
                {"channel": "events", "value": ["fast"]},
                {"channel": "total", "value": 1}])
            self.assertEqual(native["cancelled_calls"], {"before": 2, "fast": 2, "slow": 2})
            # An explicit checkpoint ID replays/forks the pre-superstep state,
            # rather than simply resuming its pending writes. Native fast runs
            # again (three calls here), but its reducer output is committed only
            # once. Compare ALL adapter call counts to the measured native calls
            # in continue_run, not to a guessed fast-task execution count.
            self.assertEqual(native["calls"]["before"], native["cancelled_calls"]["before"])
            self.assertEqual(native["calls"]["slow"], native["cancelled_calls"]["slow"] + 1)
            settled_values = native["settled"]["shape"]["values"]
            self.assertEqual(native["output"], {
                **settled_values, "total": settled_values["total"] + 10,
                "events": settled_values["events"] + ["slow"], "slow_value": "committed"})
            self.assertEqual(native["continued"]["shape"]["next"], [])
            return native

        def continue_run(self, runtime, root, native):
            (root / "release-node").touch()
            saved = self.saved(root)
            terminal, frames = self.frames(runtime.request("POST", "threads/stable/replay", {
                "entryId": "chosen", "runId": "continuation", "checkpointId": saved["id"],
                "traceparent": "", "contentLane": True}), "final")
            self.assertEqual(terminal, {"kind": "final", "output": native["output"]})
            self.assertEqual(self.saved(root)["shape"], native["continued"]["shape"])
            self.assertEqual(counts(root), native["calls"])
            self.assertFalse(any(frame.get("node") == "before" for frame in frames))

        def continue_after_rollback(self, runtime, root, native):
            terminal, _ = self.frames(request(runtime, "after-rollback"), "final")
            self.assertEqual(terminal, {"kind": "final", "output": native["rollback_output"]})
            self.assertEqual(self.saved(root)["shape"], native["after_rollback"]["shape"])
            self.assertEqual(counts(root), {name: count + 1 for name, count in
                                          native["cancelled_calls"].items()})

        def cancellation(self, *, restart=False, refused_resume=False, action=None, refusals=False):
            with S.project(SOURCE, GRAPHS) as root:
                native = self.oracle(root)
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    terminal, _ = self.frames(request(runtime, "baseline"), "final")
                    self.assertEqual(terminal["output"], native["baseline_output"])
                    baseline = self.saved(root)
                    self.assertEqual(baseline["shape"], native["baseline"]["shape"])
                    running = pool.submit(request, runtime, "running", hold=True)
                    try:
                        self.wait(lambda: (root / "slow-started").exists())
                        self.wait(lambda: {"channel": "completed", "value": True} in
                                  self.saved(root)["shape"]["application_writes"])
                        running_checkpoint = self.saved(root)
                        scoped = "threads/stable/runs/running/cancel"
                        if refusals:
                            before = self.saved(root)
                            for query in ("?action=delete&wait=false", "?action=rollback&action=interrupt"):
                                self.assertEqual(json_request(runtime, scoped + query)[0], 400)
                            self.assertEqual(json_request(runtime,
                                "threads/not-stable/runs/running/cancel?action=interrupt&wait=false"),
                                (404, {"error": "run_not_active"}))
                            self.assertFalse(running.done())
                            self.assertFalse((root / "cleanup-started").exists())
                            self.assertEqual(self.saved(root), before)
                        endpoint = ("runs/running/cancel" if action is None else
                                    scoped + ("?action=" + action + "&wait=false" if action else "?wait=false"))
                        # Target the existing bridge cancellation acknowledgement, not
                        # a new adapter event or a fabricated native rollback primitive.
                        self.assertEqual(json_request(runtime, endpoint), (202, {"status": "requested"}))
                        self.wait(lambda: (root / "cleanup-started").exists())
                        self.assertFalse(running.done())
                        self.compare_cancelled(self.saved(root), native["during"])
                        self.assertEqual(runtime.request("DELETE", "threads/stable"),
                                         (409, {"error": "thread_busy"}))
                        self.assertEqual(request(runtime, "overlap"), (409, {"error": "thread_busy"}))
                        if action is None:
                            self.assertEqual(json_request(runtime, "runs/running/cancel"),
                                             (202, {"status": "requested"}))
                            self.assertFalse((root / "slow-closed").exists())
                        (root / "release-cleanup").touch()
                        self.wait(running.done, 12)
                        terminal, frames = self.frames(running.result(), "cancelled")
                        self.assertEqual(terminal, {"kind": "cancelled"})
                        self.assertTrue((root / "slow-closed").exists())
                        self.assertIn({"kind": "custom", "name": "langgraph", "data": {
                            "phase": "partial", "candidate": "not-committed"}}, frames)
                        self.assertFalse(any(frame.get("node") == "slow" for frame in frames))
                        settled = self.saved(root)
                        if action == "rollback":
                            self.assertEqual(settled["shape"], native["baseline"]["shape"])
                            # Restoring the old SDK ID or creating a native fork is
                            # valid; neither may leave the cancelled tip as latest.
                            self.assertNotEqual(settled["id"], running_checkpoint["id"])
                        else:
                            self.compare_cancelled(settled, native["settled"])
                            self.assertNotEqual(settled["id"], baseline["id"])
                        self.assertEqual(counts(root), native["cancelled_calls"])
                        self.assertEqual(json_request(runtime, "runs/running/cancel"),
                                         (404, {"error": "run_not_active"}))
                        if refused_resume:
                            terminal, _ = self.frames(request(runtime, "invalid-resume", resume=True), "error")
                            self.assertEqual(terminal["code"], "unsupported_resume")
                            self.assertEqual(self.saved(root), settled)
                            self.assertEqual(counts(root), native["cancelled_calls"])
                        if not restart:
                            if action == "rollback":
                                self.continue_after_rollback(runtime, root, native)
                            else:
                                self.continue_run(runtime, root, native)
                    finally:
                        # Even a RED route assertion must settle the running HTTP
                        # request before the executor/child contexts can close.
                        (root / "release-cleanup").touch()
                        if not running.done():
                            json_request(runtime, "runs/running/cancel")
                        (root / "release-node").touch()
                    previous = runtime.process
                self.assertIsNotNone(previous.poll())
                if restart:
                    with S.child(root) as fresh:
                        self.assertNotEqual(fresh.process.pid, previous.pid)
                        self.ready(fresh, ["chosen"])
                        self.assertEqual(self.saved(root), settled)
                        if action == "rollback":
                            self.assertEqual(self.saved(root)["shape"], native["baseline"]["shape"])
                            self.continue_after_rollback(fresh, root, native)
                        else:
                            self.continue_run(fresh, root, native)

    class CancelRegressions(Checks):
        def test_platform_cancel_defaults_to_interrupt(self):
            self.cancellation(action="", restart=True)

        def test_platform_cancel_refuses_wrong_thread_and_bad_actions_without_cancelling(self):
            self.cancellation(action="interrupt", refusals=True)

        def test_platform_interrupt_cancels_running_graph_and_preserves_native_checkpoint(self):
            self.cancellation(action="interrupt", restart=True)

        def test_platform_rollback_capture_is_bounded_by_head_not_history(self):
            """Many previous runs must not turn ordinary admission into a DB copy."""
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                self.ready(runtime, ["chosen"])
                self.frames(request(runtime, "seed"), "final")

                def capture_and_rollback(label):
                    before, rows, listed = self.saved(root), checkpoint_rows(root), history(runtime)
                    self.assertEqual(listed[0], 200)
                    running = pool.submit(request, runtime, label, hold=True)
                    try:
                        self.wait(lambda: (root / "slow-started").exists())
                        self.wait(lambda: {"channel": "completed", "value": True} in
                                  self.saved(root)["shape"]["application_writes"])
                        captures = list((root / ".data").glob(".rollback-*"))
                        self.assertEqual(len(captures), 1)
                        artifacts = list(captures[0].iterdir())
                        self.assertTrue(all(path.is_file() for path in artifacts))
                        sizes = [path.stat().st_size for path in artifacts]
                        self.assertTrue(sizes)
                        self.assertLess(max(sizes), database_size(root) // 2,
                                        "start_of_run_copied_database")
                        captured = sum(sizes)
                        self.assertEqual(json_request(runtime,
                            "threads/stable/runs/" + label + "/cancel?action=rollback&wait=false"),
                            (202, {"status": "requested"}))
                        self.wait(lambda: (root / "cleanup-started").exists())
                        (root / "release-cleanup").touch()
                        self.wait(running.done, 12)
                        self.frames(running.result(), "cancelled")
                        self.assertEqual(self.saved(root), before)
                        self.assertEqual(checkpoint_rows(root), rows, "cancelled_history_remains")
                        self.assertEqual(history(runtime), listed)
                        self.assertFalse(list((root / ".data").glob(".rollback-*")))
                        return captured
                    finally:
                        (root / "release-cleanup").touch()
                        if not running.done():
                            json_request(runtime, "runs/" + label + "/cancel")
                        (root / "release-node").touch()
                        self.wait(running.done, 12)
                        for name in ("slow-started", "cleanup-started", "slow-closed",
                                     "release-cleanup", "release-node"):
                            (root / name).unlink(missing_ok=True)

                short_capture = capture_and_rollback("short-history")
                short_count = len(checkpoint_rows(root)["checkpoints"])
                for index in range(48):
                    self.frames(request(runtime, "prior-" + str(index)), "final")
                self.assertGreater(len(checkpoint_rows(root)["checkpoints"]), short_count + 100)
                long_capture = capture_and_rollback("long-history")
                # IDs have fixed size; allow a little representation overhead, not
                # a threshold proportional to DB size or number of checkpoints.
                self.assertLessEqual(long_capture, short_capture + 256)
                self.assertLess(long_capture, 8192)

        def test_platform_rollback_crash_recovers_pre_run_database_and_markers_after_restart(self):
            """Die after the database commit; restart must finish the same pre-run snapshot."""
            source = SOURCE.replace("agent = builder.compile()",
                                    'agent = builder.compile(interrupt_before=["slow"])') + '''
import os
from contextlib import asynccontextmanager
from omega_bridge.adapters import langgraph as adapter
if Path("inject-rollback-fault").exists():
    os.environ["OMEGA_BRIDGE_TEST_ROLLBACK_FAULT"] = "after-database"
_store = adapter._execution_store
@asynccontextmanager
async def gated_store(agent, state):
    async with _store(agent, state) as store:
        yield store
        if Path("gate-store-cleanup").exists():
            Path("gate-store-cleanup").unlink()
            Path("store-cleanup-entered").touch()
            try:
                await barrier("release-store-cleanup")
            finally:
                Path("store-cleanup-exited").touch()
adapter._execution_store = gated_store
'''
            with S.project(source, GRAPHS) as root:
                native = self.oracle(root)
                markers = ("interrupt-refused.json", "static-interrupt.json",
                           "replay-interrupt.json", "state-edit.json")

                def marker_state():
                    return {name: ((database(root).parent / name).read_bytes()
                                   if (database(root).parent / name).exists() else None)
                            for name in markers}

                def checkpoint_rows():
                    return globals()["checkpoint_rows"](root)

                (root / "inject-rollback-fault").touch()
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.frames(request(runtime, "baseline"), "interrupt")
                    before, before_rows, before_markers = self.saved(root), checkpoint_rows(), marker_state()
                    self.assertIsNotNone(before_markers["static-interrupt.json"])
                    (root / "gate-store-cleanup").touch()
                    running = pool.submit(request, runtime, "running", resume=True)
                    try:
                        self.wait(lambda: (root / "store-cleanup-entered").exists())
                        self.assertFalse(running.done())
                        self.assertNotEqual(self.saved(root)["id"], before["id"])
                        self.assertIsNone(marker_state()["static-interrupt.json"])
                        self.assertEqual(json_request(runtime,
                            "threads/stable/runs/running/cancel?action=rollback&wait=false"),
                            (202, {"status": "requested"}))
                        self.assertEqual(runtime.process.wait(timeout=12), 86, "restore_fault_not_reached")
                        with contextlib.suppress(Exception):
                            running.result(timeout=5)
                        self.assertTrue((root / "store-cleanup-exited").exists())
                        # Prove the injection really landed in the mixed-state window.
                        self.assertEqual(self.saved(root), before)
                        self.assertEqual(checkpoint_rows(), before_rows)
                        self.assertNotEqual(marker_state(), before_markers)
                        journals = list((root / ".data").glob(".rollback-*/restore-intent"))
                        self.assertEqual(len(journals), 1)
                    finally:
                        (root / "release-store-cleanup").touch()
                        if runtime.process.poll() is None:
                            runtime.process.kill()
                            runtime.process.wait(timeout=5)
                        with contextlib.suppress(Exception):
                            running.result(timeout=5)
                (root / "inject-rollback-fault").unlink()
                # A child killed during capture can also leave an intent-free backup.
                orphan = root / ".data" / ".rollback-orphan"
                orphan.mkdir()
                (orphan / "unused").write_text("incomplete backup")
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(self.saved(root), before)
                    self.assertEqual(checkpoint_rows(), before_rows)
                    self.assertEqual(marker_state(), before_markers)
                    self.assertFalse(list((root / ".data").glob(".rollback-*")))
                    # Restored static identity must be usable, not merely present.
                    terminal, _ = self.frames(request(restarted, "resume-restored", resume=True), "final")
                    self.assertEqual(terminal["output"], native["baseline_output"])

        def test_platform_rollback_history_replay_and_head_pending_writes_match_pre_run(self):
            source = SOURCE.replace('    mark("slow")\n    try:', '''    mark("slow")
    if state["hold"]:
        from langgraph.types import interrupt
        interrupt("rollback-question")
    try:''')
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.frames(request(runtime, "seed"), "final")
                    historical_id = self.saved(root)["id"]
                    replay_before, _ = self.frames(replay(runtime, "replay-before", historical_id), "final")
                    self.assertEqual(self.frames(request(runtime, "paused", hold=True), "interrupt")[0],
                                     {"kind": "interrupt", "value": "rollback-question"})
                    before, rows, listed = self.saved(root), checkpoint_rows(root), history(runtime)
                    self.assertEqual(listed[0], 200)
                    self.assertIn("__interrupt__", before["shape"]["write_channels"])
                    self.assertIn({"channel": "completed", "value": True},
                                  before["shape"]["application_writes"])
                    self.assertTrue(before["detail"], "pending_write_control_is_empty")
                    running = pool.submit(request, runtime, "resuming", hold=True, resume=True)
                    try:
                        self.wait(lambda: (root / "slow-started").exists())
                        self.wait(lambda: "__resume__" in self.saved(root)["shape"]["write_channels"])
                        self.assertEqual(self.saved(root)["id"], before["id"],
                                         "resume_control_must_mutate_the_existing_head")
                        self.assertNotEqual(self.saved(root)["detail"], before["detail"])
                        self.assertEqual(json_request(runtime,
                            "threads/stable/runs/resuming/cancel?action=rollback&wait=false"),
                            (202, {"status": "requested"}))
                        self.wait(lambda: (root / "cleanup-started").exists())
                        (root / "release-cleanup").touch()
                        self.wait(running.done, 12)
                        self.frames(running.result(), "cancelled")
                        self.assertEqual(self.saved(root), before, "head_pending_writes_not_restored")
                        self.assertEqual(checkpoint_rows(root), rows)
                        self.assertEqual(history(runtime), listed, "history_changed_after_rollback")
                    finally:
                        (root / "release-cleanup").touch()
                        if not running.done():
                            json_request(runtime, "runs/resuming/cancel")
                        (root / "release-node").touch()
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(self.saved(root), before)
                    self.assertEqual(checkpoint_rows(root), rows)
                    self.assertEqual(history(restarted), listed)
                    replay_after, _ = self.frames(replay(restarted, "replay-after", historical_id), "final")
                    self.assertEqual(replay_after, replay_before, "pre_run_checkpoint_replay_changed")

        def test_platform_rollback_of_historical_replay_restores_selected_pending_writes(self):
            # A replay can change old pending-write rows without advancing the
            # latest head. Saving only latest would silently corrupt history.
            source = SOURCE.replace('if state["hold"]:',
                                    'if state["hold"] or Path(__file__).with_name("gate-replay").exists():')
            with S.project(source, GRAPHS) as root, S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                self.ready(runtime, ["chosen"])
                self.frames(request(runtime, "seed"), "final")
                status, listing = history(runtime)
                self.assertEqual(status, 200)
                selected = next(row["checkpoint_id"] for row in listing["checkpoints"]
                                if set(row["next"]) == {"fast", "slow"})
                replay_before, _ = self.frames(replay(runtime, "replay-before", selected), "final")
                before, rows, listed = self.saved(root), checkpoint_rows(root), history(runtime)
                self.assertNotEqual(selected, before["id"])
                self.assertTrue(any(row[2] == selected for row in rows["writes"]))
                (root / "gate-replay").touch()
                running = pool.submit(replay, runtime, "historical-running", selected)
                try:
                    self.wait(lambda: (root / "slow-started").exists())
                    self.assertEqual(json_request(runtime,
                        "threads/stable/runs/historical-running/cancel?action=rollback&wait=false"),
                        (202, {"status": "requested"}))
                    self.wait(lambda: (root / "cleanup-started").exists())
                    (root / "release-cleanup").touch()
                    self.wait(running.done, 12)
                    self.frames(running.result(), "cancelled")
                    self.assertEqual(self.saved(root), before)
                    self.assertEqual(checkpoint_rows(root), rows, "historical_pending_writes_not_restored")
                    self.assertEqual(history(runtime), listed)
                    (root / "gate-replay").unlink()
                    replay_after, _ = self.frames(replay(runtime, "replay-after", selected), "final")
                    self.assertEqual(replay_after, replay_before)
                finally:
                    (root / "release-cleanup").touch()
                    if not running.done():
                        json_request(runtime, "runs/historical-running/cancel")
                    (root / "release-node").touch()

        def historical_state_edit_rollback(self, *, multitask):
            source = SOURCE.replace("agent = builder.compile()",
                                    'agent = builder.compile(interrupt_before=["slow"])') + '''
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
                await barrier("release-store-cleanup")
            finally:
                Path("store-cleanup-exited").touch()
adapter._execution_store = gated_store
'''
            with S.project(source, GRAPHS) as root:
                markers = ("interrupt-refused.json", "static-interrupt.json", "replay-interrupt.json",
                           "state-edit.json", "state-edit-intent.json")

                def marker_state():
                    leaf = database(root).parent
                    return {name: (leaf / name).read_bytes() if (leaf / name).is_file() else None
                            for name in markers}

                def selected_writes(rows, selected):
                    return [row for row in rows["writes"] if row[1:3] == ("", selected)]

                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.frames(request(runtime, "seed"), "interrupt")
                    status, listing = history(runtime)
                    self.assertEqual(status, 200)
                    selected = next(row["checkpoint_id"] for row in listing["checkpoints"]
                                    if row["next"] == ["before"])
                    before, rows, listed = self.saved(root), checkpoint_rows(root), history(runtime)
                    before_markers = marker_state()
                    # The static pause has not run either parallel task yet.
                    before_calls = {name: (root / (name + "-count")).read_bytes()
                                    if (root / (name + "-count")).is_file() else None
                                    for name in ("before", "fast", "slow")}
                    self.assertNotEqual(selected, before["id"])
                    self.assertTrue(selected_writes(rows, selected), "historical_base_has_no_write_control")
                    self.assertIsNotNone(before_markers["static-interrupt.json"])
                    (root / "gate-store-cleanup").touch()
                    running = pool.submit(request, runtime, "historical-edit", resume={"__omega_command__": {
                        "update": {"total": 7, "events": ["historical-edit"]},
                        "as_node": "before", "checkpoint_id": selected}})
                    try:
                        self.wait(lambda: (root / "store-cleanup-entered").exists())
                        self.assertFalse(running.done())
                        self.assertNotEqual(self.saved(root)["id"], before["id"], "edit_never_committed")
                        # The pinned SDK (langgraph 1.2.22) writes the edit as a new child checkpoint and
                        # leaves the selected base's pending writes untouched (observed on E2B, 2026-11-17).
                        # The capture still saves that base, so rollback is exact whichever way an SDK writes;
                        # the exact-rows assertions after rollback and after restart below are the contract.
                        self.assertNotEqual(marker_state(), before_markers)
                        self.assertEqual({name: (root / (name + "-count")).read_bytes()
                                          if (root / (name + "-count")).is_file() else None
                                          for name in before_calls}, before_calls, "edit_executed_nodes")
                        captures = list((root / ".data").glob(".rollback-*/snapshot.json"))
                        self.assertEqual(len(captures), 1)
                        captured = json.loads(captures[0].read_text())["checkpoint"]
                        if multitask:
                            # An invalid, write-free replacement lets us inspect the
                            # predecessor's rollback without adding a new SDK branch.
                            status, frames = runtime.request("POST", "runs", {
                                "runId": "replacement", "entryId": "chosen", "threadId": "stable",
                                "input": INPUT, "previous": None, "history": [], "traceparent": "",
                                "contentLane": True, "multitaskStrategy": "rollback",
                                "resume": {"__omega_command__": {"update": {"not_a_channel": 1}}}})
                            self.assertEqual(status, 200)
                            self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
                        else:
                            self.assertEqual(json_request(runtime,
                                "threads/stable/runs/historical-edit/cancel?action=rollback&wait=true"),
                                (202, {"status": "requested"}))
                        self.wait(running.done, 12)
                        self.frames(running.result(), "cancelled")
                        self.assertTrue((root / "store-cleanup-exited").exists())
                        self.assertEqual(self.saved(root), before)
                        self.assertEqual(checkpoint_rows(root), rows, "historical_edit_base_writes_survived")
                        self.assertEqual(captured["heads"], [["", before["id"]], ["", selected]],
                                         "edit_capture_expanded_beyond_one_selected_root")
                        self.assertEqual(len(captured["writes"]), sum(
                            row[1] == "" and row[2] in (before["id"], selected) for row in rows["writes"]))
                        self.assertEqual(marker_state(), before_markers)
                        self.assertEqual(history(runtime), listed)
                    finally:
                        (root / "release-store-cleanup").touch()
                        if not running.done():
                            json_request(runtime, "runs/historical-edit/cancel")
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(self.saved(root), before)
                    self.assertEqual(checkpoint_rows(root), rows)
                    self.assertEqual(marker_state(), before_markers)
                    self.assertEqual(history(restarted), listed)
                    terminal, _ = self.frames(request(restarted, "continue-restored", resume=True), "final")
                    self.assertEqual(terminal["output"], {**INPUT, "total": 13,
                        "events": ["input", "before", "fast", "slow"],
                        "completed": True, "slow_value": "committed"})

        def test_multitask_rollback_of_historical_state_edit_restores_base_writes_after_restart(self):
            self.historical_state_edit_rollback(multitask=True)

        def test_platform_rollback_of_historical_state_edit_restores_base_writes_after_restart(self):
            self.historical_state_edit_rollback(multitask=False)

        def test_platform_rollback_restores_pre_run_native_checkpoint(self):
            self.cancellation(action="rollback", restart=True)

        def test_platform_rollback_without_prior_checkpoint_restores_empty_thread(self):
            with S.project(SOURCE, GRAPHS) as root:
                native = self.oracle(root)
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    self.assertFalse(has_database(root))
                    running = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.wait(lambda: (root / "slow-started").exists())
                        self.wait(lambda: {"channel": "completed", "value": True} in
                                  self.saved(root)["shape"]["application_writes"])
                        self.assertEqual(json_request(runtime,
                            "threads/stable/runs/first/cancel?action=rollback&wait=false"),
                            (202, {"status": "requested"}))
                        self.wait(lambda: (root / "cleanup-started").exists())
                        self.assertFalse(running.done())
                        self.assertTrue(has_database(root))
                        self.assertEqual(request(runtime, "overlap"), (409, {"error": "thread_busy"}))
                        (root / "release-cleanup").touch()
                        self.wait(running.done, 12)
                        terminal, _ = self.frames(running.result(), "cancelled")
                        self.assertEqual(terminal, {"kind": "cancelled"})
                        self.assertTrue((root / "slow-closed").exists())
                        # Empty SDK state, not a particular SQLite file lifecycle.
                        with self.assertRaisesRegex(AssertionError, "^checkpoint_missing$"):
                            self.saved(root)
                    finally:
                        (root / "release-cleanup").touch()
                        if not running.done():
                            json_request(runtime, "runs/first/cancel")
                        (root / "release-node").touch()
                with S.child(root) as fresh:
                    self.ready(fresh, ["chosen"])
                    with self.assertRaisesRegex(AssertionError, "^checkpoint_missing$"):
                        self.saved(root)
                    terminal, _ = self.frames(request(fresh, "after-empty-rollback"), "final")
                    self.assertEqual(terminal, {"kind": "final", "output": native["baseline_output"]})
                    self.assertEqual(self.saved(root)["shape"], native["baseline"]["shape"])
                    self.assertEqual(counts(root), {"before": 2, "fast": 2, "slow": 2})

    class CancelControls(Checks):
        def test_native_multiplexed_cancellation_retains_only_completed_node_writes(self):
            with S.project() as root:
                self.oracle(root)

        def test_http_cancel_waits_for_cleanup_and_replay_continues_checkpoint(self):
            self.cancellation()

        def test_http_cancel_checkpoint_survives_restart_and_replay(self):
            self.cancellation(restart=True)

        def test_http_cancel_refuses_unknown_run_without_creating_checkpoint(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(json_request(runtime, "runs/unknown/cancel"),
                                 (404, {"error": "run_not_active"}))
                self.assertFalse(has_database(root))

        def test_REGRESSION_cancelled_run_is_not_a_dynamic_interrupt(self):
            self.cancellation(refused_resume=True)

    return CancelRegressions, CancelControls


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
    spec = importlib.util.spec_from_file_location("_cancel_selection", selection)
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
            S.HARNESS.TERMINALS.add("cancelled")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    expected_ids = (EXPECTED_RED if args.suite == "red" else EXPECTED_CONTROLS if args.suite == "controls"
                    else EXPECTED_CONTROLS + EXPECTED_RED)
    valid = ([cls.__name__ + "." + name for cls, name in selected] == expected_ids
             and [row["id"] for row in result.rows] == expected_ids)
    record = {"schema": "langgraph-cancel-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "expected_red_on_frozen_bootstrap": EXPECTED_RED,
              "expected_controls": EXPECTED_CONTROLS,
              "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; independent native multiplexed cancellation and pre-run rollback target; no Platform server/Studio/deployment claim",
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
        print("SETUP_ERROR cancel_fixture", flush=True)
        raise SystemExit(2)
