"""Cloud-only one-Store-per-project proof (#7826) with the real pinned SDK/SQLite.

An Agent Server deployment has one long-term store shared by all its graphs. The bridge
child keeps it at <data root>/store/store.sqlite3 and merges older per-entry files once,
copy-only. The independent native oracle is ONE AsyncSqliteStore used by two compiled
graphs. No models or network. Python adapter/child proof, not Studio or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import importlib
import importlib.util

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
VALUE = {"favorite": "blue", "visits": 1}
NEW_VALUE = {"favorite": "green", "visits": 2}
NS = ["prefs", "user-a"]
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.store.base import BaseStore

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
    if state["action"] == "big":
        await store.aput(namespace, state["key"], {"v": "SECRET-VALUE-MARKER" + "x" * (16 << 20)})
    item = await store.aget(namespace, state["key"])
    return {"found": None if item is None else item.value, "backend": type(store).__name__}

builder = StateGraph(State)
builder.add_node("memory", memory)
builder.add_edge(START, "memory")
builder.add_edge("memory", END)
agent = builder.compile()
'''
OWN_SOURCE = SOURCE.replace("agent = builder.compile()", '''from langgraph.store.memory import InMemoryStore
agent = builder.compile(store=InMemoryStore())''')
GRAPHS = {"left": "./selected.py:agent", "right": "./selected.py:agent"}
# A graph compiled with the user's own SQLite Store file: the deployment store replaces it (langgraph-api
# graph.py get_graph: graph_obj.copy(update={"checkpointer": ..., "store": store})), so the file is never written.
OWN_SQLITE_SOURCE = SOURCE.replace("agent = builder.compile()", '''import sqlite3
from pathlib import Path
from langgraph.store.sqlite import SqliteStore
user_store = SqliteStore(sqlite3.connect(str(Path(__file__).with_name("user-store.sqlite3")), check_same_thread=False, isolation_level=None))
user_store.setup()
agent = builder.compile(store=user_store)''')


def payload(action="get", namespace=NS, value=None, key="favorite"):
    return {"namespace": list(namespace), "key": key, "action": action, "value": VALUE if value is None else value}


async def native_two_graphs(database, turns):
    """ONE SDK store file under two compiled graphs, as one deployment store would serve them."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.config import get_store
    from langgraph.graph import StateGraph, START, END
    from langgraph.store.sqlite.aio import AsyncSqliteStore
    from typing import TypedDict

    class State(TypedDict):
        namespace: list[str]
        key: str
        action: str
        value: dict
        found: dict | None
        backend: str

    async def remember(state):
        storage = get_store()
        scope = tuple(state["namespace"])
        if state["action"] == "put":
            await storage.aput(scope, state["key"], state["value"])
        saved = await storage.aget(scope, state["key"])
        return {"found": saved.value if saved is not None else None, "backend": type(storage).__name__}

    results = []
    async with AsyncSqliteStore.from_conn_string(str(database)) as store, \
            AsyncSqliteSaver.from_conn_string(str(database) + ".checkpoints") as saver:
        await store.setup()
        builder = StateGraph(State)
        builder.add_node("memory", remember)
        builder.add_edge(START, "memory")
        builder.add_edge("memory", END)
        graphs = {"left": builder.compile(checkpointer=saver, store=store), "right": builder.compile(checkpointer=saver, store=store)}
        for entry, thread, value in turns:
            results.append(await graphs[entry].ainvoke(value, {"configurable": {"thread_id": entry + thread}}, durability="sync"))
    return results


def run(runtime, entry, thread, value):
    old = S.INPUT
    S.INPUT = value
    try:
        return S.request(runtime, entry, thread=thread)
    finally:
        S.INPUT = old


