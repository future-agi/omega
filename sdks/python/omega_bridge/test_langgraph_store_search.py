"""Cloud-only read-only Store search, using the installed child and pinned SDK.

Tests are authored before product changes. On 46d2bd42, discovery and real graph
writes succeed but the new POST returns 404 Not found (bootstrap.py:415-429).
No models/external network, replacement server, raw Store reads or Studio proof.
Snapshot tests only set SQLite WAL mode; mutations still use the native Store.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import sys
import time
from time import monotonic

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
# The graph node reports type(store).__name__. Postgres mode: the native AsyncPostgresStore (oracle /tmp/oracles/store_backend.py);
# a store.ttl entry is the SDK's own TTLConfig on it, not the SQLite-only TTLStore wrapper.
BACKEND = "AsyncPostgresStore" if P.is_pg() else "AsyncSqliteStore"
TTL_BACKEND = "AsyncPostgresStore" if P.is_pg() else "TTLStore"
GRAPHS = {"chosen": "./selected.py:agent"}
NAMESPACE = ["prefs", "user-a"]
SEEDS = [
    {"namespace": NAMESPACE, "key": "match", "value": {"favorite": "blue", "visits": 1}},
    {"namespace": NAMESPACE, "key": "other", "value": {"favorite": "red", "visits": 2}},
    {"namespace": ["prefs", "user-b"], "key": "sibling", "value": {"favorite": "blue"}},
]
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.store.base import BaseStore

class State(TypedDict):
    namespace: list[str]
    key: str
    value: dict
    backend: str

async def remember(state, *, store: BaseStore):
    await store.aput(tuple(state["namespace"]), state["key"], state["value"])
    return {"backend": type(store).__name__}

builder = StateGraph(State)
builder.add_node("remember", remember)
builder.add_edge(START, "remember")
builder.add_edge("remember", END)
agent = builder.compile()
'''
# Observe the pinned native query builder, actual SELECTs, fetches and decoder.
# _batch_search_ops eagerly fetches/decodes the whole page, so the bounded route
# must use its query builder/decoder with an incremental cursor instead.
SQLITE_COUNTED_SOURCE = SOURCE + '''
import aiosqlite
import json
from pathlib import Path
from langgraph.store.sqlite.aio import AsyncSqliteStore
from langgraph.store.sqlite import aio as native_aio, base as native_base

_search_queries = {}
def log_search(name, value):
    with Path(__file__).with_name(name).open("a", encoding="utf-8") as log:
        log.write(json.dumps(value) + "\\n")

def forbid_fetch():
    if Path(__file__).with_name("store-search-no-fetch").exists():
        Path(__file__).with_name("store-search-forbidden-fetch").touch()
        raise AssertionError("oversized_native_item_would_be_materialized")

_native_prepare = AsyncSqliteStore._prepare_batch_search_queries
def counted_prepare(self, search_ops):
    prepared, embeddings = _native_prepare(self, search_ops)
    for (_, op), (query, params, _) in zip(search_ops, prepared):
        _search_queries[query] = ({"limit": op.limit, "offset": op.offset}, self.conn)
    return prepared, embeddings
AsyncSqliteStore._prepare_batch_search_queries = counted_prepare
# The bridge's Store is TTLStore (#7828), whose live-row filter rewrites the native SQL: record that final text too.
from omega_bridge.store_ttl import TTLStore
_ttl_prepare = TTLStore._prepare_batch_search_queries
def counted_ttl_prepare(self, search_ops):
    prepared, embeddings = _ttl_prepare(self, search_ops)
    for (_, op), (query, params, _) in zip(search_ops, prepared):
        _search_queries[query] = ({"limit": op.limit, "offset": op.offset}, self.conn)
    return prepared, embeddings
TTLStore._prepare_batch_search_queries = counted_ttl_prepare

_native_execute = aiosqlite.Cursor.execute
async def counted_execute(self, sql, parameters=None):
    self._store_search_probe = _search_queries.get(sql)
    if self._store_search_probe is not None:
        forbid_fetch()  # Before SQLite can return any candidate value.
        log_search("store-search-calls.jsonl", self._store_search_probe[0])
    return await _native_execute(self, sql, parameters)
aiosqlite.Cursor.execute = counted_execute

_native_fetchone = aiosqlite.Cursor.fetchone
async def counted_fetchone(self):
    row = await _native_fetchone(self)
    if getattr(self, "_store_search_probe", None) is not None and row is not None:
        log_search("store-search-fetches.jsonl", {"key": row[1]})
    return row
aiosqlite.Cursor.fetchone = counted_fetchone

_native_fetchall = aiosqlite.Cursor.fetchall
async def counted_fetchall(self):
    if getattr(self, "_store_search_probe", None) is not None:
        raise AssertionError("native_search_must_not_fetch_whole_page")
    return await _native_fetchall(self)
aiosqlite.Cursor.fetchall = counted_fetchall

_native_decode = native_base._row_to_search_item
def counted_decode(namespace, row, **options):
    forbid_fetch()
    log_search("store-search-decodes.jsonl", {"key": row["key"]})
    return _native_decode(namespace, row, **options)
native_base._row_to_search_item = native_aio._row_to_search_item = counted_decode
'''
# Postgres mode: the bridge runs the native search query on a server-side cursor and decodes one row at a time, so the same
# counters as SQLite are taken on the native query builder, the cursor's fetchone and the row decoder.
PG_COUNTED_SOURCE = SOURCE + '''
import json
from pathlib import Path
from langgraph.store.postgres.aio import AsyncPostgresStore

def log_search(name, value):
    with Path(__file__).with_name(name).open("a", encoding="utf-8") as log:
        log.write(json.dumps(value) + "\\n")

def forbid_fetch():
    if Path(__file__).with_name("store-search-no-fetch").exists():
        Path(__file__).with_name("store-search-forbidden-fetch").touch()
        raise AssertionError("oversized_native_item_would_be_materialized")

from langgraph.store.postgres import base as native_base, aio as native_aio

_search_ops = {}
_probes = {}
_native_prepare = AsyncPostgresStore._prepare_batch_search_queries
def counted_prepare(self, search_ops):
    prepared, embeddings = _native_prepare(self, search_ops)
    for (_, op), (query, params) in zip(search_ops, prepared):
        _search_ops[query] = {"limit": op.limit, "offset": op.offset}
    return prepared, embeddings
AsyncPostgresStore._prepare_batch_search_queries = counted_prepare

from psycopg import AsyncServerCursor
_native_execute = AsyncServerCursor.execute
async def counted_execute(self, query, params=None, **options):
    text = query if isinstance(query, str) else getattr(query, "as_string", lambda *_: "")()
    probe = _search_ops.get(text)
    if probe is not None:
        _probes[id(self)] = probe  # the server-side cursor has __slots__: key by identity
        forbid_fetch()  # Before Postgres can return any candidate value.
        log_search("store-search-calls.jsonl", probe)
    return await _native_execute(self, query, params, **options)
AsyncServerCursor.execute = counted_execute

_native_fetchone = AsyncServerCursor.fetchone
async def counted_fetchone(self):
    row = await _native_fetchone(self)
    if _probes.get(id(self)) is not None and row is not None:
        log_search("store-search-fetches.jsonl", {"key": row["key"]})
    return row
AsyncServerCursor.fetchone = counted_fetchone

_native_decode = native_base._row_to_search_item
def counted_decode(namespace, row, **options):
    forbid_fetch()
    log_search("store-search-decodes.jsonl", {"key": row["key"]})
    return _native_decode(namespace, row, **options)
native_base._row_to_search_item = counted_decode

'''
COUNTED_SOURCE = PG_COUNTED_SOURCE if P.is_pg() else SQLITE_COUNTED_SOURCE
_SQLITE_SNAPSHOT_SOURCE = COUNTED_SOURCE.replace(
    '    await store.aput(tuple(state["namespace"]), state["key"], state["value"])',
    '    async with store.conn.execute("PRAGMA journal_mode=WAL") as journal:\n'
    '        await journal.fetchone()\n'
    '    await store.aput(tuple(state["namespace"]), state["key"], state["value"])') + '''
_counted_fetchone = aiosqlite.Cursor.fetchone
async def interleaved_fetchone(self):
    row = await _counted_fetchone(self)
    armed = Path(__file__).with_name("store-search-delete.json")
    committed = Path(__file__).with_name("store-search-write-committed")
    probe = getattr(self, "_store_search_probe", None)
    if probe is not None and row is not None and armed.exists() and not committed.exists():
        target = json.loads(armed.read_text())
        async with probe[1].execute("PRAGMA database_list") as databases:
            database = next(row[2] for row in await databases.fetchall() if row[1] == "main")
        # Commit on a second connection before allowing the next response fetch.
        async with AsyncSqliteStore.from_conn_string(database) as writer:
            await writer.setup()
            await writer.adelete(tuple(target["namespace"]), target["key"])
        committed.touch()
    return row
aiosqlite.Cursor.fetchone = interleaved_fetchone
'''
# Postgres: the page is one statement's result; the earlier item is deleted on the same Store right after the page was
# fetched and before the reply is built, so the reply must still hold every item fetched.
SNAPSHOT_SOURCE = _SQLITE_SNAPSHOT_SOURCE if not P.is_pg() else PG_COUNTED_SOURCE + '''
_counted_fetchone = AsyncServerCursor.fetchone
async def interleaved_fetchone(self):
    row = await _counted_fetchone(self)
    armed = Path(__file__).with_name("store-search-delete.json")
    committed = Path(__file__).with_name("store-search-write-committed")
    if _probes.get(id(self)) is not None and row is not None and armed.exists() and not committed.exists():
        target = json.loads(armed.read_text())
        # Delete the earlier item on the search connection between two fetches (autocommit would not apply inside the
        # cursor's transaction; the cursor's snapshot must keep every item either way).
        await self.connection.execute("DELETE FROM store WHERE key = %s", (target["key"],))
        committed.touch()
    return row
AsyncServerCursor.fetchone = interleaved_fetchone
'''
# TTL entries: "live" takes default_ttl, "permanent" passes ttl=None (SQL NULL
# expiry), "expired" takes default_ttl and is backdated by SQL after writing.
TTL_SOURCE = SOURCE.replace("    backend: str\n", "    backend: str\n    permanent: bool\n").replace(
    '    await store.aput(tuple(state["namespace"]), state["key"], state["value"])',
    '    options = {"ttl": None} if state.get("permanent") else {}\n'
    '    await store.aput(tuple(state["namespace"]), state["key"], state["value"], **options)')
TTL_SEEDS = [{"namespace": NAMESPACE, "key": key, "value": {"favorite": "blue", "name": key},
              **({"permanent": True} if key == "permanent" else {})}
             for key in ("expired", "live", "permanent")]
# A "repeat" value is expanded inside the graph into an item over the 1 MiB raw row bound.
BIG_TTL_SOURCE = TTL_SOURCE.replace('state["key"], state["value"], **options)',
                                    'state["key"], {"favorite": "blue", "large": "x" * state["value"]["repeat"]}\n'
                                    '                     if "repeat" in state["value"] else state["value"], **options)')
SMALL_ITEM = {"namespace": NAMESPACE, "key": "small", "value": {"favorite": "blue", "name": "small"}}
BIG_ITEM = {"namespace": NAMESPACE, "key": "big", "value": {"repeat": 1048600}}
# Labelled timeout instrumentation: pause the real SELECT, or run a synthetic
# CPU-bound SQLite statement on its connection, without replacing the server.
_SQLITE_DEADLINE_SOURCE = COUNTED_SOURCE + '''
import asyncio
_search_connection = None
_counted_execute = aiosqlite.Cursor.execute
async def deadline_execute(self, sql, parameters=None):
    global _search_connection
    armed = Path(__file__).with_name("store-search-delay")
    settled = Path(__file__).with_name("store-search-delay-settled")
    if sql in _search_queries and armed.exists() and not settled.exists():
        _search_connection = _search_queries[sql][1]
        try:
            if armed.read_text() == "sqlite":
                await _native_execute(self, "WITH RECURSIVE slow(n) AS "
                    "(VALUES(0) UNION ALL SELECT n+1 FROM slow WHERE n<1000000000) "
                    "SELECT sum(n) FROM slow")
            else:
                await asyncio.sleep(30)
        finally:
            settled.touch()
    return await _counted_execute(self, sql, parameters)
aiosqlite.Cursor.execute = deadline_execute

_native_close = aiosqlite.Connection.close
async def checked_close(self):
    observed = self is _search_connection
    transaction_open = self.in_transaction if observed else None
    await _native_close(self)
    if observed:
        Path(__file__).with_name("store-search-closed.json").write_text(
            json.dumps({"transaction_open": transaction_open, "closed": True}))
aiosqlite.Connection.close = checked_close
'''
# Postgres: `async` stalls the search coroutine; `sqlite` (the name of the SQLite row) is a long server-side statement on the
# search connection (pg_sleep). The connection's transaction state is recorded at close.
DEADLINE_SOURCE = _SQLITE_DEADLINE_SOURCE if not P.is_pg() else PG_COUNTED_SOURCE + '''
import asyncio
from psycopg import AsyncConnection
from psycopg.pq import TransactionStatus
_search_connection = None
_counted_execute = AsyncServerCursor.execute
async def deadline_execute(self, query, params=None, **options):
    global _search_connection
    armed = Path(__file__).with_name("store-search-delay")
    settled = Path(__file__).with_name("store-search-delay-settled")
    text = query if isinstance(query, str) else getattr(query, "as_string", lambda *_: "")()
    if text in _search_ops and armed.exists() and not settled.exists():
        _search_connection = self.connection
        try:
            if armed.read_text() == "sqlite":
                await self.connection.execute("SELECT pg_sleep(30)")
            else:
                await asyncio.sleep(30)
        finally:
            settled.touch()
    return await _counted_execute(self, query, params, **options)
AsyncServerCursor.execute = deadline_execute

_native_close = AsyncConnection.close
async def checked_close(self):
    observed = self is _search_connection
    status = self.info.transaction_status if observed else None
    await _native_close(self)
    if observed:
        Path(__file__).with_name("store-search-closed.json").write_text(
            json.dumps({"transaction_open": status != TransactionStatus.IDLE, "closed": True}))
AsyncConnection.close = checked_close
'''


def search_request(entry="chosen", **changes):
    return {"entryId": entry, "namespacePrefix": NAMESPACE,
            "filter": {"favorite": "blue"}, "limit": 20, "offset": 0, **changes}


def exchange(runtime, body, *, authorized=True, raw_body=None):
    # RuntimeChild.request assumes every successful POST is SSE. Retain its real
    # child/lifecycle but read this additive JSON route with stdlib HTTP instead.
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    headers = {"Content-Type": "application/json"}
    if authorized:
        headers["Authorization"] = "Bearer " + runtime.token
    try:
        connection.request("POST", "/omega-bridge/v1/store/search",
                           json.dumps(body, allow_nan=False).encode() if raw_body is None else raw_body, headers)
        response = connection.getresponse()
        payload = response.read(1048577)
        if len(payload) > 1048576:
            raise AssertionError("store_search_response_unbounded")
        return response.status, json.loads(payload)
    finally:
        connection.close()


def write(runtime, value, entry="chosen", thread="writer"):
    old = S.INPUT
    S.INPUT = value
    try:
        return S.request(runtime, entry, thread=thread)
    finally:
        S.INPUT = old


def item_rows(items):
    return [{"namespace": list(item.namespace), "key": item.key, "value": item.value}
            for item in items]


# The SQLite Store lists the newest item first and dates items in whole seconds. A test that compares the order writes its
# items in different seconds, natively and through the bridge; otherwise the clock decides whether two items tie.
APART_SECONDS = 1.1


async def native_oracle(database, *, apart=False):
    """Independent native graph and Store; no registry/adapter/project imports."""
    from typing import TypedDict
    from langgraph.config import get_store
    from langgraph.graph import StateGraph, START, END
    from langgraph.store.sqlite.aio import AsyncSqliteStore

    class State(TypedDict):
        namespace: list[str]
        key: str
        value: dict

    async def remember(state):
        store = get_store()
        await store.aput(tuple(state["namespace"]), state["key"], state["value"])
        return {}

    async with AsyncSqliteStore.from_conn_string(str(database)) as store:
        await store.setup()
        builder = StateGraph(State)
        builder.add_node("remember", remember)
        builder.add_edge(START, "remember")
        builder.add_edge("remember", END)
        graph = builder.compile(store=store)
        for value in SEEDS:
            await graph.ainvoke(value)
            if apart:
                await asyncio.sleep(APART_SECONDS)
    async with AsyncSqliteStore.from_conn_string(str(database)) as store:
        await store.setup()
        rows = item_rows(await store.asearch(tuple(NAMESPACE), filter={"favorite": "blue"}, limit=20, offset=0))
        all_rows = item_rows(await store.asearch(tuple(NAMESPACE), limit=100, offset=0))
        pages = [item_rows(await store.asearch(tuple(NAMESPACE), limit=1, offset=offset)) for offset in (0, 1, 2)]
        fetched = await store.aget(tuple(NAMESPACE), "match")
        namespaces = [list(namespace) for namespace in await store.alist_namespaces(prefix=("prefs",))]
        if P.is_pg():
            # Native AsyncPostgresStore orders `ORDER BY updated_at DESC` with microsecond timestamps: the last write comes
            # first. SQLite's second-resolution timestamps tie, so its order is the scan order. Same items, native PG order.
            rows, all_rows = rows[::-1], all_rows[::-1]
            pages = [all_rows[offset:offset + 1] for offset in (0, 1, 2)]
        return {"filtered": rows, "all": all_rows, "pages": pages,
                "get": fetched.value, "namespaces": sorted(namespaces)}


def expire_row(directory, key, database=None, expected_rows=1):
    """Backdate one stored row's expiry (after the last execution, so it stays unswept). Returns the matched row count."""
    if P.is_pg():
        with P.sync_conn(directory) as connection:
            return connection.execute("UPDATE store SET expires_at = '2000-01-01 00:00:00+00' WHERE key = %s", (key,)).rowcount
    database = database or directory / "store.sqlite3"
    with contextlib.closing(sqlite3.connect(database)) as connection, connection:
        return connection.execute("UPDATE store SET expires_at = '2000-01-01 00:00:00' WHERE key = ?", (key,)).rowcount


