"""Cloud-only Functional API parity tests; real SDK/SQLite/runtime child, no model.

Use the same explicit product bindings and --fixture as test_langgraph_selection.py.
The new deterministic programs live outside the byte-pinned upstream fixture.
No SDK imports or test cases execute on import. This is not deployment proof.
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
import secrets
import sys
from types import ModuleType

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
SOURCE = None
ANSWER = {"approved": True}


def post(runtime, endpoint, body):
    """POST that accepts checkpoint frames (the frozen RuntimeChild reader predates them) and bounded JSON."""
    import http.client

    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=60)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body, allow_nan=False).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if not response.getheader("Content-Type", "").startswith("text/event-stream"):
            return response.status, json.loads(response.read(1048577) or b"null")
        frames, event, data = [], None, []
        for raw in response:
            line = raw.decode("utf-8").rstrip("\r\n")
            if not line:
                if data:
                    frames.append({"kind": event, **json.loads("\n".join(data))})
                event, data = None, []
            elif line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
        return response.status, frames
    finally:
        connection.close()


def request(runtime, value, *, entry="chosen", resume=None, thread="stable", **options):
    return post(runtime, "runs", {
        "runId": "functional-" + secrets.token_hex(12), "entryId": entry,
        "threadId": thread, "input": value, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": False, **options,
    })


def opened(path, native=False):
    """Saver over the bridge database at `path` (SQLite file, or the deployment's Postgres schema in PG mode).
    native=True is a private oracle database: always SQLite."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    return P.saver(path) if P.is_pg() and not native else AsyncSqliteSaver.from_conn_string(str(path))


async def pending_ids(database, thread, native=False):
    async with opened(database, native) as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": thread}})
        if saved is None:
            raise AssertionError("native_checkpoint_missing")
        return sorted({pause.id for _, channel, pauses in saved.pending_writes or ()
                       if channel == "__interrupt__" for pause in pauses})


async def proven_ids(path, graph, thread="stable"):
    """List adapter-proven IDs and compare them to independent native DB rows."""
    if not hasattr(S.ADAPTER, "_functional_task_names"):
        raise AssertionError("native_origin_recovery_unavailable")
    async with opened(path) as saver:
        scoped = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        snapshot = await scoped.aget_state({"configurable": {"thread_id": thread}}, subgraphs=True)
        tasks = await S.ADAPTER._functional_interrupt_tasks(snapshot, saver, graph)
        return sorted(pause.id for task in tasks for pause in task.interrupts)


def database(root):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    return root.joinpath(".data", *parts, "checkpoints.sqlite3")


async def checkpoint_id(database, thread="stable"):
    async with opened(database) as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": thread}})
        if saved is None:
            raise AssertionError("native_checkpoint_missing")
        return saved.config["configurable"]["checkpoint_id"]


async def native_turn(root, export, value, *, resume=None, by_id=False, source=None):
    """Same program, decorated WITH an SDK saver; no registry/adapter/copy helper.

    Reopen both module and saver for every turn, so the oracle has no live task
    cache or Python state to carry a completed task across the simulated restart.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    root.mkdir(exist_ok=True)
    program = SOURCE if source is None else source
    source = root / "functional_oracle.py"
    source.write_text(program.replace("@entrypoint()", "@entrypoint(checkpointer=_oracle_saver)"))
    path = root / "oracle.sqlite3"
    if by_id:
        ids = await pending_ids(path, "oracle", True)
        if len(ids) != 1:
            raise RuntimeError("native_single_task_interrupt_unavailable")
        resume = {ids[0]: resume}
    name = "_functional_native_oracle"
    previous = sys.modules.pop(name, None)
    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        spec = importlib.util.spec_from_file_location(name, source)
        module = importlib.util.module_from_spec(spec)
        module._oracle_saver = saver
        sys.modules[name] = module
        try:
            spec.loader.exec_module(module)
            graph = vars(module)[export]
            return await graph.ainvoke(Command(resume=resume) if resume is not None else value,
                                       {"configurable": {"thread_id": "oracle"}}, durability="sync")
        finally:
            sys.modules.pop(name, None)
            if previous is not None:
                sys.modules[name] = previous


async def copy_thread_to_sqlite(source, thread, destination):
    """PG mode twin of the sqlite backup: copy every checkpoint (all namespaces) and pending write of `thread`
    from the bridge's Postgres schema into a private SQLite saver through the SDK savers only."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with P.saver(source) as origin:
        tuples = [item async for item in origin.alist({"configurable": {"thread_id": thread}})]
    async with AsyncSqliteSaver.from_conn_string(str(destination)) as target:
        for item in reversed(tuples):
            configurable = item.config["configurable"]
            parent = item.parent_config["configurable"]["checkpoint_id"] if item.parent_config else None
            base = {"thread_id": thread, "checkpoint_ns": configurable["checkpoint_ns"]}
            await target.aput({"configurable": {**base, **({"checkpoint_id": parent} if parent else {})}},
                              item.checkpoint, item.metadata, {})
            by_task = {}
            for task_id, channel, value in item.pending_writes or ():
                by_task.setdefault(task_id, []).append((channel, value))
            for task_id, writes in by_task.items():
                await target.aput_writes({"configurable": {**base, "checkpoint_id": configurable["checkpoint_id"]}},
                                         writes, task_id)


async def native_view(source_db, export, thread="stable", *, copy_to=None, replay=None, edit=None):
    """Independent native oracle over a bridge database: the SAME program decorated WITH an SDK saver.

    Nothing here calls the registry, adapter or copy helper. With copy_to the bridge database is
    snapshotted first (sqlite backup API), so a native replay/edit never touches the bridge's bytes.
    """
    import shutil
    import sqlite3
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    path = source_db
    if copy_to is not None:
        copy_to.mkdir(exist_ok=True)
        path = copy_to / "oracle-copy.sqlite3"
        if P.is_pg():
            await copy_thread_to_sqlite(source_db, thread, path)
        else:
            source, target = sqlite3.connect(source_db), sqlite3.connect(path)
            with target:
                source.backup(target)
            source.close()
            target.close()
    root = Path(path).parent
    source_file = root / "functional_native_view.py"
    source_file.write_text(SOURCE.replace("@entrypoint()", "@entrypoint(checkpointer=_oracle_saver)"))
    name = "_functional_native_view"
    previous = sys.modules.pop(name, None)
    config = {"configurable": {"thread_id": thread, "checkpoint_ns": ""}}
    async with (P.saver(path) if P.is_pg() and copy_to is None else AsyncSqliteSaver.from_conn_string(str(path))) as saver:
        spec = importlib.util.spec_from_file_location(name, source_file)
        module = importlib.util.module_from_spec(spec)
        module._oracle_saver = saver
        sys.modules[name] = module
        try:
            spec.loader.exec_module(module)
            graph = vars(module)[export]
            history = [{"checkpoint_id": item.config["configurable"]["checkpoint_id"],
                        "parent_checkpoint_id": (item.parent_config["configurable"]["checkpoint_id"]
                                                 if item.parent_config else None),
                        "checkpoint_ns": "", "next": list(item.next), "values": item.values}
                       async for item in graph.aget_state_history(config)]
            result = None
            if replay is not None:
                result = await graph.ainvoke(None, {"configurable": {**config["configurable"], "checkpoint_id": replay}},
                                             durability="sync")
            if edit is not None:
                edited = await graph.aupdate_state({"configurable": {**config["configurable"],
                                                                     "checkpoint_id": edit[0]}}, edit[1])
                result = await graph.ainvoke(None, edited, durability="sync")
            return history, result
        finally:
            sys.modules.pop(name, None)
            if previous is not None:
                sys.modules[name] = previous


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def cases():
    class FunctionalEntries(S.Assertions):
        def history(self, runtime, thread="stable", limit=50):
            status, payload = post(runtime, "threads/%s/history" % thread, {"entryId": "chosen", "limit": limit})
            self.assertEqual(status, 200)
            return payload["checkpoints"]

        def three_turns(self, runtime):
            for number, expected in ((1, {"input": 1, "previous": None, "sum": 1}),
                                     (2, {"input": 2, "previous": 1, "sum": 3}),
                                     (3, {"input": 3, "previous": 3, "sum": 6})):
                self.run_value(runtime, number, expected)

        def test_history_matches_native_aget_state_history(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                entry = self.ready(runtime, ["chosen"])[0]
                self.assertIn("checkpointReplay", entry)
                self.assertIn("threadCopy", entry)
                self.three_turns(runtime)
                bridge = self.history(runtime)
                native, _ = asyncio.run(native_view(database(root), "memory"))
                self.assertEqual(len(native), 6)
                self.assertEqual(canonical(bridge), canonical(native))

        def test_replay_from_second_turn_matches_native_and_keeps_head(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.three_turns(runtime)
                before = self.history(runtime)
                # The second turn's input checkpoint: next is the entrypoint, values are the first turn's.
                target = [item for item in before if item["next"] == ["memory"]][1]
                _, expected = asyncio.run(native_view(database(root), "memory", copy_to=root / "oracle", replay=target["checkpoint_id"]))
                self.assertEqual(expected, {"input": 2, "previous": 1, "sum": 3})
                status, frames = post(runtime, "threads/stable/replay", {
                    "entryId": "chosen", "runId": "replay-" + secrets.token_hex(8), "checkpointId": target["checkpoint_id"],
                    "traceparent": "", "contentLane": False, "checkpointIdentity": True})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected})
                self.assertTrue(any(frame["kind"] == "checkpoint" for frame in frames))
                after = self.history(runtime)
                # Every checkpoint that existed before replay is still present, unchanged and in order.
                self.assertEqual(canonical(after[-len(before):]), canonical(before))
                self.assertGreater(len(after), len(before))

        def test_value_edit_and_continue_match_native(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.three_turns(runtime)
                head = self.history(runtime)[0]["checkpoint_id"]
                payload = {"input": 3, "previous": 3, "sum": 99}
                _, expected = asyncio.run(native_view(database(root), "memory", copy_to=root / "oracle", edit=(head, payload)))
                status, frames = request(runtime, None, resume={"__omega_command__": {
                    "update": payload, "checkpoint_id": head, "continue": True}}, checkpointIdentity=True)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected})
                edited = [item for item in self.history(runtime) if item["values"] == payload]
                self.assertTrue(edited)
                # A plain value edit (no continue) answers with the edited value, as aupdate_state does.
                status, frames = request(runtime, None, resume={"__omega_command__": {"update": 7, "as_node": "memory"}})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": 7})
                self.assertEqual(self.history(runtime)[0]["values"], 7)

        def test_c26_undeclared_entrypoint_node_is_an_invalid_state_update(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.run_value(runtime, 1, {"input": 1, "previous": None, "sum": 1})
                before = self.history(runtime)
                status, frames = request(runtime, None, resume={"__omega_command__": {
                    "update": 8, "as_node": "bogus"}}, checkpointIdentity=True)
                self.assertEqual(status, 200)
                self.assertEqual([frame["kind"] for frame in frames], ["error"])
                self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
                self.assertEqual(self.history(runtime), before)

        def test_thread_copy_leaves_source_and_copies_history(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.three_turns(runtime)
                before = self.history(runtime)
                status, payload = post(runtime, "threads/stable/copy", {"entryId": "chosen", "targetThreadId": "copy"})
                self.assertEqual((status, payload["status"]), (200, "copied"))
                self.assertEqual(canonical(self.history(runtime)), canonical(before))
                strip = lambda items: [{"checkpoint_id": item["checkpoint_id"], "next": item["next"], "values": item["values"]}
                                       for item in items]
                self.assertEqual(canonical(strip(self.history(runtime, "copy"))), canonical(strip(before)))
                # The copy continues from the source's saved value, like the source does.
                self.run_value(runtime, 4, {"input": 4, "previous": 6, "sum": 10}, thread="copy")
                self.assertEqual(canonical(self.history(runtime)), canonical(before))

        def test_goto_refused_and_nothing_written(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.three_turns(runtime)
                before = self.history(runtime)
                for fields in ({"goto": "memory"}, {"resume": ANSWER, "goto": "memory"}, {"update": 5, "goto": "memory"}):
                    status, frames = request(runtime, {}, resume={"__omega_command__": fields})
                    self.assertEqual(status, 200)
                    terminal = self.terminal(frames, "error")
                    self.assertEqual(terminal["code"], "unsupported_functional_command")
                    self.assertIn("goto", terminal["message"])
                self.assertEqual(canonical(self.history(runtime)), canonical(before))
                # A child namespace is not an entrypoint concept either.
                status, payload = post(runtime, "threads/stable/history", {
                    "entryId": "chosen", "limit": 10, "checkpoint_ns": "child:task"})
                self.assertEqual(status, 500)

        def test_checkpoint_identity_frames_match_history(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime, 5, checkpointIdentity=True)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": {"input": 5, "previous": None, "sum": 5}})
                identities = [(f["checkpointId"], tuple(f["next"])) for f in frames if f["kind"] == "checkpoint"]
                history = self.history(runtime)
                self.assertTrue(identities)
                self.assertEqual(set(identities) - {(i["checkpoint_id"], tuple(i["next"])) for i in history}, set())


        def selected(self, export, source=None):
            return S.project(SOURCE if source is None else source, {"chosen": "./selected.py:" + export})

        def run_value(self, runtime, value, expected, **options):
            status, frames = request(runtime, value, **options)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected})
            self.assertFalse(any(frame.get("data", {}).get("event") == "graph_task"
                                 for frame in frames if frame["kind"] == "update"))

        def pause(self, runtime, value, prompt):
            status, frames = request(runtime, value)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": prompt})

        def test_module_entrypoints_discovered_without_selection(self):
            with S.project(SOURCE) as root, S.child(root) as runtime:
                exports = ("echo", "task_results", "entry_pause", "task_pause", "memory", "null_result")
                self.ready(runtime, ["selected." + name for name in exports])
                self.run_value(runtime, "native input", "native input", entry="selected.echo")

        def test_selected_entrypoint_preserves_scalar_list_and_object_input(self):
            with self.selected("echo") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                values = ("text", 7, False, [1, "two"], {"messages": ["opaque"]},
                          {"__interrupt__": ["ordinary return data"], "__omega_command__": {"update": "opaque"}})
                for index, value in enumerate(values):
                    expected = asyncio.run(native_turn(root / ("oracle-" + str(index)), "echo", value))
                    self.run_value(runtime, value, expected, thread="input-" + str(index))

        def test_null_return_is_a_final_json_value(self):
            with self.selected("null_result") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = asyncio.run(native_turn(root / "oracle", "null_result", "input"))
                self.assertIsNone(expected)
                self.run_value(runtime, "input", expected)

        def test_task_results_match_native_oracle(self):
            with self.selected("task_results") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = asyncio.run(native_turn(root / "oracle", "task_results", [2, 3, 5]))
                self.assertEqual(expected, {"results": [4, 6, 10]})
                self.run_value(runtime, [2, 3, 5], expected)

        def test_entrypoint_interrupt_then_native_resume(self):
            with self.selected("entry_pause") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                prompt = {"question": "Approve entry?", "input": ["opaque", 4]}
                native = asyncio.run(native_turn(root / "oracle", "entry_pause", ["opaque", 4]))
                self.assertEqual(native["__interrupt__"][0].value, prompt)
                self.pause(runtime, ["opaque", 4], prompt)
                expected = asyncio.run(native_turn(root / "oracle", "entry_pause", None, resume=ANSWER))
                self.run_value(runtime, "ignored resume input", expected, resume=ANSWER)

        def test_task_interrupt_id_resume_after_restart_reuses_completed_task(self):
            with self.selected("task_pause") as root:
                with S.child(root) as first:
                    self.ready(first, ["chosen"])
                    prompt = {"question": "Approve task?", "value": 12}
                    native = asyncio.run(native_turn(root / "oracle", "task_pause", 6))
                    self.assertEqual(native["__interrupt__"][0].value, prompt)
                    self.pause(first, 6, prompt)
                    pid = first.process.pid
                self.assertIsNotNone(first.process.poll())
                ids = asyncio.run(pending_ids(database(root), "stable"))
                self.assertEqual(len(ids), 1)
                self.assertEqual((root / "completed-count").read_text(), "x")
                marker = database(root).with_name("functional-interrupt.json")
                self.assertFalse(marker.exists())
                self.assertNotIn("functional-interrupt.json", S.REGISTRY._ROLLBACK_FILES)
                # Native pending writes, not an after-execution marker, own the
                # continuation and are already included in rollback's frontier.
                with S.REGISTRY.checkpoint_rollback({"entryId": "chosen", "threadId": "stable", "resume": None},
                                                    root / ".data") as restore:
                    restore()
                self.assertEqual(asyncio.run(pending_ids(database(root), "stable")), ids)
                expected = asyncio.run(native_turn(root / "oracle", "task_pause", None,
                                                  resume=ANSWER, by_id=True))
                self.assertEqual(expected, {"completed": 12, "answer": ANSWER})
                with S.child(root) as second:
                    self.assertNotEqual(second.process.pid, pid)
                    self.ready(second, ["chosen"])
                    self.run_value(second, {"must": "not replace scalar input"}, expected,
                                   resume={"__omega_command__": {"resume_map": {ids[0]: ANSWER}}})
                self.assertEqual((root / "completed-count").read_text(), "x")
                self.assertEqual((root / "oracle/completed-count").read_text(), "x")
                self.assertEqual(asyncio.run(pending_ids(database(root), "stable")), [])
                self.assertFalse(marker.exists())

        def test_committed_interrupt_resumes_without_origin_marker_after_restart(self):
            # Simulate death/non-rollback cancellation after the SDK commit but
            # before sidecar publication: the durable DB survives, the marker does not.
            for export, value, prompt in (
                    ("entry_pause", "original", {"question": "Approve entry?", "input": "original"}),
                    ("task_pause", 6, {"question": "Approve task?", "value": 12})):
                with self.selected(export) as root:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        self.pause(runtime, value, prompt)
                    path = database(root)
                    ids = asyncio.run(pending_ids(path, "stable"))
                    self.assertEqual(len(ids), 1)
                    committed = asyncio.run(checkpoint_id(path))
                    path.with_name("functional-interrupt.json").unlink(missing_ok=True)
                    self.assertEqual(asyncio.run(checkpoint_id(path)), committed)
                    self.assertFalse(path.with_name("interrupt-refused.json").exists())
                    asyncio.run(native_turn(root / "oracle", export, value))
                    expected = asyncio.run(native_turn(root / "oracle", export, None,
                                                       resume=ANSWER, by_id=True))
                    with S.child(root) as restarted:
                        self.ready(restarted, ["chosen"])
                        self.run_value(restarted, "ignored", expected,
                                       resume={"__omega_command__": {"resume_map": {ids[0]: ANSWER}}})
                    self.assertEqual(asyncio.run(pending_ids(path, "stable")), [])
                    if export == "task_pause":
                        self.assertEqual((root / "completed-count").read_text(), "x")
                        self.assertEqual((root / "oracle/completed-count").read_text(), "x")

        def test_stale_origin_marker_ignored_for_new_checkpoint(self):
            with self.selected("task_pause") as root:
                path = database(root)
                marker = path.with_name("functional-interrupt.json")
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.pause(runtime, 3, {"question": "Approve task?", "value": 6})
                    old_checkpoint = asyncio.run(checkpoint_id(path))
                    old_marker = (marker.read_text() if marker.exists() else
                                  json.dumps(["stable", old_checkpoint, {}]))
                    asyncio.run(native_turn(root / "oracle", "task_pause", 3))
                    expected = asyncio.run(native_turn(root / "oracle", "task_pause", None,
                                                       resume=ANSWER, by_id=True))
                    self.run_value(runtime, None, expected, resume=ANSWER)
                    self.pause(runtime, 7, {"question": "Approve task?", "value": 14})
                self.assertNotEqual(asyncio.run(checkpoint_id(path)), old_checkpoint)
                marker.write_text(old_marker)
                asyncio.run(native_turn(root / "oracle", "task_pause", 7))
                expected = asyncio.run(native_turn(root / "oracle", "task_pause", None,
                                                   resume=ANSWER, by_id=True))
                ids = asyncio.run(pending_ids(path, "stable"))
                self.assertEqual(len(ids), 1)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.run_value(restarted, None, expected,
                                   resume={"__omega_command__": {"resume_map": {ids[0]: ANSWER}}})
                self.assertEqual((root / "completed-count").read_text(), "xx")
                self.assertEqual((root / "oracle/completed-count").read_text(), "xx")

        def test_nested_task_interrupt_ids_and_restarts_match_native_oracle(self):
            source = SOURCE + '''
@task
def nested_counted(value: int) -> int:
    with Path(__file__).with_name("nested-completed-count").open("a") as counter:
        counter.write("x")
    return value + 1

@task(name="inner-review")
def inner_approval(value: int) -> dict:
    first = interrupt({"question": "Nested first?", "value": value})
    second = interrupt({"question": "Nested second?", "first": first})
    return {"first": first, "second": second}

@task(name="outer-review")
def outer_approval(value: int) -> dict:
    completed = nested_counted(value).result()
    return inner_approval(completed).result()

@entrypoint()
def nested_pause(value: int) -> dict:
    completed = counted(value).result()
    return {"completed": completed, "answer": outer_approval(completed).result()}
'''
            with self.selected("nested_pause", source) as root:
                oracle = root / "oracle"
                asyncio.run(native_turn(oracle, "nested_pause", 6, source=source))
                first_native_ids = asyncio.run(pending_ids(oracle / "oracle.sqlite3", "oracle", True))
                self.assertEqual(len(first_native_ids), 1)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.pause(runtime, 6, {"question": "Nested first?", "value": 13})
                path = database(root)
                ids = asyncio.run(pending_ids(path, "stable"))
                self.assertEqual(len(ids), 1)
                graph = importlib.import_module("selected").nested_pause
                self.assertEqual(asyncio.run(proven_ids(path, graph)), ids)
                path.with_name("functional-interrupt.json").unlink(missing_ok=True)
                asyncio.run(native_turn(oracle, "nested_pause", None, source=source,
                                        resume=ANSWER, by_id=True))
                second_native_ids = asyncio.run(pending_ids(oracle / "oracle.sqlite3", "oracle", True))
                self.assertEqual(len(second_native_ids), 1)
                self.assertNotEqual(first_native_ids, second_native_ids)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, None,
                        resume={"__omega_command__": {"resume_map": {ids[0]: ANSWER}}})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": {
                        "question": "Nested second?", "first": ANSWER}})
                next_ids = asyncio.run(pending_ids(path, "stable"))
                self.assertEqual(len(next_ids), 1)
                self.assertNotEqual(ids, next_ids)
                self.assertEqual(asyncio.run(proven_ids(path, graph)), next_ids)
                expected = asyncio.run(native_turn(oracle, "nested_pause", None, source=source,
                                                   resume="second answer", by_id=True))
                self.assertEqual(expected, {"completed": 12, "answer": {
                    "first": ANSWER, "second": "second answer"}})
                with S.child(root) as resumed_again:
                    self.ready(resumed_again, ["chosen"])
                    self.run_value(resumed_again, None, expected,
                                   resume={"__omega_command__": {"resume_map": {next_ids[0]: "second answer"}}})
                for name in ("completed-count", "nested-completed-count"):
                    self.assertEqual((root / name).read_text(), "x")
                    self.assertEqual((oracle / name).read_text(), "x")
                self.assertEqual(asyncio.run(pending_ids(path, "stable")), [])

        def test_nonmatching_or_ambiguous_native_namespace_assignment_is_refused(self):
            from unittest.mock import patch

            with self.selected("task_pause") as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.pause(runtime, 6, {"question": "Approve task?", "value": 12})
                path = database(root)
                ids = asyncio.run(pending_ids(path, "stable"))
                self.assertEqual(len(ids), 1)
                graph = importlib.import_module("selected").task_pause
                self.assertEqual(asyncio.run(proven_ids(path, graph)), ids)
                # Deliberately collide candidate hashes: no first-match acceptance.
                # Real SDK writes/snapshot stay unchanged, and the patch is local
                # to this refusal assertion, not the native oracle or runtime child.
                with patch.object(S.ADAPTER, "_pause_id", return_value=ids[0]):
                    self.assertEqual(asyncio.run(proven_ids(path, graph)), [])
                with patch.object(S.ADAPTER, "_pause_id", return_value="not-a-native-id"):
                    self.assertEqual(asyncio.run(proven_ids(path, graph)), [])
                self.assertEqual(asyncio.run(proven_ids(path, graph)), ids)

        def test_task_without_module_identity_is_refused(self):
            source = SOURCE + '''
task_bag = {"approval": approval}
del approval
class NotATask:
    name = "approval"
    __name__ = "approval"
impostor = NotATask()
@entrypoint()
def unbound_task(value: int):
    return task_bag["approval"](value).result()
'''
            with self.selected("unbound_task", source) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value, resume in ((6, None), (None, ANSWER)):
                    status, frames = request(runtime, value, resume=resume)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")

        def test_previous_and_final_save_follow_sdk_after_restart(self):
            with self.selected("memory") as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    expected = asyncio.run(native_turn(root / "oracle", "memory", 3))
                    self.assertEqual(expected, {"input": 3, "previous": None, "sum": 3})
                    self.run_value(runtime, 3, expected)
                with S.child(root) as restarted:
                    expected = asyncio.run(native_turn(root / "oracle", "memory", 4))
                    # previous is the saved integer, NOT the previously returned dict.
                    self.assertEqual(expected, {"input": 4, "previous": 3, "sum": 7})
                    self.run_value(restarted, 4, expected)
                    self.run_value(restarted, 2, {"input": 2, "previous": None, "sum": 2}, thread="other")

        def test_per_run_copy_preserves_export_and_channel_identity(self):
            with self.selected("task_results") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                module = importlib.import_module("selected")
                graph = module.task_results
                channels, originals = graph.channels, dict(graph.channels)
                data = root / ".direct"
                data.mkdir()
                state = S.HARNESS.thread_state(data)
                for _ in range(2):
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, [3], state))
                    self.assertEqual(self.terminal(frames)["output"], {"results": [6]})
                    self.assertIsNone(graph.checkpointer)
                    self.assertIs(graph.channels, channels)
                    self.assertEqual(set(graph.channels), set(originals))
                    for key, channel in originals.items():
                        self.assertIs(graph.channels[key], channel)
                self.assertEqual((data / "checkpoints.sqlite3").read_bytes()[:16], b"SQLite format 3\x00")

        def test_configured_entrypoint_checkpointer_is_replaced_without_touching_it(self):
            # An entrypoint's own saver is replaced by the bridge saver, as for a StateGraph. The saver is never used.
            for configured in ("False", "InMemorySaver()"):
                source = SOURCE + '''
from langgraph.checkpoint.memory import InMemorySaver
user_saver = CONFIGURED
@entrypoint(checkpointer=user_saver)
def owned(value: str) -> str:
    return value
'''.replace("CONFIGURED", configured)
                for graphs in (None, {"chosen": "./selected.py:owned"}):
                    with S.project(source, graphs) as root:
                        module = importlib.import_module("selected")
                        graph, saver = module.owned, module.user_saver
                        channels = graph.channels
                        S.ADAPTER.select(module, "owned")
                        with S.child(root) as runtime:
                            entries = runtime.get("describe")[1]["entries"]
                            entry = next((item for item in entries if item["id"].endswith("owned") or item["id"] == "chosen"), entries[0])
                            self.assertNotIn("loadError", entry)
                            # A saver of the user's is replaced by the bridge's, so the state operations are advertised;
                            # checkpointer=False promises no persistence, so they are not (test_langgraph_own_checkpointer.py).
                            if configured == "False":
                                self.assertNotIn("threadCopy", entry)
                            else:
                                self.assertEqual(entry.get("threadCopy"), "idle-full-history-v1")
                            status, frames = request(runtime, "owned-value", entry=entry["id"])
                            self.assertEqual(status, 200)
                            self.assertEqual(self.terminal(frames), {"kind": "final", "output": "owned-value"})
                        self.assertIs(graph.checkpointer, saver)
                        self.assertIs(graph.channels, channels)
                        if saver is not False:
                            self.assertEqual(list(saver.list(None)), [])

        def test_state_edits_at_a_pause_refused_without_consuming_it(self):
            with self.selected("entry_pause") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.pause(runtime, "original", {"question": "Approve entry?", "input": "original"})
                status, frames = request(runtime, {}, resume={"__omega_command__": {"update": {"value": 9}, "as_node": "entry_pause"}})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                status, frames = request(runtime, {}, resume={"__omega_command__": {"update": {}, "checkpoint_id": "unproven"}})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
                status, frames = request(runtime, {}, resume={"__omega_command__": {"resume": ANSWER, "goto": "entry_pause"}})
                self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_functional_command")
                self.run_value(runtime, "ignored", {"input": "original", "answer": ANSWER}, resume=ANSWER)

        def test_unknown_checkpoint_edit_and_replay_refused(self):
            with self.selected("memory") as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.three_turns(runtime)
                before = self.history(runtime)
                status, frames = request(runtime, {}, resume={"__omega_command__": {"update": 1, "checkpoint_id": "unproven"}})
                self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
                self.assertEqual(canonical(self.history(runtime)), canonical(before))

        def test_hidden_child_interrupt_not_adopted_as_functional_task(self):
            source = SOURCE + '''
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class ChildState(TypedDict):
    value: str
@entrypoint()
def hidden(value: str) -> dict:
    builder = StateGraph(ChildState)
    builder.add_node("ask", lambda state: {"value": interrupt("hidden")})
    builder.add_edge(START, "ask")
    builder.add_edge("ask", END)
    return builder.compile().invoke({"value": value})
'''
            with self.selected("hidden", source) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime, "input")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                status, frames = request(runtime, {}, resume="answer")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")

    class Controls(S.Assertions):
        def test_compiled_state_graph_entries_unchanged(self):
            with S.project(graphs={"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, "chosen", asyncio.run(S.native_turn(root / "oracle.sqlite3")))

        def test_arbitrary_callable_and_non_entrypoint_pregel_not_discovered(self):
            source = '''from pathlib import Path
from langgraph.pregel import Pregel, NodeBuilder
from langgraph.channels import EphemeralValue, LastValue

def ordinary(value):
    Path(__file__).with_name("called").write_text("called")
    return value

raw = Pregel(nodes={"step": NodeBuilder().subscribe_only("input").do(ordinary).write_to("output")},
             channels={"input": EphemeralValue(str), "output": LastValue(str)},
             input_channels="input", output_channels="output")
'''
            with S.project(source) as root:
                module = importlib.import_module("selected")
                self.assertEqual(S.ADAPTER.find(module), ())
                self.assertEqual(S.REGISTRY.discover(root, S.REGISTRY.load_adapters()), {})
                for name in ("ordinary", "raw"):
                    with self.assertRaises(ValueError):
                        S.ADAPTER.select(module, name)
                self.assertFalse((root / "called").exists())

        def test_nonfunctional_pregel_with_reserved_channels_still_not_discovered(self):
            # Channel names alone do not prove that a Pregel came from @entrypoint.
            from langgraph.channels import EphemeralValue, LastValue
            from langgraph.pregel import Pregel, NodeBuilder
            module = ModuleType("reserved")
            module.raw = Pregel(
                nodes={"step": NodeBuilder().subscribe_only("__start__").do(lambda value: value).write_to("__end__")},
                channels={"__start__": EphemeralValue(str), "__end__": LastValue(str), "__previous__": LastValue(str)},
                input_channels="__start__", output_channels="__end__", stream_channels="__end__")
            self.assertEqual(S.ADAPTER.find(module), ())
            with self.assertRaises(ValueError):
                S.ADAPTER.select(module, "raw")

    return FunctionalEntries, Controls


def main():
    global S, SOURCE
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    parser.add_argument("--functional-fixture", default=str(Path(__file__).with_name("fixtures") /
                                                           "langgraph-functional/project/functional_agents.py"))
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    functional_fixture = Path(args.functional_fixture).resolve(strict=True)
    SOURCE = functional_fixture.read_text(encoding="utf-8")
    fixture_sha256 = hashlib.sha256(functional_fixture.read_bytes()).hexdigest()
    spec = importlib.util.spec_from_file_location("_functional_selection", selection)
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
            # SDK viability is independent of the product selection being tested.
            with S.project() as root:
                if asyncio.run(native_turn(root / "oracle", "task_results", [2, 3])) != {"results": [4, 6]}:
                    raise RuntimeError("native_functional_oracle_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_oracle_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-functional-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "functional_fixture_sha256": fixture_sha256,
              "scope": "installed Python child only; deterministic native SDK; no deployment claim",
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
        print("SETUP_ERROR functional_fixture", flush=True)
        raise SystemExit(2)
