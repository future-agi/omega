"""Local native deletion controls: real pinned LangGraph, SQLite and authenticated child HTTP."""
import argparse
import concurrent.futures
import hashlib
import importlib.util
import json
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

import _pg_reads as P

SOURCE = '''import asyncio
from pathlib import Path
from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.store.base import BaseStore
class State(TypedDict):
    key: str
    gate: str
async def step(state, *, store: BaseStore):
    if state["gate"]:
        gate = Path(state["gate"])
        gate.with_suffix(".entered").touch()
        while not gate.exists():
            await asyncio.sleep(0.01)
    await store.aput(("persistent",), state["key"], {"kept": True})
    return state
builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", default="all", choices=("all", "red", "controls"))
    args = parser.parse_args()
    output = Path(args.out).resolve()
    output.parent.mkdir(parents=True, exist_ok=True)
    tempfile.tempdir = str(output.parent)
    helper = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(helper.read_bytes()).hexdigest() != "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58":
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_delete_selection", helper)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)

    def turn(runtime, thread, gate="", entry="chosen"):
        return runtime.request("POST", "runs", {
            "runId": "delete-" + thread + "-" + str(time.time_ns()), "entryId": entry, "threadId": thread,
            "input": {"key": thread, "gate": gate}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True})

    def leaf(root, thread, entry="chosen"):
        return root / ".data" / "adapters" / hashlib.sha256(entry.encode()).hexdigest() / "threads" / hashlib.sha256(thread.encode()).hexdigest()

    def rows(database, thread=None):
        if P.is_pg():
            # Postgres mode: the same two tables live in the deployment schema, keyed by thread id.
            with P.sync_conn(database) as connection:
                return {table: [tuple(sorted((k, repr(v)) for k, v in row.items())) for row in connection.execute(
                    "SELECT * FROM " + query + " WHERE thread_id = %s ORDER BY 1, 2, 3, 4", (thread,)).fetchall()]
                        for table, query in (("checkpoints", "checkpoints"), ("writes", "checkpoint_writes"))}
        with sqlite3.connect(database) as db:
            return {table: db.execute("SELECT * FROM " + table).fetchall() for table in ("checkpoints", "writes")}

    def dump_store(store):
        if P.is_pg():
            with P.sync_conn(store) as connection:
                return [tuple(sorted((k, repr(v)) for k, v in row.items())) for row in connection.execute(
                    "SELECT * FROM store ORDER BY prefix, key").fetchall()]
        with sqlite3.connect(store) as db:
            return list(db.iterdump())

    class NativeThreadDelete(S.Assertions):
        def test_target_checkpoints_writes_sidecars_removed_sibling_and_store_survive_repeat_noop(self):
            with S.project(SOURCE, graphs={"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for thread in ("target", "sibling"):
                    status, frames = turn(runtime, thread)
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                target, sibling = leaf(root, "target"), leaf(root, "sibling")
                native = rows(target / "checkpoints.sqlite3", "target")
                self.assertTrue(native["checkpoints"])
                self.assertTrue(native["writes"])
                preserved = rows(sibling / "checkpoints.sqlite3", "sibling")
                store = root / ".data" / "store" / "store.sqlite3"  # #7826: one project Store
                memory = dump_store(store)
                for name in ("interrupt-refused.json", "static-interrupt.json", "replay-interrupt.json", "state-edit.json", "state-edit-intent.json"):
                    (target / name).write_text("[]")
                for _ in range(2):
                    self.assertEqual(runtime.request("DELETE", "threads/target", {"entryId": "chosen"}), (200, {"status": "forgotten"}))
                    self.assertFalse(target.exists())
                    self.assertEqual(rows(sibling / "checkpoints.sqlite3", "sibling"), preserved)
                    self.assertEqual(dump_store(store), memory)

        def test_scoped_delete_preserves_same_thread_id_in_another_entry(self):
            source = SOURCE + '\nother = builder.compile()\n'
            with S.project(source, graphs={"chosen": "./selected.py:agent", "other": "./selected.py:other"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen", "other"])
                for entry in ("chosen", "other"):
                    status, frames = turn(runtime, "shared", entry=entry)
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                target, sibling = leaf(root, "shared"), leaf(root, "shared", "other")
                before = rows(sibling / "checkpoints.sqlite3", "shared")
                self.assertTrue(before["checkpoints"])
                self.assertEqual(runtime.request("DELETE", "threads/shared", {"entryId": "chosen"}), (200, {"status": "forgotten"}))
                self.assertFalse(target.exists())
                self.assertEqual(rows(sibling / "checkpoints.sqlite3", "shared"), before)
                self.assertEqual(runtime.request("DELETE", "threads/shared", {"entryId": "missing"}), (400, {"error": "invalid_forget_request"}))
                self.assertEqual(rows(sibling / "checkpoints.sqlite3", "shared"), before)
                self.assertEqual(runtime.request("DELETE", "threads/shared", {"entryId": "other"}), (200, {"status": "forgotten"}))
                self.assertFalse(sibling.exists())

        def test_second_owner_same_native_data_is_refused_and_lock_releases_on_exit(self):
            with S.project(SOURCE, graphs={"chosen": "./selected.py:agent"}) as root:
                with S.child(root) as first:
                    self.ready(first, ["chosen"])
                    status, frames = turn(first, "target")
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                    before = rows(leaf(root, "target") / "checkpoints.sqlite3", "target")
                    with self.assertRaisesRegex(S.HARNESS.SetupFailure, "child_exited_before_health"):
                        with S.child(root):
                            pass
                    self.ready(first, ["chosen"])
                    self.assertEqual(rows(leaf(root, "target") / "checkpoints.sqlite3", "target"), before)
                with S.child(root) as replacement:
                    self.ready(replacement, ["chosen"])
                    self.assertEqual(rows(leaf(root, "target") / "checkpoints.sqlite3", "target"), before)

        def test_busy_refused_without_native_or_sidecar_changes(self):
            with S.project(SOURCE, graphs={"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                gate = root / "release"
                with concurrent.futures.ThreadPoolExecutor() as pool:
                    future = pool.submit(turn, runtime, "target", str(gate))
                    try:
                        deadline = time.monotonic() + 10
                        while not gate.with_suffix(".entered").exists() and time.monotonic() < deadline:
                            time.sleep(0.01)
                        self.assertTrue(gate.with_suffix(".entered").exists())
                        target = leaf(root, "target")
                        marker = target / "sentinel.json"
                        marker.write_text("unchanged")
                        before = rows(target / "checkpoints.sqlite3", "target")
                        self.assertEqual(runtime.request("DELETE", "threads/target", {"entryId": "chosen"}), (409, {"error": "thread_busy"}))
                        self.assertEqual(rows(target / "checkpoints.sqlite3", "target"), before)
                        self.assertEqual(marker.read_text(), "unchanged")
                    finally:
                        gate.touch()
                        self.terminal(future.result()[1])
                self.assertEqual(runtime.request("DELETE", "threads/target", {"entryId": "chosen"}), (200, {"status": "forgotten"}))
                self.assertFalse(leaf(root, "target").exists())

    red = ("test_target_checkpoints_writes_sidecars_removed_sibling_and_store_survive_repeat_noop",
           "test_scoped_delete_preserves_same_thread_id_in_another_entry",
           "test_second_owner_same_native_data_is_refused_and_lock_releases_on_exit")
    controls = ("test_busy_refused_without_native_or_sidecar_changes",)
    names = sorted(red + controls if args.suite == "all" else red if args.suite == "red" else controls)
    result = S.Result()
    try:
        S.preflight(args)
    except Exception:
        import traceback
        traceback.print_exc(file=sys.__stdout__)
        for name in names:
            result.row(NativeThreadDelete(name), "SETUP_ERROR", "preflight_failed")
    else:
        for name in names:
            NativeThreadDelete(name).run(result)
    for row in result.rows:
        print(row["status"] + " " + row["id"])
    output.write_text(json.dumps(result.rows, indent=2))
    return 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
