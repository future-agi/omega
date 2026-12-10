"""Cloud-only update-and-continue contract, real pinned SDK and existing HTTP child.

Write these tests before the product change; run --suite red on BASE and FINAL,
--suite controls on both. No local execution, models, network providers or Studio.
The native oracle independently calls aupdate_state then astream(None) with SQLite.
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
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import time
from typing import Annotated
from unittest.mock import patch

import _pg_reads as P

STATE_EDIT_SHA256 = "3743f9c99f1df67dbe6376d37c4a57589dd14dcc9a8d0e0bb12eaa4dd095c09a"
E = S = None
EDIT = {"note": "edited"}  # Changed channels only: never a copied node output/state.


def json_request(runtime, method, endpoint, body):
    """JSON routes (thread copy) on the child's authenticated loopback, without POST/SSE parsing."""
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


def body(checkpoint_id=None, *, values=None, as_node="first", continuing=True, **extra):
    fields = {"update": EDIT if values is None else values}
    if as_node is not None:
        fields["as_node"] = as_node
    if checkpoint_id is not None:
        fields["checkpoint_id"] = checkpoint_id
    if continuing:
        fields["continue"] = True
    return {"runId": "edit-continue-" + secrets.token_hex(12), "entryId": "chosen",
            "threadId": "stable", "input": {}, "previous": None, "history": [],
            "resume": {"__omega_command__": fields}, "traceparent": "",
            "contentLane": True, "checkpointIdentity": True, **extra}


def send(runtime, payload):
    return E.IDENTITY_TRANSPORT.run(runtime, payload)


def rejecting_total(left, right):
    if right == "reject-edit":
        raise NotImplementedError("native reducer rejection")
    return left + right


def rejecting_source():
    source = E.SOURCE.replace("class State(TypedDict):", '''def rejecting_total(left, right):
    if right == "reject-edit":
        raise NotImplementedError("project reducer rejection")
    return left + right

class State(TypedDict):''')
    return source.replace("total: Annotated[int, operator.add]", "total: Annotated[int, rejecting_total]")


PG_RAW = ("SELECT * FROM {table} WHERE thread_id = %s ORDER BY {order}",
          (("checkpoints", "checkpoint_ns, checkpoint_id"), ("checkpoint_blobs", "checkpoint_ns, channel, version"),
           ("checkpoint_writes", "checkpoint_ns, checkpoint_id, task_id, idx")))


def pg_raw_rows(root, thread="stable"):
    """Postgres twin of the raw SQLite rows: the thread's checkpoints, blobs and writes in the deployment schema."""
    with P.sync_conn(E.scope(root, thread) / "checkpoints.sqlite3") as connection:
        return tuple([tuple(row.values()) for row in connection.execute(
            PG_RAW[0].format(table=table, order=order), (thread,))] for table, order in PG_RAW[1])


@contextlib.contextmanager
def pg_adapter(root):
    """In Postgres mode the in-process adapter reads the deployment schema (as the child does), not a SQLite file."""
    if not P.is_pg():
        yield
        return
    anchor = E.scope(root) / "checkpoints.sqlite3"

    @contextlib.asynccontextmanager
    async def checkpointer(database, thread_state=None):
        async with P.saver(anchor) as saver:
            yield saver

    with patch.object(S.ADAPTER, "_checkpointer", checkpointer), \
            patch.object(S.ADAPTER, "_checkpoints_exist", lambda database: True):
        yield


async def history(root, thread="stable"):
    with pg_adapter(root):
        return await E.history(root, thread)


async def replay(root, checkpoint_id, *, resume=None):
    with pg_adapter(root):
        return await E.replay(root, checkpoint_id, resume=resume)


def raw_checkpoint_rows(root):
    """Compare persisted SDK blobs too, not only deserialized checkpoint values."""
    if P.is_pg():
        return pg_raw_rows(root)
    with contextlib.closing(sqlite3.connect(E.scope(root) / "checkpoints.sqlite3")) as database:
        return (database.execute("SELECT rowid, * FROM checkpoints ORDER BY checkpoint_ns, checkpoint_id").fetchall(),
                database.execute("SELECT rowid, * FROM writes ORDER BY checkpoint_ns, checkpoint_id, task_id, idx").fetchall())


async def oracle(database, values, *, first_name="first", as_node="first", inferred=False, at_head=False,
                 reducer_error=False, stop_at_last=False):
    """Independent SDK graph and saver; neither project nor adapter execution."""
    from langgraph.graph import StateGraph, START, END
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    class State(S.OracleState):
        note: str
        if reducer_error:
            total: Annotated[int, rejecting_total]

    calls = []
    builder = StateGraph(State)

    def first(state):
        calls.append(first_name)
        return {"total": 1, "steps": [first_name]}

    def middle(state):
        calls.append("middle")
        return {"total": 10, "steps": ["middle:" + state.get("note", "original")]}

    def last(state):
        calls.append("last")
        return {"total": 100, "steps": ["last:" + state.get("note", "original")]}

    for name, node in ((first_name, first), ("middle", middle), ("last", last)):
        builder.add_node(name, node)
    builder.add_edge(START, first_name)
    builder.add_edge(first_name, "middle")
    builder.add_edge("middle", "last")
    builder.add_edge("last", END)
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = builder.compile(checkpointer=saver, interrupt_before=["last"] if stop_at_last else None)
        config = {"configurable": {"thread_id": "native"}}
        initial = await graph.ainvoke(S.INPUT, config, durability="sync")
        snapshots = [row async for row in graph.aget_state_history(config)]
        selected = snapshots[0] if at_head else next(row for row in snapshots if row.next == ("middle",))
        edited_config = await graph.aupdate_state(selected.config, values,
                                                 as_node=None if inferred else as_node)
        edited = await graph.aget_state(edited_config)
        updates, checkpoints, output = [], [], None
        events = graph.astream(None, edited_config, stream_mode=["updates", "values", "checkpoints"],
                               subgraphs=True, version="v1", durability="sync")
        try:
            async for namespace, mode, value in events:
                if not namespace and mode == "values":
                    output = value
                elif not namespace and mode == "updates":
                    updates.extend((name, value[name]) for name in value if name != "__metadata__")
                elif not namespace and mode == "checkpoints":
                    # The SDK may also emit the starting edited checkpoint. The
                    # bridge publishes that commit explicitly before streaming.
                    if value["config"]["configurable"]["checkpoint_id"] != edited_config["configurable"]["checkpoint_id"]:
                        checkpoints.append(list(value["next"]))
        finally:
            await events.aclose()
        return {"initial": initial, "edited": edited.values, "final": output,
                "next": list(edited.next), "updates": updates, "checkpoints": checkpoints,
                "counts": {name: calls.count(name) for name in (first_name, "middle", "last")}}


