"""Every native operation at a runtime-created subgraph pause works like LangGraph.

Each case runs native LangGraph on its own sqlite file (the oracle; the SDK graph is rebuilt and the
saver reopened for EVERY turn, never the adapter's classifiers) and the bridge child through the real Python
runtime, then compares terminal frames, values, `next`, node call counts and checkpoint counts. Interrupt
ids embed task ids, which differ between two databases, so the bridge's published/routed ids are checked
against a native reader of the PRODUCT database instead (as test_langgraph_runtime_child_interrupts.py does).
No models/external network. Cases R1-R7 of the task brief:

R1 resume+update, resume+goto, resume_map+goto (and update/goto alone) at a runtime-child pause.
R2 update_state (root, as_node and by checkpoint id) while the pause is pending, then answer.
R3 two parallel runtime pauses / runtime + root / runtime + declared; resume_map all or one by one.
R4 replay from the earliest root checkpoint, and historical resume of a runtime-paused thread.
R5 copy of a runtime-paused thread, then answer the copy and the source.
R6 native history of the runtime namespace equals graph.aget_state_history for that namespace.
R7 the proof does not depend on the installed SDK versions (importlib.metadata.version patched).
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
import secrets
import sqlite3
import sys
from unittest import mock

HERE = Path(__file__).resolve().parent
import _pg_reads as P  # noqa: E402
_spec = importlib.util.spec_from_file_location("_rci_base", HERE / "test_langgraph_runtime_child_interrupts.py")
B = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = B
_spec.loader.exec_module(B)
S = None
ANSWER, GRAPHS = B.ANSWER, B.GRAPHS

PARALLEL_HEADER = '''from operator import add
from pathlib import Path
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

def newest(left, right):
    return right

class State(TypedDict, total=False):
    total: Annotated[int, newest]
    steps: Annotated[list, add]

def count(name):
    with Path(__file__).with_name(name).open("a") as counter:
        counter.write("x")

def single(name, node):
    builder = StateGraph(State)
    builder.add_node(name, node)
    builder.add_edge(START, name)
    builder.add_edge(name, END)
    return builder.compile()

def child_graph(tag):
    def node(state):
        answer = interrupt({"at": tag})
        return {"steps": [answer]}
    return single("leaf", node)

def runtime_host(tag):
    async def host(state, config):
        return await child_graph(tag).ainvoke(state, config)
    return host

def root_node(tag):
    def node(state):
        answer = interrupt({"at": tag})
        return {"steps": [answer]}
    return node
'''


def parallel_source(kind):
    """left: runtime child; right: runtime child | root interrupt | declared subgraph."""
    right = {"parallel": 'runtime_host("right")', "root": 'root_node("right")', "declared": "child_graph(\"right\")"}[kind]
    return PARALLEL_HEADER + f'''
builder = StateGraph(State)
builder.add_node("left", runtime_host("left"))
builder.add_node("right", {right})
for name in ("left", "right"):
    builder.add_edge(START, name)
    builder.add_edge(name, END)
agent = builder.compile()
'''


def active_pauses(snapshot):
    pauses = [pause for task in snapshot.tasks if task.interrupts and getattr(task, "result", None) is None
              for pause in task.interrupts]
    return sorted(pauses, key=lambda pause: json.dumps(pause.value, sort_keys=True))


def checkpoint_rows(database, thread="stable"):
    if P.is_pg() and P.target(database) is not None:
        return len(P.thread_checkpoint_rows(database, thread))
    with contextlib.closing(sqlite3.connect(database)) as connection:
        return connection.execute("SELECT count(*) FROM checkpoints").fetchone()[0]


def earliest(database, thread):
    if P.is_pg() and P.target(database) is not None:
        return min(row["checkpoint_id"] for row in P.thread_checkpoint_rows(database, thread) if row["checkpoint_ns"] == "")
    with contextlib.closing(sqlite3.connect(database)) as connection:
        return connection.execute("SELECT checkpoint_id FROM checkpoints WHERE thread_id=? AND checkpoint_ns='' "
                                  "ORDER BY checkpoint_id LIMIT 1", (thread,)).fetchone()[0]


def command_fields(fields, pauses, head=None):
    """Resolve symbolic fields: resume_map 'ALL' / [indexes] over the sorted active pauses."""
    fields = dict(fields)
    if "resume_map" in fields:
        chosen = pauses if fields["resume_map"] == "ALL" else [pauses[index] for index in fields["resume_map"]]
        fields["resume_map"] = {pause.id if hasattr(pause, "id") else pause["id"]: ANSWER for pause in chosen}
    if fields.get("checkpoint_id") == "HEAD":
        fields["checkpoint_id"] = head
    return fields


async def native_session(database, steps, *, make_graph, calls, thread="native-runtime"):
    """Independent SDK run of `steps`, then plain answers until final. One row per executed step."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    rows, config = [], {"configurable": {"thread_id": thread}}
    queue = list(steps)
    while queue:
        step = queue.pop(0)
        async with P.checkpoint_saver(database) as saver:
            graph = make_graph(saver)
            before = await graph.aget_state(config, subgraphs=True)
            pauses = active_pauses(before)
            head = before.config["configurable"].get("checkpoint_id") if before.created_at else None
            kind, terminal = step["kind"], None
            if kind == "start":
                await graph.ainvoke(B.S.INPUT, config, durability="sync")
            elif kind == "cmd":
                fields = command_fields(step["fields"], pauses, head)
                resume = fields.pop("resume_map", None) or fields.pop("resume", None)
                await graph.ainvoke(Command(**({"resume": resume} if resume is not None else {}), **fields),
                                    config, durability="sync")
            elif kind == "edit":
                fields = command_fields(step["fields"], pauses, head)
                target = {"configurable": {**config["configurable"], "checkpoint_ns": "", **(
                    {"checkpoint_id": fields["checkpoint_id"]} if "checkpoint_id" in fields else {})}}
                edited = await graph.aupdate_state(target, fields["update"], as_node=fields.get("as_node"))
                terminal = {"kind": "final", "output": (await graph.aget_state(edited)).values}
            elif kind == "replay":
                target = {"configurable": {**config["configurable"], "checkpoint_id": earliest(database, thread)}}
                await graph.ainvoke(None, target, durability="sync")
            snapshot = await graph.aget_state(config, subgraphs=True)
            pending = active_pauses(snapshot)
            if terminal is None:
                terminal = ({"kind": "interrupt", "value": pending[0].value if len(pending) == 1
                             else sorted([pause.value for pause in pending], key=lambda v: json.dumps(v, sort_keys=True))}
                            if pending else {"kind": "final", "output": snapshot.values})
            rows.append({"step": step, "terminal": terminal, "next": list(snapshot.next), "values": snapshot.values,
                         "pending": len(pending),
                         "calls": {name: calls.count(name) for name in B.COUNT_NAMES},
                         "checkpoints": checkpoint_rows(database)})
        if rows[-1]["pending"] and not queue:
            queue.append({"kind": "cmd", "fields": {"resume_map": "ALL"}})
        if len(rows) > 12:
            raise RuntimeError("native_session_did_not_finish")
    return rows