def pg_snapshot(directory):
    """Postgres twin of the SQLite file snapshot: every store row and the schema's column and index definitions."""
    with P.sync_conn(directory) as connection:
        present = {row["column_name"] for row in connection.execute(
            "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'store'")}
        # Same columns as the SQLite snapshot; a column the schema has not migrated to yet is NULL.
        columns = ", ".join(name if name in present else "NULL AS " + name
                            for name in ("prefix", "key", "expires_at", "ttl_minutes", "updated_at"))
        rows = ([tuple(row.values()) for row in connection.execute(f"SELECT {columns} FROM store ORDER BY key")]
                if present else None)
        schema = [tuple(row.values()) for row in connection.execute(
            "SELECT 'column', table_name || '.' || column_name, data_type FROM information_schema.columns "
            "WHERE table_schema = current_schema() UNION ALL "
            "SELECT 'index', tablename || '.' || indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() "
            "ORDER BY 1, 2")]
    return (None, rows, schema, None)


def cases():
    class Checks(S.Assertions):
        def seed(self, runtime, values=SEEDS, entry="chosen", *, apart=False):
            for index, value in enumerate(values):
                status, frames = write(runtime, value, entry, "writer-" + str(index))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], {**value, "backend": TTL_BACKEND})
                if apart:
                    time.sleep(APART_SECONDS)

        def search(self, runtime, expected, entry="chosen", **options):
            status, body = exchange(runtime, search_request(entry, **options))
            self.assertEqual(status, 200)  # BASE reaches route-not-found, not SDK/setup failure.
            self.assertEqual(body, {"entryId": entry, "items": expected})
            return body

        def check_ttl_search(self, store_config, expected_keys):
            graphs = {"chosen": "./selected.py:agent"}
            config = {"graphs": graphs, **({"store": store_config} if store_config else {})}
            with S.project(TTL_SOURCE, config=config) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                backend = TTL_BACKEND  # the owned Store always filters expired rows
                for index, value in enumerate(TTL_SEEDS):
                    status, frames = write(runtime, value, thread="writer-" + str(index))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["backend"], backend)
                directory = root / ".data" / "store"
                database = directory / "store.sqlite3"
                # Expire one row after the last execution: it stays on disk, unswept.
                expire_row(directory, "expired", expected_rows=None)

                def snapshot():
                    if P.is_pg():
                        return pg_snapshot(directory)
                    with contextlib.closing(sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)) as reader:
                        rows = reader.execute("SELECT prefix, key, expires_at, ttl_minutes, updated_at "
                                              "FROM store ORDER BY key").fetchall()
                        schema = reader.execute("SELECT type, name, sql FROM sqlite_master ORDER BY name").fetchall()
                    return (database.read_bytes(), rows, schema,
                            sorted(path.name for path in directory.iterdir()))

                before = snapshot()
                self.assertEqual([row[1] for row in before[1]], ["expired", "live", "permanent"])
                self.assertIsNone(next(row for row in before[1] if row[1] == "permanent")[2])
                status, body = exchange(runtime, search_request(filter={}, limit=20))
                self.assertEqual(status, 200)
                self.assertEqual(body["entryId"], "chosen")
                self.assertEqual(sorted(item["key"] for item in body["items"]), expected_keys)
                for item in body["items"]:
                    self.assertEqual(item, {"namespace": NAMESPACE, "key": item["key"],
                                            "value": {"favorite": "blue", "name": item["key"]}})
                # Read-only: no sweep, TTL refresh, index creation or journal file.
                self.assertEqual(snapshot(), before)

        def check_ttl_oversized_search(self, store_config, expired_key, expected):
            # One small and one oversized item; both start live, then one is backdated by SQL (unswept).
            config = {"graphs": GRAPHS, **({"store": store_config} if store_config else {})}
            with S.project(BIG_TTL_SOURCE, config=config) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for index, value in enumerate((SMALL_ITEM, BIG_ITEM)):
                    status, _ = write(runtime, value, thread="writer-" + str(index))
                    self.assertEqual(status, 200)
                self.assertEqual(exchange(runtime, search_request()), (413, {"error": "store_search_too_large"}))
                database = root / ".data" / "store" / "store.sqlite3"
                self.assertEqual(expire_row(database.parent, expired_key, database), 1)
                self.assertEqual(exchange(runtime, search_request()), expected)

    class StoreSearch(Checks):
        def test_filtered_search_reads_real_graph_store(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = asyncio.run(native_oracle(root / "native.sqlite3", apart=True))
                self.seed(runtime, apart=True)
                self.assertEqual([item["key"] for item in expected["all"]], ["other", "match"])  # Newest first.
                self.search(runtime, expected["filtered"])
                # Repeated inspection is read-only; no disappearance/rewrites.
                self.search(runtime, expected["filtered"])
                self.search(runtime, expected["all"], filter={})

        def test_filtered_search_survives_child_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                expected = asyncio.run(native_oracle(root / "native.sqlite3"))["filtered"]
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.seed(runtime)
                    original = runtime.process
                self.assertIsNotNone(original.poll())
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertNotEqual(restarted.process.pid, original.pid)
                    self.search(restarted, expected)  # No graph invocation after restart.

        def test_identical_namespaces_share_one_project_store_across_entries(self):
            # #7826 flips the per-entry expectation: (namespace, key) is one item per project, so the
            # later write wins and every entry's search sees it, before and after a child restart.
            graphs = {entry: "./selected.py:agent" for entry in ("left", "right")}
            with S.project(SOURCE, graphs) as root:
                values = {entry: {"namespace": NAMESPACE, "key": "same-key",
                                 "value": {"favorite": "blue", "owner": entry}}
                          for entry in graphs}
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    for entry, value in values.items():
                        self.seed(runtime, [value], entry)
                    for entry in values:
                        for prefix in (NAMESPACE, ["prefs"], []):
                            self.search(runtime, [values["right"]], entry, namespacePrefix=prefix)
                with S.child(root) as restarted:
                    self.ready(restarted, ["left", "right"])
                    for entry in values:
                        self.search(restarted, [values["right"]], entry, namespacePrefix=[])

        def test_search_pagination_matches_native_store_order(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = asyncio.run(native_oracle(root / "native.sqlite3", apart=True))
                self.seed(runtime, apart=True)
                self.assertEqual([item["key"] for item in expected["all"]], ["other", "match"])  # Newest first.
                for offset, page in enumerate(expected["pages"]):
                    self.search(runtime, page, filter={}, limit=1, offset=offset)
                # Optional filter omitted, not serialized as null.
                body = search_request(limit=100)
                del body["filter"]
                self.assertEqual(exchange(runtime, body), (200, {"entryId": "chosen", "items": expected["all"]}))

        def test_hundred_item_search_executes_one_native_search_with_requested_pagination(self):
            with S.project(COUNTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                values = [{"namespace": NAMESPACE, "key": "item-" + str(index),
                           "value": {"favorite": "blue", "index": index}}
                          for index in range(103)]
                self.seed(runtime, values)
                status, body = exchange(runtime, search_request(limit=100, offset=3))
                self.assertEqual(status, 200)
                self.assertEqual(body["entryId"], "chosen")
                self.assertEqual(len(body["items"]), 100)
                self.assertEqual(len({item["key"] for item in body["items"]}), 100)
                self.assertTrue(all(item in values for item in body["items"]))
                calls = [json.loads(line) for line in (root / "store-search-calls.jsonl").read_text().splitlines()]
                self.assertEqual(calls, [{"limit": 100, "offset": 3}])
                for name in ("store-search-fetches.jsonl", "store-search-decodes.jsonl"):
                    rows = [json.loads(line) for line in (root / name).read_text().splitlines()]
                    self.assertEqual([row["key"] for row in rows], [item["key"] for item in body["items"]])

        def check_search_deadline(self, mode):
            with S.project(DEADLINE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, [SEEDS[0]])
                (root / "store-search-delay").write_text(mode)
                started = monotonic()
                self.assertEqual(exchange(runtime, search_request()),
                                 (504, {"error": "store_search_timeout"}))
                self.assertLess(monotonic() - started, 10)
                self.assertTrue((root / "store-search-delay-settled").exists())
                self.assertEqual(json.loads((root / "store-search-closed.json").read_text()),
                                 {"transaction_open": False, "closed": True})
                # Cleanup is complete before timeout reply; a later native read works.
                self.search(runtime, [SEEDS[0]])

        def test_search_deadline_cancels_a_stalled_search_and_closes_the_transaction(self):
            self.check_search_deadline("async")

        def test_search_deadline_interrupts_sqlite_work_and_closes_the_transaction(self):
            self.check_search_deadline("sqlite")

        def test_empty_store_inspection_creates_no_entry_or_database(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                before = sorted(path.name for path in (root / ".data").iterdir())
                self.search(runtime, [], namespacePrefix=[])
                self.assertEqual(sorted(path.name for path in (root / ".data").iterdir()), before)

        def test_unused_database_inspection_never_calls_setup_or_migrates(self):
            source = SOURCE + '''
from pathlib import Path
from langgraph.store.sqlite.aio import AsyncSqliteStore
async def forbidden_setup(self):
    Path(__file__).with_name("store-search-setup-called").touch()
    raise AssertionError("inspection_must_not_setup_or_migrate")
AsyncSqliteStore.setup = forbidden_setup
''' + ('''
from langgraph.store.postgres.aio import AsyncPostgresStore
AsyncPostgresStore.setup = forbidden_setup
''' if P.is_pg() else "")
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                directory = root / ".data" / "store"
                directory.mkdir(parents=True)
                database = directory / "store.sqlite3"
                database.touch()
                self.search(runtime, [], namespacePrefix=[])
                self.assertEqual(database.stat().st_size, 0)
                self.assertFalse((root / "store-search-setup-called").exists())
                self.assertEqual(sorted(path.name for path in directory.iterdir()), ["store.sqlite3"])
                if P.is_pg():
                    # The Store tables were never created by the inspection (the Postgres twin of "size stays 0").
                    with P.sync_conn(directory) as connection:
                        self.assertIsNone(connection.execute("SELECT to_regclass('store') AS t").fetchone()["t"])

        def test_ttl_entry_search_hides_expired_unswept_items_without_writing(self):
            self.check_ttl_search({"ttl": {"default_ttl": 30, "refresh_on_read": True}},
                                  ["live", "permanent"])

        def test_ttl_entry_search_without_refresh_hides_expired_unswept_items(self):
            self.check_ttl_search({"ttl": {"default_ttl": 30, "refresh_on_read": False}},
                                  ["live", "permanent"])

        def test_ttl_entry_search_skips_an_expired_oversized_item_instead_of_refusing(self):
            # Under store.ttl the size preflight applies the read's live filter: expired means absent, not 413.
            self.check_ttl_oversized_search({"ttl": {"default_ttl": 30, "refresh_on_read": True}}, "big",
                                            (200, {"entryId": "chosen", "items": [SMALL_ITEM]}))

        def test_pending_store_migrations_are_not_applied_by_inspection(self):
            from langgraph.store.sqlite.base import MIGRATIONS

            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                directory = root / ".data" / "store"
                directory.mkdir(parents=True)
                database = directory / "store.sqlite3"
                if P.is_pg():
                    # Postgres twin: the deployment schema holds migration 0 only (store_migrations.v = 0).
                    from langgraph.store.postgres.base import MIGRATIONS as PG_MIGRATIONS
                    database.touch()  # the child's entry scope, as the SQLite fixture creates its file
                    with P.sync_conn(directory) as connection:
                        connection.execute(PG_MIGRATIONS[0])
                        connection.execute("CREATE TABLE store_migrations (v INTEGER PRIMARY KEY)")
                        connection.execute("INSERT INTO store_migrations (v) VALUES (0)")
                    before = pg_snapshot(directory)
                    self.search(runtime, [])
                    self.assertEqual(pg_snapshot(directory), before)
                    return
                with sqlite3.connect(database) as connection:
                    connection.executescript(MIGRATIONS[0])
                    connection.execute("CREATE TABLE store_migrations (v INTEGER PRIMARY KEY)")
                    connection.execute("INSERT INTO store_migrations (v) VALUES (0)")
                before = database.read_bytes()  # Small schema-only fixture, no Store payload reads.
                self.search(runtime, [])
                self.assertEqual(database.read_bytes(), before)

        def locked_pending_store_postgres(self, runtime, directory, database):
            """Postgres twin: migrations 0-2 only, the store table held ACCESS EXCLUSIVE by an open transaction."""
            from langgraph.store.postgres.base import MIGRATIONS as PG_MIGRATIONS
            import psycopg
            database.touch()  # the child's entry scope, as the SQLite fixture creates its file
            with P.sync_conn(directory) as connection:
                # Up to the expires_at column (migration 2), so the read really queries the table; the TTL-sweep index
                # migration stays pending. (A Store still at migration 0 has no expires_at: inspection answers empty.)
                for migration in PG_MIGRATIONS[:3]:
                    connection.execute(migration)
            before = pg_snapshot(directory)
            with P.sync_conn(directory) as locker:
                locker.autocommit = False
                locker.execute("LOCK TABLE store IN ACCESS EXCLUSIVE MODE")
                started = monotonic()
                try:
                    self.assertEqual(exchange(runtime, search_request()), (504, {"error": "store_search_timeout"}))
                    # SQLite refuses a locked file at once (timeout=0); Postgres waits for the lock until the product's own
                    # 5 s search deadline (bootstrap.STORE_SEARCH_SECONDS) and then replies 504: bound = that deadline + slack.
                    self.assertLess(monotonic() - started, 5 + 3)
                finally:
                    locker.rollback()
            self.assertEqual(pg_snapshot(directory), before)
            self.search(runtime, [])
            self.assertEqual(pg_snapshot(directory), before)

        def test_locked_pending_store_returns_bounded_timeout_without_migrating(self):
            from langgraph.store.sqlite.base import MIGRATIONS

            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                directory = root / ".data" / "store"
                directory.mkdir(parents=True)
                database = directory / "store.sqlite3"
                if P.is_pg():
                    return self.locked_pending_store_postgres(runtime, directory, database)
                connection = sqlite3.connect(database)
                try:
                    connection.executescript(MIGRATIONS[0])
                    # Read the bytes BEFORE locking and never while locked: closing ANY descriptor of the file in
                    # this process releases all its POSIX locks (SQLite's documented fcntl caveat), which would
                    # silently drop the EXCLUSIVE lock and let the child read through it.
                    before = database.read_bytes()
                    connection.execute("BEGIN EXCLUSIVE")
                    started = monotonic()
                    self.assertEqual(exchange(runtime, search_request()),
                                     (504, {"error": "store_search_timeout"}))
                    self.assertLess(monotonic() - started, 5)
                finally:
                    connection.rollback()
                    connection.close()
                self.assertEqual(database.read_bytes(), before)
                # Once unlocked it is still unused, not a Store migrated by inspection.
                self.search(runtime, [])
                self.assertEqual(database.read_bytes(), before)

        # Nested-object filters (gap 13a): the search_store path. Each test names its RED.
        NESTED = {"k1": {"n": {"q": 1}}, "k2": {"n": {"q": 3}}, "k3": {"n": {"a": [1, 2]}}, "k4": {"n": {"q": 3, "r": 1}},
                  "k5": {"n": {"a": [1, 2, 3]}}, "k6": {"n": {}}, "k7": {"m": 1}, "k8": {"n": {"q": None}}}

        def nested_values(self):
            return [{"namespace": NAMESPACE, "key": key, "value": value} for key, value in self.NESTED.items()]

        def nested_keys(self, runtime, filter, **options):
            status, body = exchange(runtime, search_request(filter=filter, **options))
            return status, (sorted(item["key"] for item in body["items"]) if status == 200 else body)

        def test_store_nested_filter_subset_search_store(self):
            # RED STORE-NESTED-FILTER-SUBSET-SQLITE / STORE-NESTED-FILTER-SUBSET-POSTGRES (mode by OMEGA_BRIDGE_TEST_POSTGRES).
            # BASE: the route refuses a nested object with 400.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, self.nested_values())
                for filter, expected in (({"n": {"q": 3}}, ["k2", "k4"]), ({"n": {"q": 3, "r": 1}}, ["k4"]),
                                         ({"n": {"a": [1, 2]}}, ["k3"]), ({"n": {"a": [1, 2, 3]}}, ["k5"]),
                                         ({"n": {"a": [2, 1]}}, []), ({"n": {"a": [1]}}, []),
                                         ({"n": {}}, ["k1", "k2", "k3", "k4", "k5", "k6", "k8"]),
                                         ({"n": {"zz": 1}}, []), ({"n": {"q": 3.0}}, ["k2", "k4"]),
                                         ({"n": {"q": "3"}}, []), ({"n": {"q": None}}, ["k8"])):
                    self.assertEqual(self.nested_keys(runtime, filter), (200, expected), filter)

        def test_store_nested_filter_page_search_store(self):
            # RED STORE-NESTED-FILTER-PAGE: limit and offset apply after the filter, inside the one native query.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, self.nested_values())
                status, body = exchange(runtime, search_request(filter={"n": {"q": 3}}, limit=20))
                self.assertEqual(status, 200)
                full = [item["key"] for item in body["items"]]
                self.assertEqual(sorted(full), ["k2", "k4"])
                for offset in (0, 1, 2):
                    status, body = exchange(runtime, search_request(filter={"n": {"q": 3}}, limit=1, offset=offset))
                    self.assertEqual(status, 200)
                    self.assertEqual([item["key"] for item in body["items"]], full[offset:offset + 1])

        def test_store_nested_filter_scope_search_store(self):
            # Guard STORE-NESTED-FILTER-SCOPE (bridge side): a namespace prefix narrows the answer; a sibling's item never appears.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, [*self.nested_values(), {"namespace": ["prefs", "user-b"], "key": "other", "value": {"n": {"q": 3}}}])
                self.assertEqual(self.nested_keys(runtime, {"n": {"q": 3}}), (200, ["k2", "k4"]))

        def test_dotted_namespace_prefix_is_rejected_before_store_access(self):
            with S.project(COUNTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for seeded in (False, True):
                    if seeded:
                        self.seed(runtime, [SEEDS[0]])
                        (root / "store-search-no-fetch").touch()
                    for prefix in (["prefs.user-a"], ["prefs", "user-a.nested"], ["."]):
                        self.assertEqual(exchange(runtime, search_request(namespacePrefix=prefix)),
                                         (400, {"error": "store_search_invalid_request"}))
                    if not seeded:
                        self.assertFalse((root / ".data" / "adapters").exists())
                self.assertFalse((root / "store-search-calls.jsonl").exists())
                self.assertFalse((root / "store-search-forbidden-fetch").exists())

        def check_invalid_native_filters(self, runtime):
            for filter in ({"favorite": {"$unknown": "blue"}}, {"favorite": {"$in": ["blue"]}},
                           {"favorite": {"$eq": "blue", "$unknown": "red"}},
                           {"favorite": {"$eq": "blue", "nested": "blue"}}, {"favorite": {"nested": {"$gt": 1}}},
                           {"favorite": {"a b": "blue"}}, {"favorite color": "blue"}, {"$and": []},
                           # empty dotted-path segments would become invalid SQLite JSON paths ($..)
                           {".": 1}, {"a..b": 1}, {".a": 1}, {"a.": 1}):
                self.assertEqual(exchange(runtime, search_request(filter=filter)),
                                 (400, {"error": "store_search_invalid_request"}))

        def test_invalid_native_filter_is_rejected_for_an_unused_store(self):
            with S.project(COUNTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.check_invalid_native_filters(runtime)
                self.assertFalse((root / ".data" / "adapters").exists())
                self.assertFalse((root / "store-search-calls.jsonl").exists())

        def test_invalid_native_filter_is_rejected_for_an_existing_store(self):
            with S.project(COUNTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, [SEEDS[0]])
                (root / "store-search-no-fetch").touch()
                self.check_invalid_native_filters(runtime)
                self.assertFalse((root / "store-search-calls.jsonl").exists())
                self.assertFalse((root / "store-search-forbidden-fetch").exists())

        def test_all_six_pinned_native_filter_operators_remain_supported(self):
            filters = [("$eq", "favorite", "blue", SEEDS[0]), ("$ne", "favorite", "red", SEEDS[0]),
                       ("$gt", "visits", 1, SEEDS[1]), ("$gte", "visits", 2, SEEDS[1]),
                       ("$lt", "visits", 2, SEEDS[0]), ("$lte", "visits", 1, SEEDS[0])]
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for operator, key, operand, _ in filters:
                    self.search(runtime, [], filter={key: {operator: operand}})
                # Only the immediate field dictionary is an operator map. Operand
                # JSON remains data, even if its keys happen to start with '$'.
                self.search(runtime, [], filter={"favorite": {"$eq": {"$unknown": "blue"}}})
                self.seed(runtime, SEEDS[:2])
                for operator, key, operand, expected in filters:
                    self.search(runtime, [expected], filter={key: {operator: operand}})

        def test_invalid_search_options_are_bounded_before_store_access(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                invalid = [{"namespacePrefix": value} for value in (None, "prefs", [1], [""], ["x\n"], ["x" * 129], ["x"] * 17)]
                invalid += [{"limit": value} for value in (True, 0, -1, 101, 1.5, "2")]
                invalid += [{"offset": value} for value in (True, -1, 10001, 1.5, "2")]
                invalid += [{"filter": value} for value in (None, [], True, {"x": "a" * 65537})]
                invalid += [{"entryId": "missing"}, {"entryId": []}, {"unknown": True}]
                for options in invalid:
                    self.assertEqual(exchange(runtime, search_request(**options)),
                                     (400, {"error": "store_search_invalid_request"}))
                self.search(runtime, [])
                self.assertFalse((root / ".data" / "adapters").exists())

        def test_store_file_symlink_is_refused_for_every_entry(self):
            graphs = {entry: "./selected.py:agent" for entry in ("left", "right")}
            if P.is_pg():
                return  # no store file exists under Postgres: the deployment schema is the Store
            with S.project(SOURCE, graphs) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.seed(runtime, [SEEDS[0]], "left")
                database = root / ".data" / "store" / "store.sqlite3"
                moved = root / "moved-store.sqlite3"
                database.rename(moved)
                database.symlink_to(moved)
                for entry in graphs:
                    self.assertEqual(exchange(runtime, search_request(entry)),
                                     (500, {"error": "store_search_failed"}))

        def test_large_result_returns_bounded_refusal_not_partial_items(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                values = [{"namespace": NAMESPACE, "key": key,
                           "value": {"favorite": "blue", "large": "x" * 600000}}
                          for key in ("large-a", "large-b")]
                self.seed(runtime, values)
                self.assertEqual(exchange(runtime, search_request()),
                                 (413, {"error": "store_search_too_large"}))
                status, page = exchange(runtime, search_request(limit=1))
                self.assertEqual(status, 200)
                self.assertEqual(page["entryId"], "chosen")
                self.assertEqual(len(page["items"]), 1)
                self.assertIn(page["items"][0], values)

        def test_reply_cap_stops_native_search_before_retrieving_the_remaining_page(self):
            with S.project(COUNTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                values = [{"namespace": NAMESPACE, "key": "large-" + str(index),
                           "value": {"favorite": "blue", "large": "x" * 300000}}
                          for index in range(12)]
                self.seed(runtime, values)
                self.assertEqual(exchange(runtime, search_request(limit=100)),
                                 (413, {"error": "store_search_too_large"}))
                calls = [json.loads(line) for line in (root / "store-search-calls.jsonl").read_text().splitlines()]
                self.assertEqual(calls, [{"limit": 100, "offset": 0}])
                # Three items fit; only the fourth may be fetched/decoded to discover
                # overflow. The remaining eight must never be materialized in Python.
                for name in ("store-search-fetches.jsonl", "store-search-decodes.jsonl"):
                    self.assertEqual(len((root / name).read_text().splitlines()), 4)

        def test_reply_cap_refuses_one_oversized_native_item(self):
            # Expand inside the real graph so the write request itself stays under 1 MiB.
            source = COUNTED_SOURCE.replace(
                '    await store.aput(tuple(state["namespace"]), state["key"], state["value"])',
                '    value = {"favorite": "blue", "large": "x" * (8 * 1048576)}\n'
                '    await store.aput(tuple(state["namespace"]), state["key"], value)')
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, [SEEDS[0]])
                (root / "store-search-no-fetch").touch()
                for options in ({"limit": 100}, {"filter": {"favorite": "red"}}, {"offset": 9999}):
                    # The safe preflight covers the whole prefix, before native
                    # JSON filters can parse an excluded oversized value as well.
                    self.assertEqual(exchange(runtime, search_request(**options)),
                                     (413, {"error": "store_search_too_large"}))
                self.assertFalse((root / "store-search-forbidden-fetch").exists())
                self.assertFalse((root / "store-search-calls.jsonl").exists())

        def test_snapshot_keeps_items_when_an_earlier_item_is_deleted_between_fetches(self):
            values = [SEEDS[0], SEEDS[1], {**SEEDS[0], "key": "third"}]
            with S.project(SNAPSHOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, values)
                # Establish the SDK's actual order, including ties, before arming the write.
                status, initial = exchange(runtime, search_request(filter={}))
                self.assertEqual(status, 200)
                expected = initial["items"]
                self.assertEqual(len(expected), 3)
                self.assertEqual({item["key"] for item in expected}, {item["key"] for item in values})
                (root / "store-search-delete.json").write_text(json.dumps(expected[0]))
                # The wrapper waits for a separate native Store delete to commit after fetch 1.
                self.search(runtime, expected, filter={})
                self.assertTrue((root / "store-search-write-committed").exists())
                self.search(runtime, expected[1:], filter={})

        def test_exponent_filter_uses_wire_bytes_at_the_64_kib_boundary(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                compact = '{"numbers":[' + ','.join(['1e-7'] * 12000) + '],"padding":""}'
                for size in (65535, 65536, 65537):
                    wire_filter = compact.replace('"padding":""', '"padding":"' + 'x' * (size - len(compact)) + '"')
                    self.assertEqual(len(wire_filter.encode()), size)
                    # Python's exponent spelling adds a byte per number; TS sends 1e-7.
                    self.assertGreater(len(json.dumps(json.loads(wire_filter), separators=(",", ":")).encode()), 65536)
                    raw = json.dumps(search_request(filter={}), separators=(",", ":")).replace(
                        '"filter":{}', '"filter":' + wire_filter).encode()
                    expected = ((200, {"entryId": "chosen", "items": []}) if size <= 65536
                                else (400, {"error": "store_search_invalid_request"}))
                    self.assertEqual(exchange(runtime, None, raw_body=raw), expected)
                self.assertFalse((root / ".data" / "adapters").exists())

        def test_native_empty_string_key_round_trips_store_search(self):
            value = {"namespace": NAMESPACE, "key": "", "value": {"favorite": "blue"}}
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, [value])
                self.search(runtime, [value])

        def test_own_store_aliased_entries_search_one_deployment_store(self):
            # #7828 flips the 409 store_search_unsupported: an own Store is replaced by the one project Store.
            source = SOURCE.replace("agent = builder.compile()", '''from langgraph.store.memory import InMemoryStore
shared = InMemoryStore()
agent = builder.compile(store=shared)''')
            with S.project(source, {entry: "./selected.py:agent" for entry in ("left", "right")}) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                for entry in ("left", "right"):
                    self.assertEqual(exchange(runtime, search_request(entry)), (200, {"entryId": entry, "items": []}))

    class StoreSearchControls(Checks):
        def test_native_search_reopens_filters_paginates_and_isolates_namespaces(self):
            with S.project() as root:
                rows = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.assertEqual(rows["filtered"], [SEEDS[0]])
                self.assertEqual(rows["get"], SEEDS[0]["value"])
                self.assertEqual(rows["namespaces"], [NAMESPACE, ["prefs", "user-b"]])
                self.assertEqual(rows["pages"][0] + rows["pages"][1], rows["all"])
                self.assertEqual(rows["pages"][2], [])

        def test_entry_without_ttl_search_hides_past_expiry_values(self):
            # #7828 flips "no store.ttl: no live-row filter": the owned Store always hides an expired row (keep-off K2).
            self.check_ttl_search(None, ["live", "permanent"])

        def test_ttl_entry_search_still_refuses_a_live_oversized_item(self):
            self.check_ttl_oversized_search({"ttl": {"default_ttl": 30, "refresh_on_read": True}}, "small",
                                            (413, {"error": "store_search_too_large"}))

        def test_entry_without_ttl_search_ignores_an_expired_oversized_item(self):
            # #7828: without store.ttl the live-row filter still applies, so an expired oversized row cannot force a 413.
            self.check_ttl_oversized_search(None, "big", (200, {"entryId": "chosen", "items": [SMALL_ITEM]}))

        def test_graph_store_writes_still_use_existing_native_backend(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = write(runtime, SEEDS[0])
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], {**SEEDS[0], "backend": TTL_BACKEND})

        def test_search_authentication_precedes_routing(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(exchange(runtime, search_request(), authorized=False),
                                 (401, {"error": "Unauthorized"}))

    return StoreSearch, StoreSearchControls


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
    spec = importlib.util.spec_from_file_location("_store_search_selection", selection)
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
                native_rows = asyncio.run(native_oracle(root / "native-preflight.sqlite3"))
            if native_rows["filtered"] != [SEEDS[0]] or len(native_rows["all"]) != 2:
                raise RuntimeError("native_search_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-store-search-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_search_oracle": native_rows,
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
        print("SETUP_ERROR store_search_fixture", flush=True)
        raise SystemExit(2)