def post(runtime, route, body, *, method="POST"):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request(method, "/omega-bridge/v1/" + route, json.dumps(body).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        payload_bytes = response.read(1048577)
        try:
            return response.status, json.loads(payload_bytes)
        except ValueError:
            return response.status, payload_bytes.decode("utf-8", "replace")
    finally:
        connection.close()


def item(runtime, entry, namespace=NS, key="favorite"):
    return post(runtime, "store/item", {"entryId": entry, "namespace": list(namespace), "key": key})


def op(runtime, entry, name, **fields):
    return post(runtime, "store/op", {"entryId": entry, "op": name, **fields})


def sha(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def project_db(root):
    return root / ".data" / "store" / "store.sqlite3"


def legacy_db(root, entry):
    return root / ".data" / "adapters" / hashlib.sha256(entry.encode()).hexdigest() / "store.sqlite3"


async def seed_legacy(path, rows, *, ttl=None, embed=False):
    """A per-entry store exactly as the pinned SDK writes it (rows: (namespace, key, value))."""
    from langgraph.store.sqlite.aio import AsyncSqliteStore

    path.parent.mkdir(parents=True, exist_ok=True)
    options = {"ttl": None}
    if embed:
        options["index"] = {"dims": 2, "embed": lambda texts: [[1.0, 0.0] for _ in texts], "fields": ["$"]}
    async with AsyncSqliteStore.from_conn_string(str(path), **options) as store:
        await store.setup()
        for namespace, key, value in rows:
            await store.aput(tuple(namespace), key, value, **({"ttl": ttl} if ttl else {}))
        store._task.cancel()
        await asyncio.gather(store._task, return_exceptions=True)


def BACKEND():
    return "AsyncPostgresStore" if P.is_pg() else "TTLStore"


def pg_rows(root, query="SELECT * FROM store"):
    """Postgres: rows of the deployment's one project `store` table ([] while the table is absent)."""
    with P.sync_conn(root / ".data") as connection:
        if not P._present(connection, "store"):
            return []
        return [dict(row) for row in connection.execute(query)]


def store_items(root):
    """Sorted (namespace text, key) of the project Store; Postgres rows sit under a leading scope label element."""
    if P.is_pg():
        return sorted((".".join(row["prefix"].split(".")[1:]), row["key"]) for row in pg_rows(root))
    return sorted((r[0], r[1]) for r in table(project_db(root)))


def store_has_rows(root):
    return bool(pg_rows(root)) if P.is_pg() else project_db(root).exists()


def table(path, name="store"):
    connection = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True)
    try:
        return sorted(connection.execute("SELECT * FROM " + name).fetchall())
    finally:
        connection.close()


def migrate_in_process(root, fault=None):
    """Run the migration in a child interpreter so a fault-injected os._exit cannot take the test down."""
    bridge = Path(S.CONTEXT.root)
    code = ("import sys; sys.path.insert(0, %r); from omega_bridge.store_migrate import migrate; migrate(%r)"
            % (str(bridge), str(root / ".data")))
    env = {key: value for key, value in os.environ.items() if not key.startswith("LANGGRAPH_BRIDGE_TEST")}
    if fault:
        env["LANGGRAPH_BRIDGE_TEST_STORE_MIGRATE_FAULT"] = fault
    return subprocess.run([sys.executable, "-B", "-c", code], env=env, capture_output=True, text=True, timeout=60)


def cases():
    class Shared(S.Assertions):
        def test_r1_native_oracle_one_store_two_graphs_matches_bridge(self):
            turns = [("left", "a", payload("put")), ("right", "a", payload()),
                     ("right", "b", payload("put", value=NEW_VALUE)), ("left", "b", payload())]
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                native = asyncio.run(native_two_graphs(root / "oracle.sqlite3", turns))
                self.assertEqual([row["found"] for row in native], [VALUE, VALUE, NEW_VALUE, NEW_VALUE])
                for (entry, thread, value), expected in zip(turns, native):
                    status, frames = run(runtime, entry, thread, value)
                    self.assertEqual(status, 200)
                    # The deployment store is the SDK's AsyncSqliteStore with the live-row TTL filter (#7828).
                    self.assertEqual(expected["backend"], "AsyncSqliteStore")  # the independent native oracle is SQLite in both modes
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": {**expected, "backend": BACKEND()}})

        def test_r2_read_routes_from_another_entry_see_the_item(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.assertEqual(run(runtime, "left", "a", payload("put"))[0], 200)
                left, right = item(runtime, "left"), item(runtime, "right")
                self.assertEqual(left[0], 200)
                self.assertEqual({**right[1], "entryId": "left"}, left[1])
                self.assertEqual(right[1]["item"]["value"], VALUE)
                names = [post(runtime, "store/namespaces", {"entryId": entry, "limit": 100, "offset": 0}) for entry in GRAPHS]
                self.assertEqual(names[0][1]["namespaces"], names[1][1]["namespaces"])
                self.assertEqual(names[1][1]["namespaces"], [NS])
                found = post(runtime, "store/search", {"entryId": "right", "namespacePrefix": ["prefs"], "limit": 20, "offset": 0})
                self.assertEqual([row["value"] for row in found[1]["items"]], [VALUE])

        def test_r3_store_op_write_visible_to_other_entry_run_and_after_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    status, _ = op(runtime, "left", "put", namespace=NS, key="favorite", value=NEW_VALUE)
                    self.assertEqual(status, 200)
                    status, frames = run(runtime, "right", "a", payload())
                    self.assertEqual(self.terminal(frames)["output"]["found"], NEW_VALUE)
                with S.child(root) as restarted:
                    self.ready(restarted, ["left", "right"])
                    status, frames = run(restarted, "right", "b", payload())
                    self.assertEqual(self.terminal(frames)["output"]["found"], NEW_VALUE)
                    self.assertEqual(op(restarted, "left", "get", namespace=NS, key="favorite")[1]["result"]["item"]["value"], NEW_VALUE)

        def test_m1_store_op_through_the_lowest_id_entry_is_read_by_a_run_of_the_other_entry(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                status, _ = op(runtime, "left", "put", namespace=NS, key="favorite", value=NEW_VALUE)
                self.assertEqual(status, 200)
                status, frames = run(runtime, "right", "a", payload())
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["found"], NEW_VALUE)

        def test_m2_a_run_of_the_other_entry_write_is_read_through_the_lowest_id_entry(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                status, _ = run(runtime, "right", "a", payload("put"))
                self.assertEqual(status, 200)
                status, got = op(runtime, "left", "get", namespace=NS, key="favorite")
                self.assertEqual(status, 200)
                self.assertEqual(got["result"]["item"]["value"], VALUE)
                found = post(runtime, "store/search", {"entryId": "left", "namespacePrefix": ["prefs"], "limit": 20, "offset": 0})
                self.assertEqual([row["value"] for row in found[1]["items"]], [VALUE])
                names = post(runtime, "store/namespaces", {"entryId": "left", "limit": 100, "offset": 0})
                self.assertEqual(names[1]["namespaces"], [NS])

        def test_r4_legacy_entry_stores_merge_with_ttl_and_index_rows(self):
            if P.is_pg():
                return  # per-entry legacy SQLite store files are not migrated into Postgres
            with S.project(SOURCE, GRAPHS) as root:
                asyncio.run(seed_legacy(legacy_db(root, "left"), [(NS, "mine", {"text": "left-only"}), (["t"], "ttl", {"x": 1})],
                                        ttl=60, embed=True))
                asyncio.run(seed_legacy(legacy_db(root, "right"), [(["other"], "k", {"text": "right-only"})], embed=True))
                before = {entry: sha(legacy_db(root, entry)) for entry in GRAPHS}
                legacy_vectors = len(table(legacy_db(root, "left"), "store_vectors")) + len(table(legacy_db(root, "right"), "store_vectors"))
                self.assertGreater(legacy_vectors, 0)
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    for entry in GRAPHS:
                        self.assertEqual(item(runtime, entry, NS, "mine")[1]["item"]["value"], {"text": "left-only"})
                        self.assertEqual(item(runtime, entry, ["other"], "k")[1]["item"]["value"], {"text": "right-only"})
                    row = op(runtime, "right", "get", namespace=["t"], key="ttl")[1]["result"]["item"]
                    self.assertEqual(row["value"], {"x": 1})
                    self.assertIsNotNone(row["expires_at"])
                merged = {(r[0], r[1]): r for r in table(project_db(root))}
                legacy_ttl = [r for r in table(legacy_db(root, "left")) if r[1] == "ttl"][0]
                self.assertEqual(merged[(legacy_ttl[0], "ttl")][3:], legacy_ttl[3:])  # created/updated/expires/ttl_minutes kept
                self.assertEqual(len(table(project_db(root), "store_vectors")), legacy_vectors)
                self.assertEqual({entry: sha(legacy_db(root, entry)) for entry in GRAPHS}, before)  # D5: copy-only

        def test_d1_two_projects_never_share_items(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as one, S.child(root, root / ".data-other") as two:
                self.ready(one, ["left", "right"])
                self.ready(two, ["left", "right"])
                self.assertEqual(run(one, "left", "a", payload("put"))[0], 200)
                self.assertEqual(item(two, "left")[0], 404)
                self.assertEqual(post(two, "store/namespaces", {"entryId": "left", "limit": 100, "offset": 0})[1]["namespaces"], [])
                self.assertEqual(post(two, "store/search", {"entryId": "right", "namespacePrefix": [], "limit": 20, "offset": 0})[1]["items"], [])
                status, frames = run(two, "right", "a", payload())
                self.assertIsNone(self.terminal(frames)["output"]["found"])
                self.assertNotEqual(project_db(root).resolve(), (root / ".data-other" / "store" / "store.sqlite3").resolve())

        def test_d2_second_child_on_the_same_data_root_is_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                with self.assertRaises(Exception):
                    with S.child(root):
                        pass
                self.assertEqual(item(runtime, "left")[0], 404)  # The first child is unharmed.

        def test_d3_symlinked_store_dir_or_file_is_refused(self):
            if P.is_pg():
                return  # SQLite-only: there is no store directory or file under Postgres
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.assertEqual(run(runtime, "left", "a", payload("put"))[0], 200)
                directory = project_db(root).parent
                moved = root / "moved-store"
                directory.rename(moved)
                directory.symlink_to(moved, target_is_directory=True)
                for entry in GRAPHS:
                    self.assertEqual(item(runtime, entry)[0], 500)
                directory.unlink()
                moved.rename(directory)
                database = project_db(root)
                database.rename(root / "moved.sqlite3")
                database.symlink_to(root / "moved.sqlite3")
                self.assertEqual(item(runtime, "left")[0], 500)

        def test_d4_checkpoints_and_threads_stay_per_entry(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.assertEqual(run(runtime, "left", "a", payload("put"))[0], 200)
                status, history = post(runtime, "threads/a/history", {"entryId": "left", "limit": 20})
                self.assertEqual(status, 200)
                self.assertTrue(history["checkpoints"])
                status, history = post(runtime, "threads/a/history", {"entryId": "right", "limit": 20})
                self.assertEqual((status, history["checkpoints"]), (200, []))
                for entry in GRAPHS:
                    leaf = root / ".data" / "adapters" / hashlib.sha256(entry.encode()).hexdigest() / "threads"
                    self.assertEqual(leaf.is_dir(), entry == "left")

        def test_d6_migration_fault_injection_is_idempotent(self):
            for fault in ("before-rename", "before-marker"):
                with S.project(SOURCE, GRAPHS) as root:
                    asyncio.run(seed_legacy(legacy_db(root, "left"), [(NS, "a", {"n": 1})]))
                    asyncio.run(seed_legacy(legacy_db(root, "right"), [(NS, "b", {"n": 2})]))
                    (root / ".data").mkdir(exist_ok=True)
                    crashed = migrate_in_process(root, fault)
                    self.assertEqual(crashed.returncode, 97)
                    self.assertFalse((project_db(root).parent / ".legacy-migrated").exists())
                    done = migrate_in_process(root)
                    self.assertEqual(done.returncode, 0, done.stderr)
                    again = migrate_in_process(root)  # A completed migration is a no-op.
                    self.assertEqual(again.returncode, 0, again.stderr)
                    self.assertEqual(again.stderr, "")
                    rows = table(project_db(root))
                    self.assertEqual(sorted((r[1], json.loads(r[2])["n"]) for r in rows), [("a", 1), ("b", 2)])
                    self.assertEqual([p.name for p in project_db(root).parent.iterdir() if p.name.startswith(".store-migrate-")], [])
                    self.assertTrue((project_db(root).parent / ".legacy-migrated").exists())

        def test_d7_collision_newest_wins_notice_counts_and_legacy_stays(self):
            with S.project(SOURCE, GRAPHS) as root:
                asyncio.run(seed_legacy(legacy_db(root, "left"), [(NS, "same", {"owner": "older"})]))
                asyncio.run(seed_legacy(legacy_db(root, "right"), [(NS, "same", {"owner": "newer"}), (NS, "only", {"owner": "right"})]))
                for entry, stamp in (("left", "2020-01-01 00:00:00"), ("right", "2021-01-01 00:00:00")):
                    connection = sqlite3.connect(legacy_db(root, entry))
                    with connection:
                        connection.execute("UPDATE store SET updated_at = ?", (stamp,))
                    connection.close()
                before = {entry: sha(legacy_db(root, entry)) for entry in GRAPHS}
                (root / ".data").mkdir(exist_ok=True)
                done = migrate_in_process(root)
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(done.stderr.count("\n"), 1)
                self.assertIn("1 colliding key", done.stderr)
                self.assertNotIn("older", done.stderr + done.stdout)
                self.assertNotIn("newer", done.stderr + done.stdout)
                merged = {r[1]: json.loads(r[2]) for r in table(project_db(root))}
                self.assertEqual(merged, {"same": {"owner": "newer"}, "only": {"owner": "right"}})
                self.assertEqual({entry: sha(legacy_db(root, entry)) for entry in GRAPHS}, before)
                self.assertEqual(json.loads(table(legacy_db(root, "left"))[0][2]), {"owner": "older"})

        def test_d8_own_store_is_replaced_by_the_deployment_store_and_served(self):
            # #7828 FLIPS #7826's D8 ("caller-owned agent.store unchanged"): native replaces a compiled store.
            with S.project(OWN_SOURCE, {"owned": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["owned"])
                status, frames = run(runtime, "owned", "a", payload("put"))
                self.assertEqual(status, 200)
                self.assertNotEqual(self.terminal(frames)["output"]["backend"], "InMemoryStore")
                self.assertEqual(item(runtime, "owned")[1]["item"]["value"], VALUE)
                self.assertTrue(store_has_rows(root))

        # ---- #7828 own Store and per-item TTL (N4/N5) ----

        def test_n4_r1_own_sqlite_store_is_never_written_and_http_and_graph_share_the_deployment_store(self):
            with S.project(OWN_SQLITE_SOURCE, {"owned": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["owned"])
                user_file = root / "user-store.sqlite3"
                before = sha(user_file)
                self.assertEqual(op(runtime, "owned", "put", namespace=NS, key="favorite", value=VALUE)[0], 200)
                status, frames = run(runtime, "owned", "a", payload())
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["found"], VALUE)
                self.assertEqual(run(runtime, "owned", "b", payload("put", value=NEW_VALUE))[0], 200)
                self.assertEqual(item(runtime, "owned")[1]["item"]["value"], NEW_VALUE)
                self.assertEqual(sha(user_file), before)  # data safety: the user's Store file is byte-identical
                self.assertEqual(table(user_file), [])
                self.assertEqual(len(store_items(root)), 1)

        def test_n4_notice_is_one_line_naming_the_store_type_never_its_contents(self):
            import io
            from langgraph.store.memory import InMemoryStore
            store = InMemoryStore()
            store.put(("prefs",), "secret", {"v": "SECRET-VALUE-MARKER"})
            graph = type("Graph", (), {"store": store})()
            for agent, expected in ((graph, "graph owned: own store (InMemoryStore) replaced; items live in the deployment store\n"),
                                    (type("Graph", (), {"store": None})(), "")):
                text = io.StringIO()
                with contextlib.redirect_stderr(text):
                    S.ADAPTER.own_store_notice("owned", agent)
                self.assertEqual(text.getvalue(), expected)

        def test_n4_r2_two_entries_sharing_one_compiled_store_see_one_view(self):
            with S.project(OWN_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.assertEqual(run(runtime, "left", "a", payload("put"))[0], 200)
                self.assertEqual(item(runtime, "right")[1]["item"]["value"], VALUE)
                self.assertEqual(op(runtime, "right", "put", namespace=NS, key="favorite", value=NEW_VALUE)[0], 200)
                status, frames = run(runtime, "left", "b", payload())
                self.assertEqual(self.terminal(frames)["output"]["found"], NEW_VALUE)
                self.assertEqual(store_items(root), [("prefs.user-a", "favorite")])  # no duplicate rows

        def test_n5_r3_t1_item_ttl_without_store_ttl_expires_for_http_search_and_graph_then_sweeps(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                status, body = op(runtime, "left", "put", namespace=NS, key="favorite", value=VALUE, ttl=1)
                self.assertEqual(status, 200)
                self.assertIsInstance(body["result"]["item"]["expires_at"], int)
                self.assertEqual(item(runtime, "right")[1]["item"]["value"], VALUE)
                # Inject the clock: the row's expiry moves into the past; no sweep has run yet.
                if P.is_pg():
                    with P.sync_conn(root / ".data") as connection:
                        connection.execute("UPDATE store SET expires_at = '2000-01-01 00:00:00+00'::timestamptz")
                else:
                    connection = sqlite3.connect(project_db(root))
                    connection.execute("UPDATE store SET expires_at = '2000-01-01 00:00:00.000'")
                    connection.commit()
                    connection.close()
                self.assertEqual(len(store_items(root)), 1)
                self.assertEqual(item(runtime, "left")[0], 404)  # T1: read route, before any sweep
                self.assertEqual(len(store_items(root)), 1)
                status, body = post(runtime, "store/search", {"entryId": "right", "namespacePrefix": ["prefs"], "limit": 10, "offset": 0})
                self.assertEqual((status, body["items"]), (200, []))
                status, frames = run(runtime, "left", "a", payload())
                self.assertIsNone(self.terminal(frames)["output"]["found"])
                self.assertEqual(op(runtime, "right", "get", namespace=NS, key="favorite")[0], 404)
                self.assertEqual(store_items(root), [])  # the sweep at open deleted it

        def test_n5_r4_put_without_ttl_never_expires(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                status, body = op(runtime, "left", "put", namespace=NS, key="favorite", value=VALUE)
                self.assertEqual(status, 200)
                self.assertIsNone(body["result"]["item"]["expires_at"])
                self.assertEqual(op(runtime, "right", "put", namespace=NS, key="other", value=VALUE, ttl=1)[0], 200)
                self.assertEqual(op(runtime, "left", "get", namespace=NS, key="favorite")[1]["result"]["item"]["value"], VALUE)
                status, frames = run(runtime, "right", "a", payload())
                self.assertEqual(self.terminal(frames)["output"]["found"], VALUE)

        def test_n5_t2_ttl_bounds_without_store_ttl(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                for ttl in (0, -1, 52_560_001, "1"):
                    self.assertEqual(op(runtime, "left", "put", namespace=NS, key="k", value=VALUE, ttl=ttl),
                                     (400, {"error": "store_op_invalid_request"}))
                self.assertEqual(op(runtime, "left", "put", namespace=NS, key="k", value=VALUE, ttl=52_560_000)[0], 200)
                self.assertEqual(op(runtime, "left", "put", namespace=NS, key="k2", value=VALUE, ttl=0.5)[0], 200)

        def test_d9_thread_forget_never_removes_the_shared_store_file_or_other_namespaces(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.assertEqual(run(runtime, "left", "a", payload("put"))[0], 200)
                before = store_items(root) if P.is_pg() else table(project_db(root))
                self.assertEqual(runtime.request("DELETE", "threads/a", {"entryId": "left"}), (200, {"status": "forgotten"}))
                self.assertEqual(store_items(root) if P.is_pg() else table(project_db(root)), before)  # no item lives under the thread's own namespace
                self.assertEqual(item(runtime, "right")[1]["item"]["value"], VALUE)

        # ---- fi-security store requirements r1 (S1-S5) ----

        def test_s1_scope_forged_keys_refused_and_four_roots_never_share(self):
            # Tenants t1/t2 x deployments d1/d2: the host derives one data root per (tenant, project)
            # (bridgeProcessDataDir, packages/studio-adapter-bridge/src/thread-state.ts), so each is its own child and Store.
            roots = {(t, d): Path(os.fspath(S.tempfile_root)) / ("data-" + t + "-" + d) for t in ("t1", "t2") for d in ("d1", "d2")} \
                if hasattr(S, "tempfile_root") else None
            with S.project(SOURCE, GRAPHS) as root:
                roots = {(t, d): root / ("data-" + t + "-" + d) for t in ("t1", "t2") for d in ("d1", "d2")}
                with contextlib.ExitStack() as stack:
                    children = {key: stack.enter_context(S.child(root, path)) for key, path in roots.items()}
                    for key, child in children.items():
                        self.ready(child, ["left", "right"])
                    self.assertEqual(op(children[("t1", "d1")], "left", "put", namespace=NS, key="k", value={"owner": "t1d1"})[0], 200)
                    for key, child in children.items():
                        found = item(child, "left", NS, "k")
                        # A key from another tenant or deployment answers exactly like a missing key.
                        self.assertEqual(found[0], 200 if key == ("t1", "d1") else 404, key)
                    missing = item(children[("t2", "d1")], "left", NS, "k")
                    self.assertEqual(missing, item(children[("t2", "d2")], "left", NS, "never-written"))
                    # No scope or path key is taken from a body: unknown fields are refused, nothing is written.
                    for forged in ({"dataDir": "/tmp/x"}, {"tenantId": "t1"}, {"deploymentId": "d1"}, {"path": "../x"}, {"orgId": "o"}):
                        self.assertEqual(op(children[("t2", "d1")], "left", "put", namespace=NS, key="k", value={"x": 1}, **forged)[0], 400)
                        self.assertEqual(post(children[("t2", "d1")], "store/item", {"entryId": "left", "namespace": NS, "key": "k", **forged})[0], 400)
                    self.assertEqual(item(children[("t2", "d1")], "left", NS, "k")[0], 404)
                    # A traversal-shaped namespace label is data, never a path: nothing appears outside store/.
                    before = sorted(p.name for p in roots[("t2", "d1")].iterdir())
                    op(children[("t2", "d1")], "left", "put", namespace=["..", "x"], key="../../k", value={"x": 1})
                    self.assertLessEqual(set(p.name for p in roots[("t2", "d1")].iterdir()), set(before) | {"store"})
                    self.assertEqual(sorted(p.name for p in root.iterdir() if p.name.startswith("data-")), sorted(path.name for path in roots.values()))

        def test_s2_store_directory_0700_and_files_0600(self):
            with S.project(SOURCE, GRAPHS) as root:
                asyncio.run(seed_legacy(legacy_db(root, "left"), [(NS, "a", {"n": 1})]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    self.assertEqual(run(runtime, "right", "a", payload("put"))[0], 200)
                    directory = project_db(root).parent
                    self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
                    files = [p for p in directory.iterdir()]
                    self.assertTrue(files)
                    for path in files:
                        self.assertEqual(path.stat().st_mode & 0o777, 0o600, path.name)

        def test_s3_value_namespace_and_total_caps_refuse_with_fixed_text(self):
            marker = "SECRET-VALUE-MARKER"
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                # The HTTP body is already capped at 1 MiB, so an oversized HTTP value is refused before the Store.
                status, body = op(runtime, "left", "put", namespace=NS, key="big", value={"v": marker + "x" * (1 << 20)})
                self.assertEqual((status, body), (400, {"error": "store_op_invalid_request"}))
                self.assertNotIn(marker, json.dumps(body))
                # A node's own write obeys the same cap and never names the value.
                status, frames = run(runtime, "left", "a", payload("big"))
                self.assertEqual(status, 200)
                self.assertEqual(frames[-1]["kind"], "error")
                self.assertNotIn(marker, json.dumps(frames))
                self.assertEqual(op(runtime, "left", "put", namespace=NS, key="ok", value={"v": "x" * 1000})[0], 200)
                # Items per namespace: fill to the cap with SQL, then one more refuses and an update still works.
                if P.is_pg():
                    label = pg_rows(root, "SELECT prefix FROM store LIMIT 1")[0]["prefix"].split(".")[0]
                    with P.sync_conn(root / ".data") as connection:
                        connection.execute("INSERT INTO store (prefix, key, value) SELECT %s, 'k' || n, '{\"n\":1}'::jsonb "
                                           "FROM generate_series(0, 9999) AS n ON CONFLICT DO NOTHING", (label + ".full.ns",))
                else:
                    connection = sqlite3.connect(project_db(root))
                    with connection:
                        connection.executemany("INSERT OR IGNORE INTO store (prefix, key, value) VALUES (?, ?, ?)",
                                               [("full.ns", "k%d" % n, b'{"n":1}') for n in range(10_000)])
                    connection.close()
                self.assertEqual(op(runtime, "right", "put", namespace=["full", "ns"], key="extra", value={"n": 2})[1], {"error": "store_cap_exceeded"})
                self.assertEqual(op(runtime, "right", "put", namespace=["full", "ns"], key="k5", value={"n": 3})[0], 200)
                self.assertEqual(op(runtime, "right", "put", namespace=["other", "ns"], key="extra", value={"n": 2})[0], 200)
                # Total size: fill past the cap with SQL (zeroblobs), then any new write refuses.
                if P.is_pg():
                    reached = False
                    with P.sync_conn(root / ".data") as connection:
                        for n in range(560):
                            try:
                                connection.execute("INSERT INTO store (prefix, key, value) VALUES (%s, %s, jsonb_build_object('v', (SELECT string_agg(md5(i::text || %s), '') FROM generate_series(1, 31250) AS i)))",
                                                   (label + ".bulk.%d" % (n // 5000), "b%d" % n, "b%d" % n))
                            except Exception as error:  # The database itself refuses past the total cap.
                                self.assertIn("store_cap_exceeded", str(error))
                                reached = True
                                break
                    self.assertTrue(reached)
                else:
                    connection = sqlite3.connect(project_db(root))
                    reached = False
                    with connection:
                        for n in range(560):
                            try:
                                connection.execute("INSERT INTO store (prefix, key, value) VALUES (?, ?, zeroblob(1000000))", ("bulk.%d" % (n // 5000), "b%d" % n))
                            except sqlite3.IntegrityError as error:  # The database itself refuses past the total cap.
                                self.assertEqual(str(error), "store_cap_exceeded")
                                reached = True
                                break
                    self.assertTrue(reached)
                    connection.close()
                self.assertEqual(op(runtime, "left", "put", namespace=["after", "cap"], key="k", value={"n": 1})[1], {"error": "store_cap_exceeded"})
                self.assertEqual(op(runtime, "left", "get", namespace=NS, key="ok")[0], 200)  # reads still work
                # Every list or search is paginated with a hard maximum.
                self.assertEqual(post(runtime, "store/search", {"entryId": "left", "namespacePrefix": [], "limit": 101, "offset": 0})[0], 400)
                self.assertEqual(post(runtime, "store/namespaces", {"entryId": "left", "limit": 101, "offset": 0})[0], 400)
                self.assertEqual(post(runtime, "store/search", {"entryId": "left", "namespacePrefix": [], "limit": 100, "offset": 10001})[0], 400)

        def test_s4_values_never_in_error_text(self):
            marker = "SECRET-VALUE-MARKER"
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                bodies = [op(runtime, "left", "put", namespace=NS, key="k", value={"v": marker}, index=["$.v", 5]),
                          op(runtime, "left", "put", namespace=["langgraph", "x"], key="k", value={"v": marker}),
                          # #7828: a per-item ttl is accepted without store.ttl now; an out-of-range one is the refusal.
                          op(runtime, "left", "put", namespace=NS, key="k", value={"v": marker}, ttl=0),
                          op(runtime, "left", "put", namespace=NS, key="k", value={"v": marker + "x" * (1 << 20)}),
                          op(runtime, "left", "put", namespace=NS, key="k", value=[marker])]
                for status, body in bodies:
                    self.assertGreaterEqual(status, 400)
                    self.assertNotIn(marker, json.dumps(body))
                    self.assertEqual(set(body), {"error"})
                    self.assertRegex(body["error"], r"^[a-z_]+$")

        def test_s5_thread_erase_removes_its_items_and_a_ttl_sweep_cannot_resurrect_them(self):
            with S.project(SOURCE, GRAPHS) as root:
                config = {"graphs": GRAPHS, "store": {"ttl": {"default_ttl": 1, "refresh_on_read": False}}}
                (root / "langgraph.json").write_text(json.dumps(config))
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    for entry, namespace, key in (("left", ["doomed"], "a"), ("right", ["doomed", "sub"], "b"),
                                                  ("left", ["doomed-not"], "c"), ("left", ["kept"], "d")):
                        self.assertEqual(op(runtime, entry, "put", namespace=namespace, key=key, value={"n": 1}, ttl=1)[0], 200)
                    self.assertEqual(run(runtime, "left", "doomed", payload("put", namespace=["x"]))[0], 200)
                    before = set(store_items(root))
                    self.assertIn(("doomed", "a"), before)
                    for entry in GRAPHS:  # The erase participant runs per entry: registry.forget_thread -> adapter.forget.
                        self.assertEqual(runtime.request("DELETE", "threads/doomed", {"entryId": entry}), (200, {"status": "forgotten"}))
                    after = set(store_items(root))
                    self.assertEqual(after, before - {("doomed", "a"), ("doomed.sub", "b")})
                with S.child(root) as restarted:  # A later TTL sweep at open cannot bring anything back.
                    self.ready(restarted, ["left", "right"])
                    self.assertEqual(op(restarted, "left", "get", namespace=["doomed"], key="a")[0], 404)
                    self.assertEqual(op(restarted, "right", "get", namespace=["doomed", "sub"], key="b")[0], 404)
                    self.assertNotIn(("doomed", "a"), set(store_items(root)))

        def test_s5_deployment_erase_removes_the_store_with_its_data_root(self):
            # Erasing a deployment/workspace/org removes its data root (host side); the Store lives inside it, so
            # nothing is left to resurrect, and a fresh child on a new root starts empty.
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    self.assertEqual(run(runtime, "left", "a", payload("put"))[0], 200)
                import shutil
                if P.is_pg():
                    # The deployment's rows live in its Postgres schema, which the platform erase drops with the data root.
                    with P.sync_conn(root / ".data") as connection:
                        connection.execute("DROP TABLE store CASCADE")
                    self.assertEqual(pg_rows(root), [])
                shutil.rmtree(root / ".data")
                with S.child(root) as fresh:
                    self.ready(fresh, ["left", "right"])
                    self.assertEqual(item(fresh, "left")[0], 404)
                    self.assertFalse(store_has_rows(root))

        # Nested-object filters (gap 13a): the reference answers a plain object as a recursive subset. Each test names its RED.
        NESTED = {"k1": {"n": {"q": 1}}, "k2": {"n": {"q": 3}}, "k3": {"n": {"a": [1, 2]}}, "k4": {"n": {"q": 3, "r": 1}},
                  "k5": {"n": {"a": [1, 2, 3]}}, "k6": {"n": {}}, "k7": {"m": 1}, "k8": {"n": {"q": None}}}

        def nested_seed(self, runtime):
            for key, value in self.NESTED.items():
                self.assertEqual(op(runtime, "left", "put", namespace=NS, key=key, value=value)[0], 200)

        def nested_keys(self, runtime, filter, **page):
            status, body = op(runtime, "left", "search", namespacePrefix=NS, filter=filter,
                              **{"limit": 20, "offset": 0, **page})
            return status, sorted(row["key"] for row in body["result"]["items"]) if status == 200 else body

        def test_store_nested_filter_subset_store_op_search(self):
            # RED STORE-NESTED-FILTER-SUBSET-SQLITE / STORE-NESTED-FILTER-SUBSET-POSTGRES (mode by OMEGA_BRIDGE_TEST_POSTGRES): the
            # store_op search path. BASE refuses a nested object with 400.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.nested_seed(runtime)
                for filter, expected in (({"n": {"q": 3}}, ["k2", "k4"]), ({"n": {"q": 3, "r": 1}}, ["k4"]),
                                         ({"n": {"a": [1, 2]}}, ["k3"]), ({"n": {"a": [1, 2, 3]}}, ["k5"]),
                                         ({"n": {"a": [2, 1]}}, []), ({"n": {"a": [1]}}, []),
                                         ({"n": {}}, ["k1", "k2", "k3", "k4", "k5", "k6", "k8"]),
                                         ({"n": {"zz": 1}}, []), ({"n": {"q": 3.0}}, ["k2", "k4"]),
                                         ({"n": {"q": "3"}}, []), ({"n": {"q": None}}, ["k8"])):
                    self.assertEqual(self.nested_keys(runtime, filter), (200, expected), filter)

        def test_store_nested_filter_page_store_op_search(self):
            # RED STORE-NESTED-FILTER-PAGE: limit and offset apply after the filter, inside the query.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.nested_seed(runtime)
                status, body = op(runtime, "left", "search", namespacePrefix=NS, filter={"n": {"q": 3}}, limit=20, offset=0)
                self.assertEqual(status, 200)
                full = [row["key"] for row in body["result"]["items"]]
                self.assertEqual(sorted(full), ["k2", "k4"])
                for offset in (0, 1, 2):
                    status, body = op(runtime, "left", "search", namespacePrefix=NS, filter={"n": {"q": 3}}, limit=1, offset=offset)
                    self.assertEqual(status, 200)
                    self.assertEqual([row["key"] for row in body["result"]["items"]], full[offset:offset + 1])

        def test_store_filter_nested_shapes_the_stores_cannot_answer_stay_refused(self):
            # Guard (passes at BASE and after): a nested operator, a mixed object, a bad key, a dotted field and a too deep
            # object stay 400.
            deep = {"a": 1}
            for _ in range(8):
                deep = {"a": deep}
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.nested_seed(runtime)
                for filter in ({"n": {"q": {"$gt": 2}}}, {"n": {"$eq": 1, "q": 1}}, {"n": {"a b": 1}}, {"n": {"a.b": 1}},
                               {"n.q": {"r": 1}}, {"n": deep}, {"n": {"a": [{"$gt": 1}]}}):
                    self.assertEqual(op(runtime, "left", "search", namespacePrefix=NS, filter=filter, limit=20, offset=0),
                                     (400, {"error": "store_op_invalid_request"}), filter)
                # The dotted field path itself is unchanged: native SQLite reads it as a JSON path, so it answers, never errors.
                self.assertEqual(op(runtime, "left", "search", namespacePrefix=NS, filter={"n.q": 3}, limit=20, offset=0)[0], 200)

        def test_store_filter_dotted_field_refused_through_the_project_route(self):
            # Guard STORE-FILTER-DOTTED-FIELD-REFUSED is the serve route's (memory-store.ts); this one pins the bridge side of it:
            # a nested object under a dotted field is refused, as it was.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.assertEqual(op(runtime, "left", "search", namespacePrefix=NS, filter={"n.q": {"r": 1}}, limit=20, offset=0),
                                 (400, {"error": "store_op_invalid_request"}))

    class Controls(S.Assertions):
        def test_native_one_store_two_graphs_oracle_is_available(self):
            with S.project() as root:
                rows = asyncio.run(native_two_graphs(root / "o.sqlite3", [("left", "a", payload("put")), ("right", "a", payload())]))
                self.assertEqual([row["found"] for row in rows], [VALUE, VALUE])

    return Shared, Controls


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
    spec = importlib.util.spec_from_file_location("_store_shared_selection", selection)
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
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-store-shared-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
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
        print("SETUP_ERROR store_shared_fixture", flush=True)
        raise SystemExit(2)