def post_json(runtime, endpoint, body):
    """Copy and history answer plain JSON, which the shared SSE-only request() helper refuses."""
    import http.client

    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def cases():
    class Native(S.Assertions):
        def turn(self, runtime, resume, kind, *, thread="stable"):
            status, frames = S.request(runtime, "chosen", thread=thread, resume=resume)
            self.assertEqual(status, 200)
            self.assertEqual(frames[-1]["kind"], kind, (frames[-1], resume))
            terminal = self.terminal(frames, kind)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return terminal

        def replay(self, runtime, root, kind):
            status, frames = runtime.request("POST", "threads/stable/replay", {
                "entryId": "chosen", "runId": "replay-" + secrets.token_hex(8),
                "checkpointId": earliest(B.scope(root) / "checkpoints.sqlite3", "stable"),
                "traceparent": "", "contentLane": True})
            self.assertEqual(status, 200)
            return self.terminal(frames, kind)

        def product(self, root):
            snapshot, saved = asyncio.run(B.native_product_snapshot(root))
            return snapshot, saved

        def drive(self, root, runtime, steps, rows, *, count_check=True):
            """Run the oracle's executed steps against the bridge child; compare row by row."""
            with contextlib.ExitStack() as stack:
                for index, row in enumerate(rows):
                    step, kind = row["step"], row["terminal"]["kind"]
                    snapshot, _ = self.product(root) if index else (None, None)
                    pauses = active_pauses(snapshot) if snapshot is not None else []
                    head = (snapshot.config["configurable"].get("checkpoint_id") if snapshot is not None else None)
                    if step["kind"] == "start":
                        terminal = self.turn(runtime, None, kind)
                    elif step["kind"] == "cmd":
                        fields = command_fields(step["fields"], pauses, head)
                        resume = {"__omega_command__": fields} if set(fields) != {"resume"} else fields["resume"]
                        terminal = self.turn(runtime, resume, kind)
                    elif step["kind"] == "edit":
                        fields = command_fields(step["fields"], pauses, head)
                        terminal = self.turn(runtime, {"__omega_command__": fields}, kind)
                    else:
                        terminal = self.replay(runtime, root, kind)
                    self.compare(root, row, terminal, count_check)

        def compare(self, root, row, terminal, count_check=True):
            self.assertEqual(self.normalize(terminal), self.normalize(row["terminal"]), row["step"])
            snapshot, _ = self.product(root)
            self.assertEqual(snapshot.values, row["values"], row["step"])
            self.assertEqual(list(snapshot.next), row["next"], row["step"])
            pauses = active_pauses(snapshot)
            self.assertEqual(len(pauses), row["pending"], row["step"])
            if row["step"]["kind"] == "replay" and len(pauses) > 1:
                # These persisted SDK IDs are also the ones the next resume_map sends.
                self.assertCountEqual(terminal["value"], [{"id": pause.id, "value": pause.value} for pause in pauses])
            self.assertEqual(checkpoint_rows(B.scope(root) / "checkpoints.sqlite3"), row["checkpoints"], row["step"])
            if count_check:
                self.assertEqual(B.counts(root), row["calls"], row["step"])
            self.assertFalse((B.scope(root) / "interrupt-refused.json").exists())

        @staticmethod
        def normalize(terminal):
            """Multi-pause frames carry [{id, value}]; ids are database-specific, values are compared."""
            value = terminal.get("value")
            if terminal["kind"] == "interrupt" and isinstance(value, list) and value and isinstance(value[0], dict) \
                    and set(value[0]) == {"id", "value"}:
                value = sorted([item["value"] for item in value], key=lambda v: json.dumps(v, sort_keys=True))
            return {**terminal, **({"value": value} if "value" in terminal else {})}

        def scenario(self, steps, *, text=None, **options):
            """Oracle (own sqlite) vs bridge child on the same project; real Python runtime."""
            builder = text is None
            text = text or B.source(**options)
            with S.project(text, GRAPHS) as root:
                calls = []
                if builder:
                    make = lambda saver: B.native_builder(calls, **options).compile(checkpointer=saver)
                else:
                    module = {"__file__": str(root / "oracle-counter.py"), "__name__": "oracle"}
                    exec(compile(text, "oracle-source", "exec", dont_inherit=True), module)
                    make = lambda saver: module["agent"].copy(update={"checkpointer": saver, "channels": dict(module["agent"].channels)})
                rows = asyncio.run(native_session(root / "oracle.sqlite3", steps, make_graph=make, calls=calls))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.drive(root, runtime, steps, rows, count_check=builder)
                return rows

    class R1CommandAtRuntimePause(Native):
        START = {"kind": "start"}

        def test_resume_and_update(self):
            self.scenario([self.START, {"kind": "cmd", "fields": {"resume": ANSWER, "update": {"total": 99}}}])

        def test_resume_and_goto(self):
            self.scenario([self.START, {"kind": "cmd", "fields": {"resume": ANSWER, "goto": "host"}}])

        def test_resume_map_and_goto(self):
            self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": "ALL", "goto": "host"}}])

        def test_resume_map_and_update_and_goto(self):
            self.scenario([self.START, {"kind": "cmd", "fields": {
                "resume_map": "ALL", "update": {"total": 7}, "goto": "host"}}])

        def test_update_alone_and_goto_alone(self):
            self.scenario([self.START, {"kind": "cmd", "fields": {"update": {"total": 99}}}])
            self.scenario([self.START, {"kind": "cmd", "fields": {"goto": "host"}}])

        def test_command_at_runtime_pause_depth_two_and_declared(self):
            for options in ({"depth": 2}, {"declared": True}):
                self.scenario([self.START, {"kind": "cmd", "fields": {"resume": ANSWER, "update": {"total": 5}}}],
                              **options)

    class R2StateEditAtRuntimePause(Native):
        START = {"kind": "start"}

        def test_update_state_as_node_then_answer(self):
            self.scenario([self.START, {"kind": "edit", "fields": {"update": {"total": 99}, "as_node": "host"}}])

        def test_update_state_at_head_checkpoint_then_answer(self):
            self.scenario([self.START, {"kind": "edit", "fields": {"update": {"total": 99}, "checkpoint_id": "HEAD"}}])

        def test_update_state_without_node_then_answer(self):
            self.scenario([self.START, {"kind": "edit", "fields": {"update": {"steps": ["edited"]}, "as_node": "host"}}],
                          depth=2)

        def test_invalid_edit_leaves_pause_answerable_and_bytes_identical(self):
            with S.project(B.source(), GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(B.native_oracle(root / "oracle.sqlite3"))
                self.assertEqual(self.turn(runtime, None, "interrupt"), oracle[0]["terminal"])
                before, before_counts = B.persisted(root), B.counts(root)
                for fields, code in (({"update": {"nope": 1}, "as_node": "host"}, "invalid_state_update"),
                                     ({"update": {"total": 1}, "as_node": "missing"}, "unknown_state_node")):
                    self.assertEqual(self.turn(runtime, {"__omega_command__": fields}, "error")["code"], code)
                    self.assertEqual(B.persisted(root), before)
                    self.assertEqual(B.counts(root), before_counts)
                    self.assertFalse((B.scope(root) / "interrupt-refused.json").exists())
                self.assertEqual(self.turn(runtime, {"__omega_command__": {"resume_map": {
                    self.native_id(root): ANSWER}}}, "final"), oracle[-1]["terminal"])

        def native_id(self, root):
            snapshot, _ = self.product(root)
            return active_pauses(snapshot)[0].id

    class R3SimultaneousPauses(Native):
        START = {"kind": "start"}

        def test_two_parallel_runtime_pauses_resume_map_all(self):
            rows = self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": "ALL"}}], text=parallel_source("parallel"))
            self.assertEqual(rows[0]["pending"], 2)

        def test_two_parallel_runtime_pauses_one_by_one(self):
            rows = self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": [0]}},
                                  {"kind": "cmd", "fields": {"resume_map": "ALL"}}], text=parallel_source("parallel"))
            self.assertEqual([row["pending"] for row in rows], [2, 1, 0])

        def test_runtime_pause_mixed_with_root_pause(self):
            rows = self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": "ALL"}}], text=parallel_source("root"))
            self.assertEqual(rows[0]["pending"], 2)

        def test_runtime_pause_mixed_with_root_pause_one_by_one(self):
            rows = self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": [1]}},
                                  {"kind": "cmd", "fields": {"resume_map": "ALL"}}], text=parallel_source("root"))
            self.assertEqual(rows[0]["pending"], 2)

        def test_runtime_pause_mixed_with_declared_pause(self):
            rows = self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": "ALL"}}], text=parallel_source("declared"))
            self.assertEqual(rows[0]["pending"], 2)

        def test_runtime_pause_mixed_with_declared_pause_one_by_one(self):
            rows = self.scenario([self.START, {"kind": "cmd", "fields": {"resume_map": [0]}},
                                  {"kind": "cmd", "fields": {"resume_map": "ALL"}}], text=parallel_source("declared"))
            self.assertEqual(rows[0]["pending"], 2)

    class R4ReplayAndHistoricalResume(Native):
        START = {"kind": "start"}

        def test_replay_from_earliest_root_checkpoint(self):
            self.scenario([self.START, {"kind": "replay"}])

        def test_replay_of_depth_two_and_repeated_calls(self):
            self.scenario([self.START, {"kind": "replay"}], depth=2)
            self.scenario([self.START, {"kind": "replay"}], repeat=True)

        def test_historical_resume_after_replay_answers_the_replayed_pause(self):
            self.scenario([self.START, {"kind": "replay"}, {"kind": "cmd", "fields": {"resume": ANSWER}}])

        def test_C196_replay_publishes_and_resumes_mixed_native_pause_ids(self):
            for other in ("root", "declared"):
                with self.subTest(other=other):
                    started, replayed, resumed = self.scenario(
                        [self.START, {"kind": "replay"}, {"kind": "cmd", "fields": {"resume_map": "ALL"}}],
                        text=parallel_source(other))
                    self.assertEqual([row["pending"] for row in (started, replayed, resumed)], [2, 2, 0])
                    self.assertEqual(replayed["terminal"], {
                        "kind": "interrupt", "value": [{"at": "left"}, {"at": "right"}]})
                    self.assertEqual(resumed["terminal"]["kind"], "final")

    class R5CopyOfRuntimePausedThread(Native):
        def test_copy_then_answer_copy_and_source(self):
            with S.project(B.source(), GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(B.native_oracle(root / "oracle.sqlite3"))
                self.assertEqual(self.turn(runtime, None, "interrupt"), oracle[0]["terminal"])
                before, before_counts = B.persisted(root), B.counts(root)
                status, body = post_json(runtime, "threads/stable/copy",
                                               {"entryId": "chosen", "targetThreadId": "copied"})
                self.assertEqual(status, 200, body)
                self.assertEqual(B.persisted(root), before, "copy_changed_source_bytes")
                self.assertEqual(B.counts(root), before_counts)
                self.assertFalse((B.scope(root) / "interrupt-refused.json").exists())
                self.assertEqual(self.turn(runtime, ANSWER, "final", thread="copied"), oracle[-1]["terminal"])
                self.assertEqual(B.persisted(root), before, "answering_the_copy_changed_the_source")
                self.assertEqual(self.turn(runtime, ANSWER, "final"), oracle[-1]["terminal"])

        def test_copy_of_a_copy_and_depth_two(self):
            with S.project(B.source(depth=2), GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(B.native_oracle(root / "oracle.sqlite3", depth=2))
                self.assertEqual(self.turn(runtime, None, "interrupt"), oracle[0]["terminal"])
                for source, target in (("stable", "one"), ("one", "two")):
                    status, body = post_json(runtime, f"threads/{source}/copy",
                                                   {"entryId": "chosen", "targetThreadId": target})
                    self.assertEqual(status, 200, body)
                self.assertEqual(self.turn(runtime, ANSWER, "final", thread="two"), oracle[-1]["terminal"])

        def test_copy_of_corrupted_runtime_pause_refused_and_publishes_nothing(self):
            for mutation in ("writer", "leaf", "extra-writer"):
                with S.project(B.source(), GRAPHS) as root:
                    asyncio.run(B.native_seed(root))
                    B.corrupt(root, mutation)
                    before, before_counts = B.persisted(root), B.counts(root)
                    target = root / "copy-refused"
                    target.mkdir(mode=0o700)
                    graph = importlib.import_module("selected").agent
                    with self.assertRaises(ValueError):
                        S.ADAPTER.copy_thread(graph, source_thread_id="stable", target_thread_id="copy-refused",
                                              source_data_dir=str(B.scope(root)), target_data_dir=str(target))
                    self.assertEqual(tuple(target.iterdir()), (), "failed_copy_published_target_files")
                    self.assertEqual(B.persisted(root), before)
                    self.assertEqual(B.counts(root), before_counts)

    class R8CopyOfSimultaneousPauses(Native):
        """Copy accepts every pause set the live path proves and publishes (root/declared/runtime mixes)."""
        STEPS = [{"kind": "start"}, {"kind": "cmd", "fields": {"resume_map": "ALL"}}]

        def exercise(self, kind, *, partial=False):
            text = parallel_source(kind)
            with S.project(text, GRAPHS) as root:
                module = {"__file__": str(root / "oracle-counter.py"), "__name__": "oracle"}
                exec(compile(text, "oracle-source", "exec", dont_inherit=True), module)
                make = lambda saver: module["agent"].copy(update={"checkpointer": saver, "channels": dict(module["agent"].channels)})
                rows = asyncio.run(native_session(root / "oracle.sqlite3", self.STEPS, make_graph=make, calls=[]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.normalize(self.turn(runtime, None, "interrupt")), self.normalize(rows[0]["terminal"]))
                    before = B.persisted(root)
                    status, body = post_json(runtime, "threads/stable/copy", {"entryId": "chosen", "targetThreadId": "copied"})
                    self.assertEqual(status, 200, body)
                    self.assertEqual(B.persisted(root), before, "copy_changed_source_bytes")
                    self.assertFalse((B.scope(root) / "interrupt-refused.json").exists())
                    snapshot, _ = self.product(root)
                    fields = command_fields({"resume_map": "ALL"}, active_pauses(snapshot))
                    final = self.turn(runtime, {"__omega_command__": fields}, "final", thread="copied")
                    self.assertEqual(self.normalize(final), self.normalize(rows[1]["terminal"]))
                    # The source is untouched by answering the copy, and answers to the same final output.
                    self.assertEqual(self.normalize(self.turn(runtime, {"__omega_command__": fields}, "final")),
                                     self.normalize(rows[1]["terminal"]))

        def test_copy_of_root_and_runtime_pauses_then_answer_by_id(self):
            self.exercise("root")

        def test_copy_of_declared_and_runtime_pauses_then_answer_by_id(self):
            self.exercise("declared")

        def test_copy_of_two_runtime_pauses_then_answer_by_id(self):
            self.exercise("parallel")

        def test_copy_of_an_unproven_pause_set_is_still_refused_and_publishes_nothing(self):
            # extra-writer on a declared child is not a runtime-proof property, so it is only exercised
            # where the corrupted namespace is a runtime child.
            for kind, mutations in (("root", ("writer", "leaf", "extra-writer")), ("declared", ("writer", "leaf")),
                                    ("parallel", ("writer", "leaf", "extra-writer"))):
                for mutation in mutations:
                    with S.project(parallel_source(kind), GRAPHS) as root:
                        with S.child(root) as runtime:
                            self.ready(runtime, ["chosen"])
                            self.turn(runtime, None, "interrupt")
                        B.corrupt(root, mutation)
                        before, before_counts = B.persisted(root), B.counts(root)
                        target = root / "copy-refused"
                        target.mkdir(mode=0o700)
                        graph = importlib.import_module("selected").agent
                        with self.assertRaises(ValueError, msg=kind + mutation):
                            S.ADAPTER.copy_thread(graph, source_thread_id="stable", target_thread_id="copy-refused",
                                                  source_data_dir=str(B.scope(root)), target_data_dir=str(target))
                        self.assertEqual(tuple(target.iterdir()), (), "failed_copy_published_target_files")
                        self.assertEqual(B.persisted(root), before)
                        self.assertEqual(B.counts(root), before_counts)

    class R6History(Native):
        def history(self, runtime, namespace):
            status, body = post_json(runtime, "threads/stable/history", {
                "entryId": "chosen", "limit": 20, "checkpoint_ns": namespace})
            return status, body

        def test_runtime_namespace_history_equals_native_state_history(self):
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

            for options in ({}, {"depth": 2}, {"repeat": True}):
                with S.project(B.source(**options), GRAPHS) as root, S.child(root) as runtime:
                    self.assertEqual(self.turn(runtime, None, "interrupt")["kind"], "interrupt")
                    if P.is_pg():
                        namespaces = sorted({row["checkpoint_ns"] for row in P.thread_checkpoint_rows(B.scope(root) / "checkpoints.sqlite3", "stable")
                                             if row["checkpoint_ns"] != ""})
                    else:
                        with contextlib.closing(sqlite3.connect(B.scope(root) / "checkpoints.sqlite3")) as connection:
                            namespaces = [row[0] for row in connection.execute(
                                "SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE checkpoint_ns != '' "
                                "ORDER BY checkpoint_ns")]
                    self.assertTrue(namespaces)
                    before = B.persisted(root)
                    for namespace in namespaces:
                        async def native():
                            graph = importlib.import_module("selected").agent
                            async with P.checkpoint_saver(B.scope(root) / "checkpoints.sqlite3") as saver:
                                graph = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
                                config = {"configurable": {"thread_id": "stable", "checkpoint_ns": namespace}}
                                return [S.ADAPTER._native_snapshot(state, namespace)
                                        async for state in graph.aget_state_history(config, limit=20)]
                        expected = asyncio.run(native())
                        self.assertTrue(expected)
                        status, body = self.history(runtime, namespace)
                        self.assertEqual(status, 200, (namespace, body))
                        self.assertEqual(body["checkpoints"], json.loads(json.dumps(expected)), namespace)
                    self.assertEqual(B.persisted(root), before)

        def test_unknown_or_foreign_namespace_history_still_refused(self):
            with S.project(B.source(), GRAPHS) as root, S.child(root) as runtime:
                self.assertEqual(self.turn(runtime, None, "interrupt")["kind"], "interrupt")
                before = B.persisted(root)
                for namespace in ("host:not-a-task", "nothing:foreign|leaf:foreign"):
                    self.assertNotEqual(self.history(runtime, namespace)[0], 200, namespace)
                self.assertEqual(B.persisted(root), before)

    class R7AnyVersion(Native):
        def test_runtime_pause_admitted_under_other_langgraph_versions(self):
            import importlib.metadata as metadata

            real = metadata.version
            pins = {"langgraph", "langgraph-checkpoint", "langgraph-checkpoint-sqlite"}

            def other(name):
                return "99.0.0" if name in pins else real(name)

            for options in ({}, {"depth": 2}, {"repeat": True}):
                with S.project(B.source(**options), GRAPHS) as root:
                    asyncio.run(B.native_seed(root))
                    before, before_counts = B.persisted(root), B.counts(root)
                    with mock.patch.object(metadata, "version", other):
                        self.assertEqual(metadata.version("langgraph"), "99.0.0")
                        _, _, admitted = asyncio.run(B.native_product_snapshot(root, prove=True))
                    self.assertEqual(len(admitted), 1, "runtime pause refused under another SDK version")
                    self.assertEqual(B.persisted(root), before)
                    self.assertEqual(B.counts(root), before_counts)

        def test_inconsistent_shape_still_refuses_under_other_versions(self):
            import importlib.metadata as metadata

            real = metadata.version
            for mutation in ("writer", "leaf", "extra-writer", "path", "schedule"):
                with S.project(B.source(), GRAPHS) as root:
                    asyncio.run(B.native_seed(root))
                    B.corrupt(root, mutation)
                    with mock.patch.object(metadata, "version", lambda name: "99.0.0" if name.startswith("langgraph") else real(name)):
                        _, _, admitted = asyncio.run(B.native_product_snapshot(root, prove=True))
                    self.assertEqual(admitted, (), mutation)

    return (R1CommandAtRuntimePause, R2StateEditAtRuntimePause, R3SimultaneousPauses, R4ReplayAndHistoricalResume,
            R5CopyOfRuntimePausedThread, R8CopyOfSimultaneousPauses, R6History, R7AnyVersion)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--only", default="", help="comma separated substrings of case ids")
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    if hashlib.sha256(selection.read_bytes()).hexdigest() != B.SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_runtime_child_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    B.S = S
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    only = [part for part in args.only.split(",") if part]
    if only:
        selected = [(cls, name) for cls, name in selected if any(part in cls.__name__ + "." + name for part in only)]
    debug = os.environ.get("RCN_DEBUG") == "1"

    class Result(S.Result):
        # RCN_DEBUG=1 keeps the failure text locally (the shared Result deliberately scrubs it).
        def addFailure(self, test, error):
            super().addFailure(test, error)
            if debug:
                self.rows[-1]["reason"] = self._exc_info_to_string(error, test)[-1800:].replace("\n", " | ")

        def addError(self, test, error):
            super().addError(test, error)
            if debug:
                self.rows[-1]["reason"] = self._exc_info_to_string(error, test)[-1800:].replace("\n", " | ")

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
    for row in result.rows:
        print(row["status"] + " " + row["id"] + (" :: " + str(row["reason"])[:2000] if debug and row["status"] != "PASS" else ""), flush=True)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-runtime-child-native/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__),
              "scope": "installed Python child and independent pinned SDK oracle; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR runtime_child_native_fixture", flush=True)
        raise SystemExit(2)
