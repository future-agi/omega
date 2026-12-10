"""Cloud-only LangGraph long-term store parity with real pinned SDK/SQLite.

No models or external network; S.child uses only the existing loopback HTTP
fixture. The independent native oracle compiles with an AsyncSqliteStore. This
is Python adapter proof, not Studio, TypeScript bridge, or deployment proof.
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
import sys
from typing import TypedDict

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
VALUE = {"favorite": "blue", "visits": 1}
NEW_VALUE = {"favorite": "green", "visits": 2}
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.store.base import BaseStore
from langgraph.config import get_store

class State(TypedDict):
    namespace: list[str]
    key: str
    action: str
    value: dict
    found: dict | None
    backend: str

async def memory(state, *, store: BaseStore):
    namespace = tuple(state["namespace"])
    if state["action"] == "put":
        await store.aput(namespace, state["key"], state["value"])
    item = await store.aget(namespace, state["key"])
    return {"found": None if item is None else item.value,
            "backend": type(store).__name__}

builder = StateGraph(State)
builder.add_node("memory", memory)
builder.add_edge(START, "memory")
builder.add_edge("memory", END)
agent = builder.compile()
'''
CONFIG_SOURCE = SOURCE.replace(
    "async def memory(state, *, store: BaseStore):",
    "async def memory(state):\n    store = get_store()")
SYNC_SOURCE = SOURCE.replace("async def memory", "def memory").replace(
    "await store.aput", "store.put").replace("await store.aget", "store.get")
OWN_SOURCE = SOURCE.replace("agent = builder.compile()", '''from langgraph.store.memory import InMemoryStore
user_store = InMemoryStore()
agent = builder.compile(store=user_store)''')


class OracleState(TypedDict):
    namespace: list[str]
    key: str
    action: str
    value: dict
    found: dict | None
    backend: str


def payload(action="get", namespace=("prefs", "user-a"), value=None):
    return {"namespace": list(namespace), "key": "favorite", "action": action,
            "value": VALUE if value is None else value}


def native_graph(saver, store):
    """Independent SDK graph: no project graph, adapter or registry imports."""
    from langgraph.config import get_store
    from langgraph.graph import StateGraph, START, END

    async def remember(state):
        storage = get_store()
        scope, key = tuple(state["namespace"]), state["key"]
        if state["action"] == "put":
            await storage.aput(scope, key, state["value"])
        saved = await storage.aget(scope, key)
        return {"found": saved.value if saved is not None else None,
                "backend": type(storage).__name__}

    builder = StateGraph(OracleState)
    builder.add_node("memory", remember)
    builder.add_edge(START, "memory")
    builder.add_edge("memory", END)
    return builder.compile(checkpointer=saver, store=store)


async def native_turn(database, input, thread):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.store.sqlite.aio import AsyncSqliteStore

    async with AsyncSqliteStore.from_conn_string(str(database)) as store, \
            AsyncSqliteSaver.from_conn_string(str(database) + ".checkpoints") as saver:
        await store.setup()
        return await native_graph(saver, store).ainvoke(
            input, {"configurable": {"thread_id": thread}}, durability="sync")


async def pending_config(graph, thread):
    snapshots = graph.aget_state_history({"configurable": {"thread_id": thread}})
    try:
        async for snapshot in snapshots:
            if snapshot.next == ("memory",):
                return snapshot.config
    finally:
        await snapshots.aclose()
    raise AssertionError("pending_memory_checkpoint_missing")


async def native_replay(database, thread):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.store.sqlite.aio import AsyncSqliteStore

    async with AsyncSqliteStore.from_conn_string(str(database)) as store, \
            AsyncSqliteSaver.from_conn_string(str(database) + ".checkpoints") as saver:
        await store.setup()
        graph = native_graph(saver, store)
        return await graph.ainvoke(None, await pending_config(graph, thread), durability="sync")


def entry_dir(root, entry="chosen"):
    # Independent layout assertion: entry hash, above threads/runs and their leaves.
    return root / ".data" / "adapters" / hashlib.sha256(entry.encode()).hexdigest()


async def replay_id(root, entry, thread):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    database = entry_dir(root, entry) / "threads" / hashlib.sha256(thread.encode()).hexdigest() / "checkpoints.sqlite3"
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        graph = importlib.import_module("selected").builder.compile(checkpointer=saver)
        config = await pending_config(graph, thread)
        return config["configurable"]["checkpoint_id"]


# The native oracle graph runs on the SDK's own store; the bridge's Store is the TTL-aware one (SQLite) or the native Postgres Store.
ORACLE_BACKEND = "AsyncPostgresStore" if P.is_pg() else "AsyncSqliteStore"
BRIDGE_BACKEND = "AsyncPostgresStore" if P.is_pg() else "TTLStore"


def pg_native(output):
    """Postgres mode: the native graph on AsyncPostgresStore reports that class as `backend` (oracle
    /tmp/oracles/store_backend.py); every other field is the SQLite oracle's."""
    if P.is_pg() and isinstance(output, dict) and "backend" in output:
        return {**output, "backend": "AsyncPostgresStore"}
    return output


