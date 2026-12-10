"""Cloud-only read-only Store namespace listing and single-item get, using the installed child and pinned SDK.

Tests are authored before product changes: on e604e3d3 the child answers both POST routes with 404 Not found
(bootstrap.py do_POST only routes /omega-bridge/v1/store/search). The native SDK oracle runs on an independent
database with the same seeds. No models/external network, replacement server or Studio proof.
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
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
BRIDGE_ROOT = None
GRAPHS = {"chosen": "./selected.py:agent"}
TTL = {"default_ttl": 30, "refresh_on_read": True}
TTL_CONFIG = {"graphs": GRAPHS, "store": {"ttl": TTL}}
PAST = "2000-01-01 00:00:00"
SEEDS = [
    {"namespace": ["prefs", "user-a"], "key": "match", "value": {"favorite": "blue", "visits": 1}},
    {"namespace": ["prefs", "user-a"], "key": "other", "value": {"favorite": "red"}},
    {"namespace": ["prefs", "user-b"], "key": "sibling", "value": {"favorite": "blue"}},
    {"namespace": ["prefs", "user-a", "deep"], "key": "nested", "value": {"depth": 3}},
    {"namespace": ["docs", "user-a"], "key": "readme", "value": {"title": "hi"}},
    {"namespace": ["docs"], "key": "", "value": {"empty_key": True}},
]
# (wire options, native alist_namespaces keyword arguments)
NAMESPACE_CASES = [
    ({}, {}),
    ({"prefix": ["prefs"]}, {"prefix": ("prefs",)}),
    ({"suffix": ["user-a"]}, {"suffix": ("user-a",)}),
    ({"prefix": ["prefs"], "suffix": ["deep"]}, {"prefix": ("prefs",), "suffix": ("deep",)}),
    ({"prefix": ["*", "user-a"]}, {"prefix": ("*", "user-a")}),
    ({"maxDepth": 1}, {"max_depth": 1}),
    ({"prefix": ["prefs"], "maxDepth": 2}, {"prefix": ("prefs",), "max_depth": 2}),
    ({"limit": 1, "offset": 0}, {"limit": 1, "offset": 0}),
    ({"limit": 2, "offset": 1}, {"limit": 2, "offset": 1}),
    ({"limit": 2, "offset": 100}, {"limit": 2, "offset": 100}),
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
SETUP_FORBIDDEN_SOURCE = SOURCE + '''
from langgraph.store.sqlite.aio import AsyncSqliteStore
from pathlib import Path
_native_setup = AsyncSqliteStore.setup
async def forbidden_setup(self):
    if Path(__file__).with_name("store-reads-no-setup").exists():
        Path(__file__).with_name("store-reads-setup-called").touch()
        raise AssertionError("read_only_store_route_called_setup")
    return await _native_setup(self)
AsyncSqliteStore.setup = forbidden_setup
try:
    from langgraph.store.postgres.aio import AsyncPostgresStore
except ImportError:
    pass
else:
    _native_pg_setup = AsyncPostgresStore.setup
    async def forbidden_pg_setup(self):
        if Path(__file__).with_name("store-reads-no-setup").exists():
            Path(__file__).with_name("store-reads-setup-called").touch()
            raise AssertionError("read_only_store_route_called_setup")
        return await _native_pg_setup(self)
    AsyncPostgresStore.setup = forbidden_pg_setup
'''


def BACKEND():
    return "AsyncPostgresStore" if P.is_pg() else "TTLStore"


def namespaces_request(entry="chosen", **changes):
    return {"entryId": entry, "limit": 100, "offset": 0, **changes}


def item_request(entry="chosen", **changes):
    return {"entryId": entry, "namespace": ["prefs", "user-a"], "key": "match", **changes}


def exchange(runtime, route, body, *, authorized=True, raw_body=None):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    headers = {"Content-Type": "application/json"}
    if authorized:
        headers["Authorization"] = "Bearer " + runtime.token
    try:
        connection.request("POST", "/omega-bridge/v1/store/" + route,
                           json.dumps(body, allow_nan=False).encode() if raw_body is None else raw_body, headers)
        response = connection.getresponse()
        payload = response.read(1048577)
        if len(payload) > 1048576:
            raise AssertionError("store_read_response_unbounded")
        try:
            return response.status, json.loads(payload)
        except ValueError:
            return response.status, payload.decode("utf-8", "replace")
    finally:
        connection.close()


def write(runtime, value, entry="chosen", thread="writer"):
    old = S.INPUT
    S.INPUT = value
    try:
        return S.request(runtime, entry, thread=thread)
    finally:
        S.INPUT = old


async def native_oracle(database, seeds=SEEDS):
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
        await get_store().aput(tuple(state["namespace"]), state["key"], state["value"])
        return {}

    async with AsyncSqliteStore.from_conn_string(str(database)) as store:
        await store.setup()
        builder = StateGraph(State)
        builder.add_node("remember", remember)
        builder.add_edge(START, "remember")
        builder.add_edge("remember", END)
        graph = builder.compile(store=store)
        for value in seeds:
            await graph.ainvoke(value)
    async with AsyncSqliteStore.from_conn_string(str(database)) as store:
        await store.setup()
        namespaces = []
        for _, native in NAMESPACE_CASES:
            options = {"limit": 100, "offset": 0, **native}
            namespaces.append([list(namespace) for namespace in await store.alist_namespaces(**options)])
        items = {}
        for seed in seeds:
            found = await store.aget(tuple(seed["namespace"]), seed["key"])
            items[json.dumps([seed["namespace"], seed["key"]])] = None if found is None else {
                "namespace": list(found.namespace), "key": found.key, "value": found.value}
        missing = await store.aget(("prefs", "user-a"), "absent")
        return {"namespaces": namespaces, "items": items, "missing": missing}


def cases():
    class Checks(S.Assertions):
        def seed(self, runtime, values=SEEDS, entry="chosen"):
            for index, value in enumerate(values):
                status, frames = write(runtime, value, entry, "writer-" + str(index))
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], {**value, "backend": BACKEND()})

        def store_database(self, root):
            if P.is_pg():
                # Postgres: the deployment's `store` table replaces store.sqlite3; the data root identifies the deployment.
                self.assertIsNotNone(P.target(root / ".data"))
                return root / ".data"
            databases = sorted((root / ".data").rglob("store.sqlite3"))
            self.assertEqual(len(databases), 1)
            return databases[0]

        def pg_store_rows(self, root):
            """None while the deployment has no `store` table, else every row (sorted, JSON-stable)."""
            with P.sync_conn(root / ".data") as connection:
                if not P._present(connection, "store"):
                    return None
                return sorted(json.dumps(dict(row), sort_keys=True, default=str) for row in connection.execute("SELECT * FROM store"))

        def has_store(self, root):
            if P.is_pg():
                return bool(self.pg_store_rows(root))
            return any(name.endswith("store.sqlite3") for name in self.store_files(root))

        def expire(self, root, *keys):
            # Expiration is forced with SQL, never sleeps; reads never sweep, so the rows stay on disk.
            if P.is_pg():
                with P.sync_conn(root / ".data") as connection:
                    for key in keys:
                        self.assertEqual(connection.execute("UPDATE store SET expires_at = %s::timestamptz WHERE key = %s",
                                                            (PAST + "+00", key)).rowcount, 1, key)
                return
            import sqlite3
            with contextlib.closing(sqlite3.connect(self.store_database(root))) as connection, connection:
                for key in keys:
                    self.assertEqual(connection.execute("UPDATE store SET expires_at = ? WHERE key = ?",
                                                        (PAST, key)).rowcount, 1, key)

        def store_files(self, root):
            # Every path the child keeps, so an unused-Store read that made a scope directory is caught too.
            found = sorted(str(path.relative_to(root)) for path in (root / ".data").rglob("*")
                           if path.is_dir() or path.name.startswith("store.sqlite3"))
            if P.is_pg():
                found.append("pg-store-rows:" + json.dumps(self.pg_store_rows(root)))
            return found

    class StoreReads(Checks):
        def test_namespace_listing_matches_native_sdk_for_prefix_suffix_depth_and_pages(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.seed(runtime)
                for (options, _), namespaces in zip(NAMESPACE_CASES, expected["namespaces"]):
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request(**options)),
                                     (200, {"entryId": "chosen", "namespaces": namespaces}), options)

        def test_get_item_returns_the_native_item_or_404(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.assertIsNone(expected["missing"])
                self.seed(runtime)
                for seed in SEEDS:
                    item = expected["items"][json.dumps([seed["namespace"], seed["key"]])]
                    self.assertEqual(item, seed)
                    self.assertEqual(exchange(runtime, "item", item_request(namespace=seed["namespace"], key=seed["key"])),
                                     (200, {"entryId": "chosen", "item": item}))
                for namespace, key in ((["prefs", "user-a"], "absent"), (["prefs"], "match"), (["nope"], "match")):
                    self.assertEqual(exchange(runtime, "item", item_request(namespace=namespace, key=key)),
                                     (404, {"error": "store_item_not_found"}))

        def test_reads_of_an_unused_store_create_no_entry_or_database(self):
            with S.project(SETUP_FORBIDDEN_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                (root / "store-reads-no-setup").touch()
                before = self.store_files(root)
                self.assertEqual(exchange(runtime, "namespaces", namespaces_request()),
                                 (200, {"entryId": "chosen", "namespaces": []}))
                self.assertEqual(exchange(runtime, "item", item_request()), (404, {"error": "store_item_not_found"}))
                self.assertEqual(self.store_files(root), before)
                self.assertFalse((root / "store-reads-setup-called").exists())

        def test_reads_never_change_the_store_files(self):
            with S.project(SETUP_FORBIDDEN_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime)
                (root / "store-reads-no-setup").touch()
                files = self.store_files(root)
                stored = [name for name in files if not name.startswith("pg-store-rows:") and (root / name).is_file()]
                self.assertTrue(self.has_store(root) if P.is_pg() else any(name.endswith("store.sqlite3") for name in stored))
                before = {name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in stored}
                for _ in range(2):
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request())[0], 200)
                    self.assertEqual(exchange(runtime, "item", item_request())[0], 200)
                    self.assertEqual(exchange(runtime, "item", item_request(key="absent"))[0], 404)
                self.assertEqual(self.store_files(root), files)
                self.assertEqual({name: hashlib.sha256((root / name).read_bytes()).hexdigest() for name in stored}, before)
                self.assertFalse((root / "store-reads-setup-called").exists())

        def test_reads_see_the_whole_project_store_from_every_entry(self):
            # #7826 flips the per-entry boundary: one Store per project, read through any entry.
            graphs = {entry: "./selected.py:agent" for entry in ("left", "right")}
            with S.project(SOURCE, graphs) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                values = {"left": {"namespace": ["only", "left"], "key": "k", "value": {"owner": "left"}},
                          "right": {"namespace": ["only", "right"], "key": "k", "value": {"owner": "right"}}}
                for entry, value in values.items():
                    self.seed(runtime, [value], entry)
                everything = sorted(value["namespace"] for value in values.values())
                for entry in values:
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request(entry)),
                                     (200, {"entryId": entry, "namespaces": everything}))
                    for value in values.values():
                        self.assertEqual(exchange(runtime, "item", item_request(entry, namespace=value["namespace"], key="k")),
                                         (200, {"entryId": entry, "item": value}))

        def test_invalid_read_requests_are_rejected_before_store_access(self):
            with S.project(SETUP_FORBIDDEN_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                (root / "store-reads-no-setup").touch()
                bad_namespaces = [
                    {"prefix": ["prefs.user-a"]}, {"suffix": [""]}, {"prefix": "prefs"}, {"suffix": ["x\n"]},
                    {"prefix": ["x"] * 17}, {"maxDepth": 0}, {"maxDepth": 17}, {"maxDepth": True}, {"maxDepth": None},
                    {"limit": 0}, {"limit": 101}, {"limit": True}, {"offset": -1}, {"offset": 10001}, {"extra": 1},
                    {"entryId": "missing"},
                ]
                for change in bad_namespaces:
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request(**change)),
                                     (400, {"error": "store_read_invalid_request"}), change)
                for missing in ("limit", "offset", "entryId"):
                    body = namespaces_request()
                    del body[missing]
                    self.assertEqual(exchange(runtime, "namespaces", body), (400, {"error": "store_read_invalid_request"}))
                bad_items = [
                    {"namespace": []}, {"namespace": ["prefs.user-a"]}, {"namespace": ["x"] * 17}, {"namespace": "prefs"},
                    {"key": 1}, {"key": None}, {"key": "k" * 1025}, {"extra": 1}, {"entryId": "missing"},
                ]
                for change in bad_items:
                    self.assertEqual(exchange(runtime, "item", item_request(**change)),
                                     (400, {"error": "store_read_invalid_request"}), change)
                for route in ("namespaces", "item"):
                    self.assertEqual(exchange(runtime, route, None, raw_body=b"{"), (400, {"error": "store_read_invalid_request"}))
                self.assertFalse(self.has_store(root))
                self.assertFalse((root / "store-reads-setup-called").exists())

        def test_oversized_item_returns_a_bounded_refusal(self):
            # The run request itself is bounded at 1 MiB, so the graph expands a small input into the large value.
            source = SOURCE.replace('state["value"])', '{"data": "x" * state["value"]["repeat"]})')
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, _ = write(runtime, {"namespace": ["big"], "key": "blob", "value": {"repeat": 1048600}})
                self.assertEqual(status, 200)
                self.assertEqual(exchange(runtime, "item", item_request(namespace=["big"], key="blob")),
                                 (413, {"error": "store_read_too_large"}))
                self.assertEqual(exchange(runtime, "namespaces", namespaces_request()),
                                 (200, {"entryId": "chosen", "namespaces": [["big"]]}))

        def test_oversized_namespace_label_returns_a_bounded_refusal(self):
            # A label longer than 1 MiB is refused by a length-only check, before any row reaches Python.
            source = SOURCE.replace('tuple(state["namespace"])', '(state["namespace"][0] * state["value"]["repeat"],)') + '''
from pathlib import Path
from langgraph.store.sqlite import base as native_base
_decode, _match = native_base._decode_ns_text, native_base._namespace_match
def _seen(text):
    if text is not None and len(text) > 1048576:
        Path(__file__).with_name("store-reads-label-loaded").touch()
def decode(text):
    _seen(text)
    return _decode(text)
def match(prefix, pattern):
    _seen(prefix)
    return _match(prefix, pattern)
native_base._decode_ns_text, native_base._namespace_match = decode, match
'''
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, _ = write(runtime, {"namespace": ["x"], "key": "k", "value": {"repeat": 1048600}})
                self.assertEqual(status, 200)
                for options in ({}, {"suffix": ["x"]}, {"prefix": ["*"]}, {"maxDepth": 1}):
                    # Native Postgres cannot hold the row at all (its prefix index refuses a label over 8191 bytes,
                    # ProgramLimitExceeded), so the listing is empty and there is nothing oversized to refuse.
                    expected = ((200, {"entryId": "chosen", "namespaces": []}) if P.is_pg()
                                else (413, {"error": "store_read_too_large"}))
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request(**options)), expected, options)
                self.assertFalse((root / "store-reads-label-loaded").exists())

        def test_expired_oversized_item_answers_404_under_store_ttl(self):
            # The size preflight must apply the same expiry filter as the TTL-aware GET: expired means absent.
            source = SOURCE.replace('state["value"])', '{"data": "x" * state["value"]["repeat"]})')
            with S.project(source, config=TTL_CONFIG) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, _ = write(runtime, {"namespace": ["big"], "key": "blob", "value": {"repeat": 1048600}})
                self.assertEqual(status, 200)
                self.assertEqual(exchange(runtime, "item", item_request(namespace=["big"], key="blob")),
                                 (413, {"error": "store_read_too_large"}))
                self.expire(root, "blob")
                self.assertEqual(exchange(runtime, "item", item_request(namespace=["big"], key="blob")),
                                 (404, {"error": "store_item_not_found"}))
                self.assertEqual(exchange(runtime, "namespaces", namespaces_request()),
                                 (200, {"entryId": "chosen", "namespaces": []}))

        def test_expired_oversized_namespace_label_is_not_refused_under_store_ttl(self):
            source = SOURCE.replace('tuple(state["namespace"])', '(state["namespace"][0] * state["value"]["repeat"],)')
            with S.project(source, config=TTL_CONFIG) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, _ = write(runtime, {"namespace": ["x"], "key": "k", "value": {"repeat": 1048600}})
                self.assertEqual(status, 200)
                self.assertEqual(exchange(runtime, "namespaces", namespaces_request()),
                                 (200, {"entryId": "chosen", "namespaces": []}) if P.is_pg()  # native Postgres cannot hold it
                                 else (413, {"error": "store_read_too_large"}))
                if P.is_pg():
                    return
                self.expire(root, "k")
                for options in ({}, {"suffix": ["x"]}, {"prefix": ["*"]}, {"maxDepth": 1}):
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request(**options)),
                                     (200, {"entryId": "chosen", "namespaces": []}), options)

        def test_namespace_listing_omits_namespaces_whose_items_all_expired(self):
            with S.project(SOURCE, config=TTL_CONFIG) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                values = [{"namespace": ["a", "dead"], "key": "dead", "value": {"n": 1}},
                          {"namespace": ["b", "live"], "key": "live", "value": {"n": 2}},
                          {"namespace": ["c", "mixed"], "key": "gone", "value": {"n": 3}},
                          {"namespace": ["c", "mixed"], "key": "kept", "value": {"n": 4}}]
                for index, value in enumerate(values):
                    self.assertEqual(write(runtime, value, thread="writer-" + str(index))[0], 200)
                self.expire(root, "dead", "gone")
                for options, namespaces in (({}, [["b", "live"], ["c", "mixed"]]), ({"maxDepth": 1}, [["b"], ["c"]]),
                                            ({"prefix": ["a"]}, []), ({"suffix": ["dead"]}, []),
                                            ({"limit": 1}, [["b", "live"]])):
                    self.assertEqual(exchange(runtime, "namespaces", namespaces_request(**options)),
                                     (200, {"entryId": "chosen", "namespaces": namespaces}), options)
                self.assertEqual(exchange(runtime, "item", item_request(namespace=["a", "dead"], key="dead")),
                                 (404, {"error": "store_item_not_found"}))
                self.assertEqual(exchange(runtime, "item", item_request(namespace=["c", "mixed"], key="kept")),
                                 (200, {"entryId": "chosen", "item": values[3]}))

        def test_ttl_get_query_keeps_the_base_get_columns_with_refresh_on_read(self):
            # get_store_item maps row[0..3] by the base GET column order; the TTL-aware query must keep it.
            import sqlite3
            spec = importlib.util.spec_from_file_location("_store_reads_ttl", Path(BRIDGE_ROOT) / "omega_bridge" / "store_ttl.py")
            store_ttl = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(store_ttl)

            async def columns(copy):
                import aiosqlite
                from langgraph.store.base import GetOp
                from langgraph.store.sqlite.aio import AsyncSqliteStore
                found = {}
                async with aiosqlite.connect(copy, isolation_level=None) as connection:
                    for name, store in (("base", AsyncSqliteStore(connection)),
                                        ("ttl", store_ttl.TTLStore(connection, ttl=dict(TTL)))):
                        queries = store._get_batch_GET_ops_queries([(0, GetOp(("prefs", "user-a"), "match", refresh_ttl=False))])
                        self.assertEqual([query.kind for query in queries], ["get"], name)
                        async with connection.execute(queries[0].query, queries[0].params) as cursor:
                            found[name] = ([column[0] for column in cursor.description], await cursor.fetchall())
                return found

            if P.is_pg():
                return self.pg_ttl_get_columns()
            with S.project(SOURCE, config=TTL_CONFIG) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(write(runtime, SEEDS[0])[0], 200)
                database = self.store_database(root)
                select = "SELECT expires_at, ttl_minutes FROM store WHERE key = 'match'"
                with contextlib.closing(sqlite3.connect(database)) as connection:
                    before = connection.execute(select).fetchone()
                self.assertIsNotNone(before[0])
                self.assertEqual(before[1], 30)
                # refresh_on_read is configured, yet the read-only GET neither refreshes nor misplaces a column.
                self.assertEqual(exchange(runtime, "item", item_request()), (200, {"entryId": "chosen", "item": SEEDS[0]}))
                copy = root / "columns.sqlite3"
                with contextlib.closing(sqlite3.connect(database)) as connection:
                    self.assertEqual(connection.execute(select).fetchone(), before)
                    with contextlib.closing(sqlite3.connect(copy)) as target:
                        connection.backup(target)
                found = asyncio.run(columns(copy))
            self.assertEqual(found["ttl"], found["base"])
            names, rows = found["ttl"]
            self.assertEqual(names[:4], ["key", "value", "created_at", "updated_at"])
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][0], "match")

        def pg_ttl_get_columns(self):
            # Under Postgres the deployment's one project Store holds every entry's rows under the project scope label.
            ENTRY_LABEL = "e" + hashlib.sha256(b"project").hexdigest()[:32]
            # Postgres has no TTLStore subclass: the SDK's own TTL-aware GET runs. The twin of the SQLite column check
            # runs the native AsyncPostgresStore GET query (refresh_ttl=False) on the child's schema and checks the
            # base column order, and that the bridge's read neither refreshed nor moved the TTL columns.
            async def columns(root):
                from langgraph.store.base import GetOp
                async with P.store(root / ".data") as store:
                    queries = store._get_batch_GET_ops_queries([(0, GetOp((ENTRY_LABEL, "prefs", "user-a"), "match", refresh_ttl=False))])
                    self.assertEqual(len(queries), 1)
                    query, params, _, _ = queries[0]
                    cursor = await store.conn.execute(query, params)
                    return [column.name for column in cursor.description], await cursor.fetchall()

            with S.project(SOURCE, config=TTL_CONFIG) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(write(runtime, SEEDS[0])[0], 200)
                select = "SELECT expires_at, ttl_minutes FROM store WHERE key = 'match'"
                with P.sync_conn(root / ".data") as connection:
                    before = connection.execute(select).fetchone()
                self.assertIsNotNone(before["expires_at"])
                self.assertEqual(before["ttl_minutes"], 30)
                self.assertEqual(exchange(runtime, "item", item_request()), (200, {"entryId": "chosen", "item": SEEDS[0]}))
                with P.sync_conn(root / ".data") as connection:
                    self.assertEqual(connection.execute(select).fetchone(), before)
                names, rows = asyncio.run(columns(root))
            self.assertEqual(names[:4], ["key", "value", "created_at", "updated_at"])
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0]["key"], "match")

        def test_lone_surrogate_key_is_rejected_as_invalid(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, SEEDS[:1])
                for raw in (b'{"entryId": "chosen", "namespace": ["prefs", "user-a"], "key": "\\ud800"}',
                            b'{"entryId": "chosen", "namespace": ["prefs", "user-a"], "key": "a\\udfffb"}',
                            b'{"entryId": "chosen", "namespace": ["prefs", "\\ud800"], "key": "match"}'):
                    self.assertEqual(exchange(runtime, "item", None, raw_body=raw),
                                     (400, {"error": "store_read_invalid_request"}), raw)
                self.assertEqual(exchange(runtime, "item", item_request()), (200, {"entryId": "chosen", "item": SEEDS[0]}))

        def test_own_store_graph_is_served_from_the_deployment_store(self):
            # #7828 flips the old 409 store_read_unsupported: an own Store is replaced, so its reads are the project Store's.
            source = SOURCE.replace("agent = builder.compile()",
                                    "from langgraph.store.memory import InMemoryStore\nagent = builder.compile(store=InMemoryStore())")
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(exchange(runtime, "item", item_request())[0], 404)  # unused store: missing, not refused
                self.assertEqual(exchange(runtime, "namespaces", namespaces_request())[0], 200)

    class StoreReadControls(Checks):
        # Authentication already precedes routing on base; these routes must keep it.
        def test_read_authentication_precedes_routing(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(exchange(runtime, "namespaces", namespaces_request(), authorized=False),
                                 (401, {"error": "Unauthorized"}))
                self.assertEqual(exchange(runtime, "item", item_request(), authorized=False),
                                 (401, {"error": "Unauthorized"}))

        def test_native_oracle_lists_filters_and_gets(self):
            with S.project() as root:
                rows = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.assertIn(["prefs", "user-a", "deep"], rows["namespaces"][0])
                self.assertEqual(rows["namespaces"][5], [["docs"], ["prefs"]])
                self.assertEqual(rows["items"][json.dumps([["docs"], ""])], SEEDS[5])
                self.assertIsNone(rows["missing"])

        def test_store_search_route_is_unchanged(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.seed(runtime, SEEDS[:1])
                body = {"entryId": "chosen", "namespacePrefix": ["prefs"], "limit": 10, "offset": 0}
                self.assertEqual(exchange(runtime, "search", body), (200, {"entryId": "chosen", "items": [SEEDS[0]]}))

    return StoreReads, StoreReadControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    global BRIDGE_ROOT
    BRIDGE_ROOT = args.bridge_root
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_store_reads_selection", selection)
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
    record = {"schema": "langgraph-store-reads-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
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
        print("SETUP_ERROR store_reads_fixture", flush=True)
        raise SystemExit(2)