def parallel_source():
    return E.SOURCE[:E.SOURCE.index("builder = StateGraph(State)")] + '''
from langgraph.types import interrupt

def ask_left(state):
    answer = interrupt({"question": "left"})
    return {"total": 10, "steps": [answer]}

def ask_right(state):
    answer = interrupt({"question": "right"})
    return {"total": 100, "steps": [answer]}

builder = StateGraph(State)
for name, node in (("first", first), ("left", ask_left), ("right", ask_right)):
    builder.add_node(name, node)
builder.add_edge(START, "first")
for name in ("left", "right"):
    builder.add_edge("first", name)
    builder.add_edge(name, END)
agent = builder.compile()
'''


async def parallel_oracle(database):
    """Independent native edit, parallel pause and ID-map resume on real SQLite."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    class State(S.OracleState):
        note: str

    def first(state):
        return {"total": 1, "steps": ["first"]}

    def left(state):
        return {"total": 10, "steps": [interrupt({"question": "left"})]}

    def right(state):
        return {"total": 100, "steps": [interrupt({"question": "right"})]}

    builder = StateGraph(State)
    for name, node in (("first", first), ("left", left), ("right", right)):
        builder.add_node(name, node)
    builder.add_edge(START, "first")
    for name in ("left", "right"):
        builder.add_edge("first", name)
        builder.add_edge(name, END)
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = builder.compile(checkpointer=saver)
        config = {"configurable": {"thread_id": "native-parallel"}}
        await graph.ainvoke(S.INPUT, config, durability="sync")
        snapshots = [row async for row in graph.aget_state_history(config)]
        selected = next(row for row in snapshots if row.next == ("first",))
        edited_config = await graph.aupdate_state(selected.config, EDIT, as_node="first")
        events = graph.astream(None, edited_config, stream_mode="updates", version="v1", durability="sync")
        try:
            async for _ in events:
                pass
        finally:
            await events.aclose()
        snapshot = await graph.aget_state(config)
        pauses = [pause for task in snapshot.tasks for pause in task.interrupts]
        answers = {pause.id: pause.value["question"] + "-approved" for pause in pauses}
        output = await graph.ainvoke(Command(resume=answers), config, durability="sync")
        return {"pauses": [pause.value for pause in pauses], "final": output}


def holding_source(node="middle"):
    source = E.SOURCE.replace("import operator", "import operator\nimport asyncio")
    return source.replace(f'def {node}(state):\n    count("{node}")', f'''async def {node}(state):
    count("{node}")
    gate = Path(__file__).with_name("hold-{node}")
    if gate.exists():
        Path(__file__).with_name("{node}-entered").touch()
        for _ in range(1500):
            if not gate.exists():
                break
            await asyncio.sleep(0.01)
        else:
            raise RuntimeError("barrier timed out")''')


def wait_for_node(root, node):
    deadline = time.monotonic() + 10
    while not (root / (node + "-entered")).exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    return (root / (node + "-entered")).exists()


def wait_for_middle(root):
    return wait_for_node(root, "middle")


def cases():
    class Checks(S.Assertions):
        def start(self, runtime, root):
            self.ready(runtime, ["chosen"])
            status, frames = E.request(runtime)
            self.assertEqual(status, 200)
            self.terminal(frames)
            return next(row for row in asyncio.run(history(root)) if row["next"] == ["middle"])

        def exercise(self, values, *, first_name="first", inferred=False, as_node=None, at_head=False, content=True):
            source = E.SOURCE.replace('"first"', '"agent"') if first_name == "agent" else E.SOURCE
            with S.project(source, E.GRAPHS) as root, S.child(root) as runtime:
                native = asyncio.run(oracle(root / "oracle.sqlite3", values, first_name=first_name,
                                            as_node=as_node or first_name, inferred=inferred, at_head=at_head))
                selected = self.start(runtime, root)
                before = asyncio.run(history(root))
                if at_head:
                    selected = before[0]
                status, frames = send(runtime, body(selected["checkpoint_id"], values=values,
                    as_node=None if inferred else as_node or first_name, contentLane=content))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": native["final"]})
                self.assertEqual(E.counts(root, (first_name, "middle", "last")), native["counts"])
                after = asyncio.run(history(root))
                self.assertTrue(all(row in after for row in before))
                edited = next(row for row in after if row["parent_checkpoint_id"] == selected["checkpoint_id"]
                              and row["checkpoint_id"] not in {item["checkpoint_id"] for item in before})
                self.assertEqual(edited["values"], native["edited"])
                self.assertEqual(edited["next"], native["next"])
                return frames, after, before, native

        def unchanged(self, runtime, root, payload, *, code="invalid_state_update"):
            before, counts = asyncio.run(E.persisted(root)), E.counts(root)
            status, frames = send(runtime, payload)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], code)
            self.assertEqual(asyncio.run(E.persisted(root)), before)
            self.assertEqual(E.counts(root), counts)

    class UpdateContinue(Checks):
        def test_edit_phase_failure_after_persisted_write_restores_exact_state(self):
            source = E.SOURCE + '''
import os

# Patch only the HTTP child, never the parent's independent native oracle.
if os.environ.get("LANGGRAPH_BRIDGE_TEST_FAIL_AFTER_PERSISTED_EDIT") == "1":
    import json
    import sqlite3
    from contextlib import closing
    from langgraph.graph.state import CompiledStateGraph
    from omega_bridge.registry import state_parts

    _native_aupdate_state = CompiledStateGraph.aupdate_state

    async def _persist_then_fail(self, config, values, *args, **kwargs):
        if values != {"note": "persist-then-raise"}:
            return await _native_aupdate_state(self, config, values, *args, **kwargs)
        thread_id = config["configurable"]["thread_id"]
        database = Path(__file__).parent.joinpath(".data", *state_parts(
            {"entryId": "chosen", "threadId": thread_id}), "checkpoints.sqlite3")

        def raw_rows():
            # A separate connection proves committed writes, not an
            # in-memory checkpoint or an uncommitted saver transaction.
            from omega_bridge import persistence
            target = persistence.active_target()
            if target is not None:
                from omega_bridge import saver_scope
                stored = saver_scope.scoped_thread_id("chosen", thread_id)  # Postgres rows carry the entry-scoped id
                with persistence.connect_sync(target, persistence.active_deployment(), autocommit=True) as connection:
                    return tuple([tuple(row.values()) for row in connection.execute(
                        "SELECT * FROM " + table + " WHERE thread_id = %s ORDER BY " + order, (stored,))]
                        for table, order in (("checkpoints", "checkpoint_ns, checkpoint_id"),
                                             ("checkpoint_blobs", "checkpoint_ns, channel, version"),
                                             ("checkpoint_writes", "checkpoint_ns, checkpoint_id, task_id, idx")))
            with closing(sqlite3.connect(database)) as connection:
                return (connection.execute("SELECT rowid, * FROM checkpoints ORDER BY checkpoint_ns, checkpoint_id").fetchall(),
                        connection.execute("SELECT rowid, * FROM writes ORDER BY checkpoint_ns, checkpoint_id, task_id, idx").fetchall())

        before = raw_rows()
        edited = await _native_aupdate_state(self, config, values, *args, **kwargs)
        after = raw_rows()
        checkpoint_id = edited["configurable"]["checkpoint_id"]
        from omega_bridge import persistence
        target = persistence.active_target()
        if target is not None:
            with persistence.connect_sync(target, persistence.active_deployment(), autocommit=True) as connection:
                from omega_bridge import saver_scope
                row = connection.execute(
                    "SELECT parent_checkpoint_id FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' AND checkpoint_id = %s",
                    (saver_scope.scoped_thread_id("chosen", thread_id), checkpoint_id)).fetchone()
            saved = None if row is None else (row["parent_checkpoint_id"],)
        else:
          with closing(sqlite3.connect(database)) as connection:
            saved = connection.execute(
                "SELECT parent_checkpoint_id FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' AND checkpoint_id = ?",
                (thread_id, checkpoint_id)).fetchone()
        Path(__file__).with_name("persisted-edit-witness.json").write_text(json.dumps({
            "checkpoint_id": checkpoint_id,
            "parent_checkpoint_id": saved[0] if saved is not None else None,
            "checkpoints_changed": after[0] != before[0],
            "writes_changed": after[1] != before[1],
        }))
        # The real SDK call has committed, but the adapter has not returned
        # from aupdate_state, published its edit, or called on_state_edit.
        # Unlike a reducer rejection before any write, this MUST fail on
        # 43bb8f20: NotImplementedError is outside InvalidUpdateError/
        # TypeError/ValueError, so its adapter_failed terminal skipped restore.
        raise NotImplementedError("test fault after persisted SDK edit")

    CompiledStateGraph.aupdate_state = _persist_then_fail
'''
            with S.project(source, E.GRAPHS) as root:
                native = asyncio.run(oracle(root / "valid-native.sqlite3", EDIT))
                child_env = S.HARNESS.child_env

                def failing_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_FAIL_AFTER_PERSISTED_EDIT": "1"}

                with patch.object(S.HARNESS, "child_env", side_effect=failing_env), S.child(root) as runtime:
                    selected = self.start(runtime, root)
                    status, frames = send(runtime, body(selected["checkpoint_id"], continuing=False))
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                    before = asyncio.run(E.persisted(root))
                    historical = next(row for row in before[0]
                                      if row.config["configurable"]["checkpoint_id"] == selected["checkpoint_id"])
                    self.assertTrue(historical.pending_writes)
                    self.assertIsNotNone(before[1]["state-edit.json"])
                    self.assertIsNotNone(before[1]["state-edit-intent.json"])
                    raw_before, counts = raw_checkpoint_rows(root), E.counts(root)
                    status, frames = send(runtime, body(selected["checkpoint_id"],
                                                       values={"note": "persist-then-raise"}))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "adapter_failed")
                    self.assertFalse(any(frame["kind"] == "checkpoint" for frame in frames))
                    witness = json.loads((root / "persisted-edit-witness.json").read_text())
                    self.assertNotIn(witness["checkpoint_id"],
                                     {row.config["configurable"]["checkpoint_id"] for row in before[0]})
                    self.assertEqual(witness["parent_checkpoint_id"], selected["checkpoint_id"])
                    # The committed new checkpoint is the persisted mutation (E2B: on this graph the pinned
                    # SDK's update_state adds no pending-write rows), so writes need not change.
                    self.assertTrue(witness["checkpoints_changed"])
                    self.assertEqual(raw_checkpoint_rows(root), raw_before)
                    self.assertEqual(asyncio.run(E.persisted(root)), before)
                    self.assertEqual(E.counts(root), counts)
                    status, frames = send(runtime, body(selected["checkpoint_id"]))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], native["final"])
                    self.assertEqual(E.counts(root), native["counts"])

        def test_uncaught_reducer_error_restores_historical_writes_and_existing_edit(self):
            with S.project(rejecting_source(), E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                # Verify the SDK, independently of the bridge, raises outside the
                # adapter's InvalidUpdateError/TypeError/ValueError translation.
                with self.assertRaises(NotImplementedError):
                    asyncio.run(oracle(root / "rejected-native.sqlite3", {"total": "reject-edit"},
                                       reducer_error=True))
                native = asyncio.run(oracle(root / "valid-native.sqlite3", EDIT, reducer_error=True))
                status, frames = send(runtime, body(selected["checkpoint_id"], continuing=False))
                self.assertEqual(status, 200)
                self.terminal(frames)
                before = asyncio.run(E.persisted(root))
                historical = next(row for row in before[0]
                                  if row.config["configurable"]["checkpoint_id"] == selected["checkpoint_id"])
                self.assertTrue(historical.pending_writes)
                self.assertIsNotNone(before[1]["state-edit.json"])
                self.assertIsNotNone(before[1]["state-edit-intent.json"])
                raw_before = raw_checkpoint_rows(root)
                self.unchanged(runtime, root, body(selected["checkpoint_id"], values={"total": "reject-edit"}),
                               code="adapter_failed")
                self.assertEqual(raw_checkpoint_rows(root), raw_before)
                self.assertEqual(asyncio.run(E.persisted(root)), before)
                status, frames = send(runtime, body(selected["checkpoint_id"]))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], native["final"])
                self.assertEqual(E.counts(root), native["counts"])

        def test_new_parallel_root_interrupts_publish_native_ids_and_resume_map(self):
            with S.project(parallel_source(), E.GRAPHS) as root, S.child(root) as runtime:
                native = asyncio.run(parallel_oracle(root / "parallel-native.sqlite3"))
                self.ready(runtime, ["chosen"])
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.terminal(frames, "interrupt")
                selected = next(row for row in asyncio.run(history(root)) if row["next"] == ["first"])
                status, frames = send(runtime, body(selected["checkpoint_id"], as_node="first"))
                self.assertEqual(status, 200)
                pauses = self.terminal(frames, "interrupt")["value"]
                self.assertEqual(len(pauses), 2)
                rows, markers = asyncio.run(E.persisted(root))
                head = next(row for row in rows if row.config["configurable"]["checkpoint_ns"] == "")
                sdk_pauses = [pause for _, channel, value in head.pending_writes or ()
                              if channel == "__interrupt__" for pause in value]
                self.assertEqual({pause["id"]: pause["value"] for pause in pauses},
                                 {pause.id: pause.value for pause in sdk_pauses})
                self.assertEqual(sorted(pause["value"]["question"] for pause in pauses),
                                 sorted(pause["question"] for pause in native["pauses"]))
                self.assertIsNone(markers["interrupt-refused.json"])
                payload = body()
                payload["resume"] = E.envelope(resume_map={
                    pause["id"]: pause["value"]["question"] + "-approved" for pause in pauses})
                status, frames = send(runtime, payload)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], native["final"])
                self.assertIsNone(asyncio.run(E.persisted(root))[1]["interrupt-refused.json"])

        def test_cancel_after_continuation_checkpoint_discards_stale_edit_and_allows_copy(self):
            with S.project(holding_source("last"), E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                native = asyncio.run(oracle(root / "frontier-native.sqlite3", EDIT, stop_at_last=True))
                before = asyncio.run(history(root))
                gate = root / "hold-last"
                gate.touch()
                payload = body(selected["checkpoint_id"])
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pending = pool.submit(send, runtime, payload)
                    try:
                        self.assertTrue(wait_for_node(root, "last"))
                        status, ack = runtime.request("POST", "threads/stable/runs/" + payload["runId"]
                                                      + "/cancel?action=interrupt&wait=true", {})
                        self.assertEqual((status, ack), (202, {"status": "requested"}))
                    finally:
                        gate.unlink(missing_ok=True)
                    status, frames = pending.result(timeout=15)
                    self.assertEqual(status, 200)
                    self.terminal(frames, "cancelled")
                edited_id = next(frame["checkpointId"] for frame in frames if frame["kind"] == "checkpoint")
                after = asyncio.run(history(root))
                self.assertNotEqual(after[0]["checkpoint_id"], edited_id)
                self.assertEqual(after[0]["parent_checkpoint_id"], edited_id)
                self.assertEqual(after[0]["next"], ["last"])
                self.assertEqual(after[0]["values"], native["final"])
                self.assertTrue(all(row in after for row in before))  # Interrupt is not rollback.
                rows, markers = asyncio.run(E.persisted(root))
                self.assertIsNone(markers["state-edit.json"])
                self.assertIsNone(markers["state-edit-intent.json"])
                status, copied = json_request(runtime, "POST", "threads/stable/copy",
                                                {"entryId": "chosen", "targetThreadId": "copy"})
                self.assertEqual((status, copied), (200, {"status": "copied", "threadId": "copy"}))
                self.assertEqual(asyncio.run(history(root, "copy")), after)
                self.assertEqual(asyncio.run(E.persisted(root)), (rows, markers))

        def test_downstream_error_discards_stale_edit_without_rolling_back_and_allows_copy(self):
            source = E.SOURCE.replace('def last(state):\n    count("last")', '''def last(state):
    count("last")
    if Path(__file__).with_name("fail-last").exists():
        raise RuntimeError("downstream execution failed")''')
            with S.project(source, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                native = asyncio.run(oracle(root / "frontier-native.sqlite3", EDIT, stop_at_last=True))
                before = asyncio.run(history(root))
                (root / "fail-last").touch()
                status, frames = send(runtime, body(selected["checkpoint_id"]))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "error")["code"], "adapter_failed")
                edited_id = next(frame["checkpointId"] for frame in frames if frame["kind"] == "checkpoint")
                after = asyncio.run(history(root))
                self.assertNotEqual(after[0]["checkpoint_id"], edited_id)
                self.assertEqual(after[0]["parent_checkpoint_id"], edited_id)
                self.assertEqual(after[0]["next"], ["last"])
                self.assertEqual(after[0]["values"], native["final"])
                self.assertTrue(all(row in after for row in before))
                _, markers = asyncio.run(E.persisted(root))
                self.assertIsNone(markers["state-edit.json"])
                self.assertIsNone(markers["state-edit-intent.json"])
                status, copied = json_request(runtime, "POST", "threads/stable/copy",
                                                {"entryId": "chosen", "targetThreadId": "copy"})
                self.assertEqual((status, copied), (200, {"status": "copied", "threadId": "copy"}))
                self.assertEqual(asyncio.run(history(root, "copy")), after)

        def test_edited_fork_continues_remaining_nodes_matches_native_oracle(self):
            self.exercise(EDIT)

        def test_downstream_nodes_see_edited_channel(self):
            frames, _, _, native = self.exercise(EDIT, inferred=True)
            self.assertEqual(native["final"]["steps"][-2:], ["middle:edited", "last:edited"])
            self.assertEqual(self.terminal(frames)["output"]["steps"][-2:], native["final"]["steps"][-2:])

        def test_unchanged_additive_channel_is_not_reapplied(self):
            frames, _, _, native = self.exercise(EDIT)
            self.assertEqual(native["edited"]["total"], 3)
            self.assertEqual(self.terminal(frames)["output"]["total"], 113)

        def test_append_reducer_edit_appends_exactly_once(self):
            frames, _, _, native = self.exercise({"steps": ["human-edit"]})
            self.assertEqual(native["edited"]["steps"].count("human-edit"), 1)
            self.assertEqual(self.terminal(frames)["output"]["steps"].count("human-edit"), 1)

        def test_real_node_named_agent_is_honoured_as_node(self):
            # Attributing to agent at END must schedule middle, not infer the
            # terminal node (last) by dropping a sentinel named agent.
            self.exercise(EDIT, first_name="agent", at_head=True)

        def test_end_attribution_finishes_without_reinjecting_input(self):
            frames, _, _, native = self.exercise(EDIT, at_head=True, as_node="last")
            self.assertEqual(native["next"], [])
            self.assertEqual(self.terminal(frames)["output"]["total"], 113)
            self.assertFalse(any(frame["kind"] == "update" for frame in frames))

        def test_continuation_checkpoints_emit_native_ids_before_final(self):
            frames, after, before, native = self.exercise(EDIT)
            checkpoints = [frame for frame in frames if frame["kind"] == "checkpoint"]
            added = [row for row in reversed(after) if row not in before]
            self.assertGreaterEqual(len(checkpoints), 3)
            self.assertEqual(checkpoints, [{"kind": "checkpoint", "checkpointId": row["checkpoint_id"],
                                           "next": row["next"]} for row in added])
            self.assertEqual([frame["next"] for frame in checkpoints[1:]], native["checkpoints"])
            self.assertEqual(frames[-1]["kind"], "final")

        def test_update_frames_carry_native_node_outputs_not_only_markers(self):
            frames, _, _, native = self.exercise(EDIT)
            self.assertEqual([(frame["node"], frame["data"]) for frame in frames if frame["kind"] == "update"],
                [(name, {"event": "graph_update", "output": output}) for name, output in native["updates"]])

        def test_content_lane_false_keeps_node_output_out_of_updates(self):
            frames, _, _, _ = self.exercise(EDIT, content=False)
            self.assertFalse(any(frame["kind"] == "message" for frame in frames))
            self.assertEqual([frame["data"] for frame in frames if frame["kind"] == "update"],
                             [{"event": "graph_update"}, {"event": "graph_update"}])

        def test_breakpoint_entry_advertises_state_edit_continue(self):
            # Flipped by #8970: native update_state then invoke(None) works at a static breakpoint, so the capability
            # is advertised for compile-time interrupt_before graphs too (the edit-then-continue itself is proven
            # against the native oracle in test_langgraph_subgraph_replay.py).
            source = E.SOURCE.replace("agent = builder.compile()", "agent = builder.compile(interrupt_before=['middle'])")
            with S.project(source, E.GRAPHS) as root, S.child(root) as runtime:
                entries = self.ready(runtime, ["chosen"])
                self.assertEqual(entries[0].get("stateEditContinue"), "idle-root-sdk-v1")

        def test_child_crash_between_update_and_continue_recovers_via_intent(self):
            with S.project(E.SOURCE, E.GRAPHS) as root:
                native = asyncio.run(oracle(root / "oracle.sqlite3", EDIT))
                with S.child(root) as runtime:
                    selected = self.start(runtime, root)
                before = asyncio.run(history(root))
                child_env = S.HARNESS.child_env
                def crash_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_CRASH_AFTER_STATE_EDIT_COMMIT": "1"}
                with patch.object(S.HARNESS, "child_env", side_effect=crash_env), S.child(root) as crashing:
                    self.ready(crashing, ["chosen"])
                    try:
                        status, frames = send(crashing, body(selected["checkpoint_id"]))
                    except (OSError, http.client.HTTPException):
                        pass
                    else:
                        self.assertEqual((status, frames), (200, []))
                    self.assertEqual(crashing.process.wait(timeout=5), 97)
                after = asyncio.run(history(root))
                self.assertEqual(after[1:], before)
                self.assertEqual(after[0]["values"], native["edited"])
                rows, markers = asyncio.run(E.persisted(root))
                self.assertIsNone(markers["state-edit.json"])
                self.assertEqual(json.loads(markers["state-edit-intent.json"])[:2], ["stable", selected["checkpoint_id"]])
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    # A plain run recovers the committed edit; it must not reapply
                    # the edit or this request's ordinary additive input.
                    status, frames = E.request(restarted, identity=True)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], native["final"])
                    self.assertEqual(E.counts(root), native["counts"])

        def test_busy_thread_refuses_without_write_or_preemption(self):
            with S.project(holding_source(), E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                gate = root / "hold-middle"
                gate.touch()
                with ThreadPoolExecutor(max_workers=1) as pool:
                    pending = pool.submit(E.request, runtime)
                    try:
                        self.assertTrue(wait_for_middle(root))
                        before = asyncio.run(E.persisted(root))
                        # Use the frozen JSON refusal reader to retain the error code.
                        for strategy in ("reject", "interrupt", "enqueue", "rollback"):
                            status, refusal = runtime.request("POST", "runs", body(selected["checkpoint_id"],
                                                                                    multitaskStrategy=strategy))
                            self.assertEqual((status, refusal), (409, {"error": "thread_busy"}))
                            self.assertEqual(asyncio.run(E.persisted(root)), before)
                            self.assertFalse(pending.done())
                    finally:
                        gate.unlink(missing_ok=True)
                    status, frames = pending.result(timeout=15)
                    self.assertEqual(status, 200)
                    self.terminal(frames)

        def test_cancel_rollback_restores_pre_edit_head_historical_writes_and_markers(self):
            with S.project(holding_source(), E.GRAPHS) as root:
                with S.child(root) as runtime:
                    selected = self.start(runtime, root)
                    before = asyncio.run(E.persisted(root))
                    gate = root / "hold-middle"
                    gate.touch()
                    payload = body(selected["checkpoint_id"])
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        pending = pool.submit(send, runtime, payload)
                        try:
                            self.assertTrue(wait_for_middle(root))
                            status, ack = runtime.request("POST", "threads/stable/runs/" + payload["runId"]
                                                          + "/cancel?action=rollback&wait=true", {})
                            self.assertEqual((status, ack), (202, {"status": "requested"}))
                        finally:
                            gate.unlink(missing_ok=True)
                        status, frames = pending.result(timeout=15)
                        self.assertEqual(status, 200)
                        self.terminal(frames, "cancelled")
                    self.assertEqual(asyncio.run(E.persisted(root)), before)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(asyncio.run(E.persisted(root)), before)
                    native = asyncio.run(oracle(root / "oracle.sqlite3", EDIT))
                    status, frames = send(restarted, body(selected["checkpoint_id"]))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], native["final"])

        def test_pending_single_interrupt_refused_atomically(self):
            with S.project(E.INTERRUPT_SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.terminal(frames, "interrupt")
                selected = asyncio.run(history(root))[0]
                self.unchanged(runtime, root, body(selected["checkpoint_id"], as_node="ask"),
                               code="unsupported_interrupt")

        def test_c119_selected_root_with_persisted_static_child_refuses_continuation(self):
            source = E.PREFIX + '''
inner = StateGraph(State)
inner.add_node("first", first)
inner.add_node("middle", middle)
inner.add_edge(START, "first")
inner.add_edge("first", "middle")
inner.add_edge("middle", END)
builder = StateGraph(State)
builder.add_node("child", inner.compile(interrupt_before=["middle"]))
builder.add_edge(START, "child")
builder.add_edge("child", END)
agent = builder.compile()
'''
            with S.project(source, E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "interrupt")["value"],
                                 {"breakpoint": "before", "node": "middle"})
                selected = asyncio.run(history(root))[0]

                async def snapshot():
                    agent = __import__("selected").agent
                    async with P.checkpoint_saver(E.scope(root) / "checkpoints.sqlite3") as saver:
                        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
                        return await graph.aget_state({"configurable": {"thread_id": "stable", "checkpoint_ns": "",
                            "checkpoint_id": selected["checkpoint_id"]}}, subgraphs=True)

                state = asyncio.run(snapshot())
                self.assertEqual([task.name for task in state.tasks], ["child"])
                child = state.tasks[0].state
                self.assertIsNotNone(getattr(child, "created_at", None))
                self.assertEqual(child.next, ("middle",))
                self.assertFalse(any(task.interrupts for task in (*state.tasks, *child.tasks)))
                self.assertIsNone(asyncio.run(E.persisted(root))[1]["interrupt-refused.json"])
                self.unchanged(runtime, root, body(selected["checkpoint_id"], as_node="child"),
                               code="unsupported_interrupt")

        def test_unknown_internal_keys_nodes_and_foreign_checkpoints_refused_atomically(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                status, frames = E.request(runtime, thread="other")
                self.assertEqual(status, 200)
                self.terminal(frames)
                foreign = asyncio.run(history(root, "other"))[0]["checkpoint_id"]
                for values in ({"unknown": 1}, {"__start__": 1}, {"branch:to:middle": True}, {"total": "bad"}):
                    self.unchanged(runtime, root, body(selected["checkpoint_id"], values=values))
                for node, code in (("missing", "unknown_state_node"), ("__start__", "invalid_state_update"), ("__end__", "invalid_state_update")):
                    self.unchanged(runtime, root, body(selected["checkpoint_id"], as_node=node), code=code)
                for checkpoint in ("not-an-sdk-id", foreign):
                    # Capture rejects unknown selectors before SSE; either refusal
                    # transport must leave all checkpoints and markers unchanged.
                    before = asyncio.run(E.persisted(root))
                    status, frames = send(runtime, body(checkpoint))
                    self.assertIn(status, (200, 500))
                    if status == 200:
                        self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
                    self.assertEqual(asyncio.run(E.persisted(root)), before)
                native = asyncio.run(oracle(root / "oracle.sqlite3", EDIT))
                status, frames = send(runtime, body(selected["checkpoint_id"]))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], native["final"])

        def test_non_root_checkpoint_cannot_select_a_root_edit(self):
            source = E.SOURCE[:E.SOURCE.index("builder = StateGraph(State)")] + '''
inner = StateGraph(State)
inner.add_node("inside", first)
inner.add_edge(START, "inside")
inner.add_edge("inside", END)
builder = StateGraph(State)
builder.add_node("child", inner.compile())
builder.add_node("middle", middle)
builder.add_node("last", last)
builder.add_edge(START, "child")
builder.add_edge("child", "middle")
builder.add_edge("middle", "last")
builder.add_edge("last", END)
agent = builder.compile()
'''
            with S.project(source, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                rows, _ = asyncio.run(E.persisted(root))
                child_id = next(row.config["configurable"]["checkpoint_id"] for row in rows
                                if row.config["configurable"]["checkpoint_ns"])
                self.unchanged(runtime, root, body(child_id, as_node="middle"))
                status, frames = send(runtime, body(selected["checkpoint_id"], as_node="middle"))
                self.assertEqual(status, 200)
                # oracle() builds the flat first->middle->last graph; this graph's first node is a
                # compiled subgraph whose full-state return re-applies the additive reducers before
                # the edit (native behaviour). So compare with THIS graph's selected checkpoint:
                # attributed to "middle", the edit continues with "last" only (+100, "last:edited").
                values = selected["values"]
                self.assertEqual(self.terminal(frames)["output"],
                                 {**values, "note": "edited", "total": values["total"] + 100,
                                  "steps": values["steps"] + ["last:edited"]})

        def test_c109_continuation_requires_thread_and_sync_durability(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                before = asyncio.run(E.persisted(root))
                counts = E.counts(root)
                payload = body(selected["checkpoint_id"])
                # No identity flag: its own thread requirement must not mask the continuation gate.
                del payload["checkpointIdentity"]
                for options in ({"threadId": None}, {"durability": "async"}, {"durability": "exit"}):
                    self.assertEqual(json_request(runtime, "POST", "runs", {**payload, **options}),
                                     (400, {"error": "Invalid run request"}), options)
                    self.assertEqual(asyncio.run(E.persisted(root)), before)
                    self.assertEqual(E.counts(root), counts)
                native = asyncio.run(oracle(root / "oracle.sqlite3", EDIT))
                status, frames = send(runtime, payload)
                self.assertEqual(status, 200)  # Omitted durability defaults to sync.
                self.assertEqual(self.terminal(frames)["output"], native["final"])

        def test_malformed_continue_variants_refuse_without_losing_the_previous_edit(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                status, frames = send(runtime, body(selected["checkpoint_id"], continuing=False))
                self.assertEqual(status, 200)
                self.terminal(frames)
                for patch in ({"continue": False}, {"continue": 1}, {"update": {}},
                              {"update": None}, {"as_node": None}, {"graph": "__parent__"},
                              {"resume": "answer"}, {"checkpoint_ns": "child:task"}):
                    payload = body(selected["checkpoint_id"])
                    payload["resume"]["__omega_command__"].update(patch)
                    self.unchanged(runtime, root, payload)
                self.unchanged(runtime, root, body())  # An explicit SDK checkpoint is required.
                native = asyncio.run(oracle(root / "oracle.sqlite3", EDIT))
                status, frames = send(runtime, body(selected["checkpoint_id"]))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], native["final"])

        def test_capability_is_version_gated_and_advertised(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                entries = self.ready(runtime, ["chosen"])
                self.assertEqual(entries[0].get("stateEditContinue"), "idle-root-sdk-v1")
                agent = __import__("selected").agent
                hook = getattr(S.ADAPTER, "supports_state_edit_continue", None)
                self.assertTrue(callable(hook))
                self.assertIs(hook(agent), True)
                from importlib import metadata
                native_version = metadata.version
                for package in ("langgraph", "langgraph-checkpoint", "langgraph-checkpoint-sqlite"):
                    with patch.object(metadata, "version", side_effect=lambda name: "0.0.0" if name == package else native_version(name)):
                        self.assertIs(hook(agent), False)

    class UpdateContinueControls(Checks):
        def test_historical_replay_lists_every_simultaneous_interrupt(self):
            with S.project(parallel_source(), E.GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = E.request(runtime)
                self.assertEqual(status, 200)
                self.terminal(frames, "interrupt")
                selected = next(row for row in asyncio.run(history(root)) if row["next"] == ["first"])
                frames = asyncio.run(replay(root, selected["checkpoint_id"]))
                listed = self.terminal(frames, "interrupt")["value"]
                self.assertEqual(len(listed), 2)  # Several pauses replay like native; they are not refused.
                self.assertIsNone(asyncio.run(E.persisted(root))[1].get("interrupt-refused.json"))

        def test_cancel_before_continuation_checkpoint_preserves_intent_recovery(self):
            with S.project(holding_source(), E.GRAPHS) as root:
                native = asyncio.run(oracle(root / "native.sqlite3", EDIT))
                with S.child(root) as runtime:
                    selected = self.start(runtime, root)
                    # C122: the file-backed entry effect isn't part of the reducer checkpoint.
                    middle_before = E.counts(root)["middle"]
                    gate = root / "hold-middle"
                    gate.touch()
                    payload = body(selected["checkpoint_id"])
                    with ThreadPoolExecutor(max_workers=1) as pool:
                        pending = pool.submit(send, runtime, payload)
                        try:
                            self.assertTrue(wait_for_middle(root))
                            status, ack = runtime.request("POST", "threads/stable/runs/" + payload["runId"]
                                                          + "/cancel?action=interrupt&wait=true", {})
                            self.assertEqual((status, ack), (202, {"status": "requested"}))
                        finally:
                            gate.unlink(missing_ok=True)
                        status, frames = pending.result(timeout=15)
                        self.assertEqual(status, 200)
                        self.terminal(frames, "cancelled")
                    self.assertEqual(E.counts(root)["middle"], middle_before + 1)
                    edited_id = next(frame["checkpointId"] for frame in frames if frame["kind"] == "checkpoint")
                    head = asyncio.run(history(root))[0]
                    self.assertEqual(head["checkpoint_id"], edited_id)
                    self.assertEqual(head["next"], ["middle"])
                    _, markers = asyncio.run(E.persisted(root))
                    self.assertEqual(json.loads(markers["state-edit.json"]), ["stable", edited_id])
                    self.assertEqual(json.loads(markers["state-edit-intent.json"])[:2],
                                     ["stable", selected["checkpoint_id"]])
                # Simulate loss of the marker; the still-current edit's durable
                # BEFORE-commit intent must suffice, just as in the crash test.
                (E.scope(root) / "state-edit.json").unlink()
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = E.request(restarted, identity=True)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], native["final"])
                    self.assertEqual(E.counts(root)["middle"], middle_before + 2)

        def test_plain_update_state_still_writes_and_returns_without_nodes(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                native = asyncio.run(oracle(root / "oracle.sqlite3", EDIT))
                counts = E.counts(root)
                status, frames = send(runtime, body(selected["checkpoint_id"], continuing=False))
                self.assertEqual(status, 200)
                self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"])
                self.assertEqual(self.terminal(frames)["output"], native["edited"])
                self.assertEqual(E.counts(root), counts)

        def test_replay_unchanged(self):
            with S.project(E.SOURCE, E.GRAPHS) as root, S.child(root) as runtime:
                selected = self.start(runtime, root)
                status, initial = E.request(runtime, thread="other")
                self.assertEqual(status, 200)
                frames = asyncio.run(replay(root, selected["checkpoint_id"]))
                self.assertEqual(self.terminal(frames)["output"], self.terminal(initial)["output"])
                self.assertEqual(E.counts(root), {"first": 2, "middle": 3, "last": 3})

        def test_pending_interrupt_edit_is_refused_without_mutation(self):
            # Two origin-proven root pauses now take an edit (test_multi_edit_*); a set with one pause the
            # bridge cannot prove (a runtime child holding two) stays refused without mutation.
            with S.project(E.UNPROVEN_SET_SOURCE, E.GRAPHS) as root:
                asyncio.run(E.native_pending(root))
                selected = asyncio.run(history(root))[0]
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.unchanged(runtime, root, body(selected["checkpoint_id"], as_node="right", continuing=False),
                                   code="unsupported_interrupt")

    return UpdateContinue, UpdateContinueControls


def main():
    global E, S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    helper = Path(__file__).with_name("test_langgraph_state_edit.py")
    if hashlib.sha256(helper.read_bytes()).hexdigest() != STATE_EDIT_SHA256:
        raise RuntimeError("state_edit_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_continue_state_edit", helper)
    E = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(E)
    selection = helper.with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != E.SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_continue_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    E.S = S
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            transport = Path(args.fixture) / "tests/test_checkpoint_identity_transport.py"
            if S.digest(transport) != E.IDENTITY_TRANSPORT_SHA256:
                raise RuntimeError("checkpoint_transport_helper_binding_failed")
            spec = importlib.util.spec_from_file_location("_continue_identity_transport", transport)
            E.IDENTITY_TRANSPORT = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(E.IDENTITY_TRANSPORT)
            # The frozen identity reader predates cancellation. Extend only its
            # accepted wire-kind set, not the HTTP child, SDK or product behavior.
            E.IDENTITY_TRANSPORT.FRAMES = E.IDENTITY_TRANSPORT.FRAMES | {"cancelled"}
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-update-continue-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "test_sha256": S.digest(__file__), "state_edit_helper_sha256": STATE_EDIT_SHA256,
              "scope": "installed Python child; deterministic real SDK; no Studio/deployment claim",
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
        print("SETUP_ERROR update_continue_fixture", flush=True)
        raise SystemExit(2)