def store_has_rows(root):
    """The project Store holds data: .data/store/store.sqlite3 (SQLite header) or rows in the deployment's `store` table."""
    if P.is_pg():
        with P.sync_conn(root / ".data") as connection:
            return connection.execute("SELECT count(*) AS n FROM store").fetchone()["n"] > 0
    with (root / ".data" / "store" / "store.sqlite3").open("rb") as database:
        return database.read(16) == b"SQLite format 3\x00"


def thread_has_checkpoints(directory, thread):
    if P.is_pg():
        return bool(P.thread_checkpoint_rows(directory, thread))
    leaf = directory / "threads" / hashlib.sha256(thread.encode()).hexdigest()
    return (leaf / "checkpoints.sqlite3").is_file()


def request(runtime, entry, input, thread):
    # Reuse the hash-bound request builder, changing only the native graph input.
    previous = S.INPUT
    S.INPUT = input
    try:
        return S.request(runtime, entry, thread=thread)
    finally:
        S.INPUT = previous


async def oracle_rows(database):
    turns = ((payload("put"), "a"), (payload(), "b"),
             (payload(namespace=("prefs", "user-b")), "c"))
    return [await native_turn(database, input, thread) for input, thread in turns]


def cases():
    class StoreBehavior(S.Assertions):
        def turn(self, runtime, root, input, thread, entry="chosen"):
            expected = pg_native(asyncio.run(native_turn(root / (entry + "-oracle.sqlite3"), input,
                                                         thread if thread is not None else "native-run")))
            status, frames = request(runtime, entry, input, thread)
            self.assertEqual(status, 200)
            # The bridge's deployment store is the SDK's AsyncSqliteStore with the live-row TTL filter (#7828).
            self.assertEqual(expected["backend"], ORACLE_BACKEND)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": {**expected, "backend": BRIDGE_BACKEND}})
            self.assertTrue(any(frame["kind"] == "update" and frame["node"] == "memory" for frame in frames))
            return expected

        def shared(self, source):
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, root, payload("put"), "a")
                self.assertEqual(self.turn(runtime, root, payload(), "b")["found"], VALUE)
                # #7826: one project Store, a sibling of adapters/, shared by every entry.
                self.assertTrue(store_has_rows(root))
                for thread in ("a", "b"):
                    leaf = entry_dir(root) / "threads" / hashlib.sha256(thread.encode()).hexdigest()
                    self.assertTrue(thread_has_checkpoints(entry_dir(root), thread))
                    self.assertFalse((leaf / "store.sqlite3").exists())

        def test_injected_base_store_shares_memory_across_threads(self):
            self.shared(SOURCE)

        def test_config_get_store_shares_memory_across_threads(self):
            self.shared(CONFIG_SOURCE)

        def test_sync_node_uses_async_sqlite_store_from_worker(self):
            self.shared(SYNC_SOURCE)

        def test_namespaces_are_isolated_within_entry(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, root, payload("put"), "a")
                other = ("prefs", "user-b")
                self.assertIsNone(self.turn(runtime, root, payload(namespace=other), "b")["found"])
                self.turn(runtime, root, payload("put", namespace=other, value=NEW_VALUE), "c")
                self.assertEqual(self.turn(runtime, root, payload(), "d")["found"], VALUE)
                self.assertEqual(self.turn(runtime, root, payload(namespace=other), "e")["found"], NEW_VALUE)

        def test_store_survives_child_restart(self):
            with S.project(CONFIG_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.turn(runtime, root, payload("put"), "a")
                    previous = runtime.process
                self.assertIsNotNone(previous.poll())
                with S.child(root) as restarted:
                    self.assertNotEqual(restarted.process.pid, previous.pid)
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(self.turn(restarted, root, payload(), "b")["found"], VALUE)

        def test_same_graph_under_different_entries_shares_the_project_store(self):
            # #7826 flips the old per-entry expectation: one Store per project/deployment. The oracle is
            # ONE native AsyncSqliteStore file used by both compiled graphs, as the SDK's own store would be.
            graphs = {name: "./selected.py:agent" for name in ("left", "right")}

            def native(input, thread):
                return asyncio.run(native_turn(root / "shared-oracle.sqlite3", input, thread))

            def bridge(runtime, input, thread, entry):
                status, frames = request(runtime, entry, input, thread)
                self.assertEqual(status, 200)
                return self.terminal(frames)["output"]

            with S.project(SOURCE, graphs) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                for input, thread, entry in ((payload("put"), "a", "left"), (payload(), "a", "right"),
                                             (payload("put", value=NEW_VALUE), "b", "right"), (payload(), "b", "left")):
                    self.assertEqual(bridge(runtime, input, thread, entry), {**native(input, thread), "backend": BRIDGE_BACKEND})
                self.assertEqual(native(payload(), "z")["found"], NEW_VALUE)
                self.assertTrue(store_has_rows(root))
                for entry in graphs:
                    self.assertFalse((entry_dir(root, entry) / "store.sqlite3").exists())

        def test_threadless_runs_share_the_entry_store_with_threads(self):
            with S.project(CONFIG_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, root, payload("put"), None)
                self.assertEqual(self.turn(runtime, root, payload(), "a")["found"], VALUE)
                self.assertEqual(self.turn(runtime, root, payload(), None)["found"], VALUE)

        def test_replay_reads_current_store_not_checkpointed_memory(self):
            with S.project(CONFIG_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.turn(runtime, root, payload("put"), "writer")
                    self.turn(runtime, root, payload(), "reader")
                    self.turn(runtime, root, payload("put", value=NEW_VALUE), "writer2")
                checkpoint = asyncio.run(replay_id(root, "chosen", "reader"))
                expected = pg_native(asyncio.run(native_replay(root / "chosen-oracle.sqlite3", "reader")))
                self.assertEqual(expected["found"], NEW_VALUE)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = restarted.request("POST", "threads/reader/replay", {
                        "entryId": "chosen", "runId": "store-replay", "checkpointId": checkpoint,
                        "traceparent": "", "contentLane": True,
                    })
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": {**expected, "backend": BRIDGE_BACKEND}})
                    self.assertTrue(any(frame["kind"] == "update" and frame["node"] == "memory" for frame in frames))

    class StoreControls(S.Assertions):
        def test_native_store_oracle_reopens_and_isolates(self):
            with S.project() as root:
                rows = asyncio.run(oracle_rows(root / "native.sqlite3"))
                self.assertEqual([row["found"] for row in rows], [VALUE, VALUE, None])
                self.assertTrue(all(row["backend"] == "AsyncSqliteStore" for row in rows))
                other = asyncio.run(native_turn(root / "other.sqlite3", payload(), "a"))
                self.assertIsNone(other["found"])

        def test_user_store_is_replaced_by_the_deployment_store_and_never_written(self):
            # #7828 flips #7826's D8: native (langgraph-api get_graph) replaces a compiled store with the deployment store.
            with S.project(OWN_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for input, thread in ((payload("put"), "a"), (payload(), "b")):
                        status, frames = request(runtime, "chosen", input, thread)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames)["output"],
                                         {**input, "found": VALUE, "backend": BRIDGE_BACKEND})
                    self.assertTrue(store_has_rows(root))
                module = importlib.import_module("selected")
                channels = module.agent.channels
                data = root / ".direct"
                data.mkdir()
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, module.agent, payload("put"),
                                                       S.HARNESS.thread_state(data)))
                self.assertEqual(self.terminal(frames)["output"]["found"], VALUE)
                self.assertIs(module.agent.store, module.user_store)  # the export is not mutated
                self.assertIs(module.agent.channels, channels)
                self.assertIsNone(module.agent.checkpointer)
                self.assertIsNone(module.user_store.get(("prefs", "user-a"), "favorite"))  # never written
                self.assertTrue((data / "store.sqlite3").exists())

        def test_graph_without_store_usage_keeps_native_output_and_export(self):
            with S.project(S.GRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for _ in range(2):
                        expected = asyncio.run(S.native_turn(root / "native.sqlite3"))
                        status, frames = S.request(runtime, "chosen")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames)["output"], expected)
                module = importlib.import_module("selected")
                channels, originals = module.agent.channels, dict(module.agent.channels)
                data = root / ".direct"
                data.mkdir()
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, module.agent, S.INPUT,
                                                       S.HARNESS.thread_state(data)))
                expected = asyncio.run(S.native_turn(root / "direct-oracle.sqlite3", "unit-thread"))
                self.assertEqual(self.terminal(frames)["output"], expected)
                self.assertIsNone(module.agent.store)
                self.assertIsNone(module.agent.checkpointer)
                self.assertIs(module.agent.channels, channels)
                self.assertEqual(set(channels), set(originals))
                for key, value in originals.items():
                    self.assertIs(channels[key], value)
                self.assertFalse((root.parent / "store.sqlite3").exists())

    return StoreBehavior, StoreControls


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
    spec = importlib.util.spec_from_file_location("_store_selection", selection)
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
                native_rows = asyncio.run(oracle_rows(root / "native-preflight.sqlite3"))
            if ([row["found"] for row in native_rows] != [VALUE, VALUE, None]
                    or any(row["backend"] != "AsyncSqliteStore" for row in native_rows)):
                raise RuntimeError("native_store_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-store-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_store_oracle": native_rows,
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
        print("SETUP_ERROR store_fixture", flush=True)
        raise SystemExit(2)
