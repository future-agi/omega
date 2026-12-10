"""Deterministic adapter TTL checks against the installed SQLite SDK, no network.

Run: PYTHONPATH=sdks/python $HOME/py312/bin/python -m unittest \
    omega_bridge.test_langgraph_store_ttl
Expiration is forced with SQL, never sleeps. This is local SQLite unit evidence,
not live-provider or full bridge/UI evidence.
"""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager, closing, contextmanager
from functools import partialmethod
import importlib
import json
from pathlib import Path
import re
import sqlite3
import sys
from tempfile import TemporaryDirectory
class Agent:
    store = None
import unittest
from unittest.mock import patch

from langgraph.store.sqlite.aio import AsyncSqliteStore

from omega_bridge.adapters import langgraph as adapter
from omega_bridge.registry import selected_catalog

TTL = {"default_ttl": 30, "refresh_on_read": True}
NS = ("prefs", "user")
VALUE = {"favorite": "blue"}
PAST = "2000-01-01 00:00:00"
MAX_TTL = 52_560_000  # 100 years of minutes; Studio mirrors this bound.
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    value: str
builder = StateGraph(State)
builder.add_node("memory", lambda state: {})
builder.add_edge(START, "memory")
builder.add_edge("memory", END)
agent = builder.compile()
'''


# A deterministic local embedder for the store.ttl + store.index combination.
EMBED_NAME = "ttl_fixture_embed"
EMBED_SOURCE = '''def embed(texts):
    vectors = {"north": [1.0, 0.0], "diagonal": [0.6, 0.8], "south": [-1.0, 0.0]}
    return [vectors[text] for text in texts]
'''
INDEX = {"embed": f"./{EMBED_NAME}.py:embed", "dims": 2, "fields": ["text"]}


@contextmanager
def selected_project(store_config=None):
    with TemporaryDirectory(prefix="omega-store-ttl-") as directory:
        root = Path(directory)
        name = "ttl_fixture_graph"
        (root / (name + ".py")).write_text(SOURCE)
        (root / (EMBED_NAME + ".py")).write_text(EMBED_SOURCE)
        document = {"graphs": {"chosen": f"./{name}.py:agent"}}
        if store_config is not None:
            document["store"] = store_config
        config = root / "langgraph.json"
        config.write_text(json.dumps(document))
        sys.path.insert(0, str(root))
        importlib.invalidate_caches()
        try:
            yield root, config
        finally:
            sys.path.remove(str(root))
            sys.modules.pop(name, None)
            sys.modules.pop(EMBED_NAME, None)


class StoreTTLConfigTests(unittest.TestCase):
    def test_selected_catalog_transports_default_ttl_and_refresh_on_read(self):
        for refresh in (False, True):
            ttl = {"default_ttl": 30, "refresh_on_read": refresh}
            with self.subTest(refresh=refresh), selected_project({"ttl": ttl}) as (root, config):
                graph = selected_catalog(root, config, [adapter])["chosen"][2]
                self.assertEqual(getattr(adapter, "_STORE_TTL", {}).get(graph), ttl)
                self.assertIsNone(graph.store)

    def test_absent_ttl_does_not_configure_graph(self):
        with selected_project() as (root, config):
            graph = selected_catalog(root, config, [adapter])["chosen"][2]
            self.assertIsNone(getattr(adapter, "_STORE_TTL", {}).get(graph))

    def test_other_store_keys_are_rejected_before_import(self):
        for extra in ({"index": {}}, {"backend": "sqlite"}, {"unknown": True}):
            with self.subTest(extra=extra), selected_project({"ttl": TTL, **extra}) as (root, config):
                with self.assertRaises(ValueError):
                    selected_catalog(root, config, [adapter])
                self.assertNotIn("ttl_fixture_graph", sys.modules)

    def test_default_ttl_maximum_is_enforced_before_import(self):
        with selected_project({"ttl": {"default_ttl": MAX_TTL}}) as (root, config):
            graph = selected_catalog(root, config, [adapter])["chosen"][2]
            self.assertEqual(getattr(adapter, "_STORE_TTL", {}).get(graph), {"default_ttl": MAX_TTL})
        for minutes in (MAX_TTL + 1, 1e300, 10 ** 400):
            with self.subTest(minutes=minutes), selected_project({"ttl": {"default_ttl": minutes}}) as (root, config):
                with self.assertRaises(ValueError):
                    selected_catalog(root, config, [adapter])
                self.assertNotIn("ttl_fixture_graph", sys.modules)


class StoreTTLTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.directory = TemporaryDirectory(prefix="omega-store-ttl-")
        self.addCleanup(self.directory.cleanup)
        self.state = {"dataDir": self.directory.name}
        self.database = Path(self.directory.name) / "store.sqlite3"
        self.stores = []

    async def asyncTearDown(self):
        # Contain the baseline SDK's leaked batch task after a RED assertion.
        # Lifecycle tests assert completion BEFORE this fallback cleanup runs.
        tasks = {getattr(store, name, None) for store in self.stores
                 for name in ("_task", "_ttl_sweeper_task")}
        tasks.discard(None)
        for task in tasks:
            if not task.done():
                task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    @asynccontextmanager
    async def execution(self, ttl=TTL):
        agent = Agent()
        if ttl is not None:
            setter = getattr(adapter, "_set_store_ttl", lambda *_: None)
            setter(agent, dict(ttl))
        async with adapter._execution_store(agent, self.state) as store:
            self.stores.append(store)
            self.assertIsInstance(store, AsyncSqliteStore)
            yield store

    async def row(self, store, key="item"):
        async with store.conn.execute(
                "SELECT expires_at, ttl_minutes, julianday(expires_at) FROM store WHERE key = ?",
                (key,)) as cursor:
            return await cursor.fetchone()

    async def expire(self, store, key="item"):
        await store.conn.execute("UPDATE store SET expires_at = ? WHERE key = ?", (PAST, key))
        await store.conn.commit()

    async def shorten(self, store, key="item"):
        await store.conn.execute(
            "UPDATE store SET expires_at = datetime('now', '+5 minutes') WHERE key = ?", (key,))
        await store.conn.commit()
        return await self.row(store, key)

    async def test_config_reaches_execution_store_and_default_put(self):
        with selected_project({"ttl": TTL}) as (root, config):
            graph = selected_catalog(root, config, [adapter])["chosen"][2]
            async with adapter._execution_store(graph, self.state) as store:
                self.stores.append(store)
                self.assertEqual(store.ttl_config, TTL)
                await store.aput(NS, "item", VALUE)
                expiry, minutes, _ = await self.row(store)
                self.assertIsNotNone(expiry)
                self.assertEqual(minutes, 30)

    async def test_ttl_and_index_configure_one_owned_store_whose_index_search_hides_expired_items(self):
        # store.ttl and store.index together: ONE owned TTL store, also indexed by the local embed.
        with selected_project({"ttl": TTL, "index": INDEX}) as (root, config):
            graph = selected_catalog(root, config, [adapter])["chosen"][2]
            async with adapter._execution_store(graph, self.state) as store:
                self.stores.append(store)
                self.assertEqual(type(store).__name__, "TTLStore")
                self.assertEqual(store.ttl_config, TTL)
                self.assertEqual((store.index_config["dims"], store.index_config["text_fields"]), (2, ["text"]))
                for key in ("north", "diagonal", "south"):
                    await store.aput(NS, key, {"text": key})
                self.assertEqual([item.key for item in await store.asearch(NS, query="north")],
                                 ["north", "diagonal", "south"])
                await self.expire(store, "north")
                results = await store.asearch(NS, query="north")
                # Native similarity ranking and scores over live items only; the expired row stays unswept.
                self.assertEqual([item.key for item in results], ["diagonal", "south"])
                self.assertEqual([round(item.score, 6) for item in results], [0.6, -1.0])
                self.assertIsNone(await store.aget(NS, "north"))
                self.assertEqual((await self.row(store, "north"))[0], PAST)

    async def test_default_put_uses_ttl_minutes(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE)
            async with store.conn.execute(
                    "SELECT ttl_minutes, (julianday(expires_at) - julianday('now')) * 1440 FROM store") as cursor:
                minutes, remaining = await cursor.fetchone()
            self.assertEqual(minutes, 30)
            self.assertAlmostEqual(remaining, 30, delta=0.1)

    async def test_expired_get_is_absent_without_refresh_before_sweep(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            await self.expire(store)
            self.assertIsNone(await store.aget(NS, "item", refresh_ttl=False))
            self.assertEqual((await self.row(store))[0], PAST)

    async def test_expired_get_is_not_resurrected_by_refresh(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            await self.expire(store)
            self.assertIsNone(await store.aget(NS, "item", refresh_ttl=True))
            self.assertEqual((await self.row(store))[0], PAST)

    async def test_expired_search_filtered_before_limit_without_resurrection(self):
        async with self.execution() as store:
            await store.aput(NS, "dead", VALUE, ttl=30)
            await store.aput(NS, "live", VALUE, ttl=None)
            await self.expire(store, "dead")
            await store.conn.execute("UPDATE store SET updated_at = '2099-01-01 00:00:00' WHERE key = 'dead'")
            await store.conn.commit()
            for refresh in (False, True):
                with self.subTest(refresh=refresh):
                    items = await store.asearch(("prefs",), limit=1, refresh_ttl=refresh)
                    self.assertEqual([item.key for item in items], ["live"])
                    self.assertEqual((await self.row(store, "dead"))[0], PAST)

    async def test_expired_namespaces_filtered_before_distinct_and_limit(self):
        async with self.execution() as store:
            await store.aput(("a", "dead"), "dead", VALUE, ttl=30)
            await store.aput(("b", "live"), "live", VALUE, ttl=None)
            await self.expire(store, "dead")
            for depth, expected in ((None, [("b", "live")]), (1, [("b",)])):
                with self.subTest(max_depth=depth):
                    self.assertEqual(await store.alist_namespaces(max_depth=depth, limit=1), expected)
                    self.assertEqual((await self.row(store, "dead"))[0], PAST)

    async def test_live_get_refresh_extends_expiration(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            before = await self.shorten(store)
            self.assertEqual((await store.aget(NS, "item")).value, VALUE)
            self.assertGreater((await self.row(store))[2], before[2] + 20 / 1440)

    async def test_live_search_refresh_extends_expiration(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            before = await self.shorten(store)
            self.assertEqual([item.key for item in await store.asearch(NS)], ["item"])
            self.assertGreater((await self.row(store))[2], before[2] + 20 / 1440)

    async def test_refresh_on_read_false_preserves_expiration(self):
        async with self.execution({"default_ttl": 30, "refresh_on_read": False}) as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            before = await self.shorten(store)
            await store.aget(NS, "item")
            self.assertEqual(await self.row(store), before)
            await store.asearch(NS)
            self.assertEqual(await self.row(store), before)

    async def test_per_read_refresh_false_preserves_expiration(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            before = await self.shorten(store)
            await store.aget(NS, "item", refresh_ttl=False)
            self.assertEqual(await self.row(store), before)
            await store.asearch(NS, refresh_ttl=False)
            self.assertEqual(await self.row(store), before)

    async def test_default_and_explicit_refresh_preserve_subsecond_ttl(self):
        for ttl, refresh in (({"default_ttl": 30}, None),
                             ({"default_ttl": 30, "refresh_on_read": False}, True)):
            async with self.execution(ttl) as store:
                for search in (False, True):
                    await store.aput(NS, "item", VALUE)
                    before = await self.shorten(store)
                    if search:
                        await store.asearch(NS, refresh_ttl=refresh)
                    else:
                        await store.aget(NS, "item", refresh_ttl=refresh)
                    self.assertGreater((await self.row(store))[2], before[2] + 20 / 1440)
        async with self.execution() as store:
            for search in (False, True):
                await store.aput(NS, "item", VALUE, ttl=0.01)
                # Keep the pre-read row safely live; refresh must retain milliseconds.
                await store.conn.execute("UPDATE store SET expires_at = datetime('now', '+5 minutes')")
                if search:
                    self.assertEqual(len(await store.asearch(NS)), 1)
                else:
                    self.assertIsNotNone(await store.aget(NS, "item"))
                self.assertEqual((await self.row(store))[1], 0.01)
                self.assertIn(".", (await self.row(store))[0])

    async def test_per_put_override_and_none_override_default(self):
        async with self.execution() as store:
            await store.aput(NS, "default", VALUE)
            await store.aput(NS, "short", VALUE, ttl=7)
            await store.aput(NS, "forever", VALUE, ttl=None)
            self.assertEqual((await self.row(store, "default"))[1], 30)
            self.assertEqual((await self.row(store, "short"))[1], 7)
            self.assertIsNotNone((await self.row(store, "short"))[0])
            self.assertEqual((await self.row(store, "forever"))[:2], (None, None))

    async def test_per_put_ttl_maximum_and_refresh_keeps_finite_expiry(self):
        async with self.execution() as store:
            await store.aput(NS, "max", VALUE, ttl=MAX_TTL)
            self.assertIsNotNone(await store.aget(NS, "max"))
            expiry, minutes, _ = await self.row(store, "max")
            self.assertIsNotNone(expiry)
            self.assertEqual(minutes, MAX_TTL)
            with self.assertRaises(ValueError):
                await store.aput(NS, "over", VALUE, ttl=MAX_TTL + 1)
            self.assertIsNone(await self.row(store, "over"))
        async with self.execution({"default_ttl": MAX_TTL}) as store:
            await store.aput(NS, "default-max", VALUE)
            self.assertIsNotNone(await store.aget(NS, "default-max"))
            expiry, minutes, _ = await self.row(store, "default-max")
            self.assertIsNotNone(expiry)
            self.assertEqual(minutes, MAX_TTL)

    async def test_refresh_never_replaces_finite_expiry_with_null(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE, ttl=30)
            # A legacy row whose refresh date SQLite cannot compute.
            await store.conn.execute("UPDATE store SET ttl_minutes = 1e13 WHERE key = 'item'")
            await store.conn.commit()
            before = (await self.row(store))[0]
            for search in (False, True):
                with self.subTest(search=search):
                    if search:
                        self.assertEqual([item.key for item in await store.asearch(NS)], ["item"])
                    else:
                        self.assertIsNotNone(await store.aget(NS, "item"))
                    self.assertEqual((await self.row(store))[0], before)

    async def test_next_execution_physically_sweeps_only_expired_rows(self):
        async with self.execution() as store:
            await store.aput(NS, "dead", VALUE, ttl=30)
            await store.aput(NS, "live", VALUE, ttl=30)
            await store.aput(NS, "forever", VALUE, ttl=None)
            await self.expire(store, "dead")
        async with self.execution():
            pass  # opening alone must sweep and commit; the Store is never used
        with closing(sqlite3.connect(self.database)) as conn:
            keys = sorted(key for (key,) in conn.execute("SELECT key FROM store"))
        self.assertEqual(keys, ["forever", "live"])
        async with self.execution() as reopened:
            for key in ("live", "forever"):
                self.assertEqual((await reopened.aget(NS, key)).value, VALUE)

    async def test_legacy_now_expiry_does_not_block_unrelated_reads(self):
        # Seed through the plain SDK: a pre-TTL database has only its raw expiry index.
        async with self.execution(None) as legacy:
            await legacy.aput(NS, "forever", VALUE, ttl=None)
            await legacy.aput(NS, "live", VALUE, ttl=30)
            await legacy.aput(NS, "relative", VALUE, ttl=30)
            await legacy.conn.execute("UPDATE store SET expires_at = 'NoW' WHERE key = 'relative'")
            await legacy.conn.commit()
        async with self.execution() as reopened:
            self.assertIsNone(await reopened.aget(NS, "relative"))
            self.assertEqual((await self.row(reopened, "relative"))[0], "NoW")
            for key in ("forever", "live"):
                self.assertEqual((await reopened.aget(NS, key)).value, VALUE)
            self.assertCountEqual([item.key for item in await reopened.asearch(NS)], ["forever", "live"])

    async def test_upgrade_drops_obsolete_expiry_index_before_relative_insert(self):
        async with self.execution(None) as legacy:
            await legacy.aput(NS, "live", VALUE, ttl=30)
            await legacy.aput(NS, "dead", VALUE, ttl=30)
            await self.expire(legacy, "dead")
            await legacy.conn.execute(
                "CREATE INDEX idx_store_expires_julianday ON store (julianday(expires_at))")
            await legacy.conn.commit()

        async with self.execution() as reopened:
            async with reopened.conn.execute("PRAGMA index_list('store')") as cursor:
                self.assertNotIn("idx_store_expires_julianday", [row[1] for row in await cursor.fetchall()])
            # The obsolete index would evaluate julianday('NoW') and reject this insert.
            await reopened.conn.execute(
                "INSERT INTO store (prefix, key, value, expires_at, ttl_minutes) "
                "SELECT prefix, 'relative', value, 'NoW', ttl_minutes FROM store WHERE key = 'live'")
            await reopened.conn.commit()
            self.assertEqual((await self.row(reopened, "relative"))[0], "NoW")
            self.assertIsNone(await reopened.aget(NS, "relative"))
            self.assertEqual([item.key for item in await reopened.asearch(NS)], ["live"])

    async def test_next_execution_sweeps_expired_t_separator_rows(self):
        async with self.execution() as store:
            await store.aput(NS, "sdk", VALUE, ttl=30)
            sdk_expiry = (await self.row(store, "sdk"))[0]
            await store.aput(NS, "dead-t", VALUE, ttl=30)
            await store.aput(NS, "live-t", VALUE, ttl=30)
            # Start of today (UTC): always expired, in the 'T' format rather than the SDK's.
            await store.conn.execute("UPDATE store SET expires_at = strftime('%Y-%m-%dT00:00:00', 'now') "
                                     "WHERE key = 'dead-t'")
            await store.conn.execute("UPDATE store SET expires_at = strftime('%Y-%m-%dT%H:%M:%S', 'now', "
                                     "'+1 day') WHERE key = 'live-t'")
            await store.conn.commit()
        async with self.execution():
            pass
        with closing(sqlite3.connect(self.database)) as conn:
            keys = sorted(key for (key,) in conn.execute("SELECT key FROM store"))
        self.assertEqual(keys, ["live-t", "sdk"])
        # The pinned SDK writes the canonical space-separated SQLite timestamp.
        self.assertRegex(sdk_expiry, r"^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d")

    async def test_execution_sweep_is_bounded_and_reads_hide_remainder(self):
        count = 4097
        async with self.execution() as store:
            await store.aput(NS, "seed", VALUE, ttl=None)
            await store.conn.executemany(
                "INSERT INTO store (prefix, key, value, created_at, updated_at, expires_at, ttl_minutes) "
                "SELECT prefix, ?, value, created_at, updated_at, ?, 30 FROM store WHERE key = 'seed'",
                [(f"dead-{index}", PAST) for index in range(count)])
            await store.conn.commit()
        async with self.execution():
            pass
        with closing(sqlite3.connect(self.database)) as conn:
            remaining = conn.execute("SELECT count(*) FROM store WHERE expires_at IS NOT NULL").fetchone()[0]
        self.assertEqual(count - remaining, 1000, "entry sweep deletes exactly its 1,000-row cap")
        async with self.execution() as reopened:
            # Counted on the Store's own connection, just before the read it must not leak into.
            async with reopened.conn.execute(
                    "SELECT count(*) FROM store WHERE julianday(expires_at) <= julianday('now')") as cursor:
                expired = (await cursor.fetchone())[0]
            self.assertTrue(0 < expired <= count - 1000, expired)
            with closing(sqlite3.connect(self.database)) as conn:
                independent = conn.execute(
                    "SELECT count(*) FROM store WHERE julianday(expires_at) <= julianday('now')").fetchone()[0]
            self.assertTrue(0 < independent <= count - 1000, independent)
            self.assertEqual([item.key for item in await reopened.asearch(NS)], ["seed"])

    async def test_execution_sweep_cap_spans_formats_in_expiry_order(self):
        from omega_bridge.store_ttl import TTLStore
        cutoff = "2001-01-01 12:00:00"
        insert = ("INSERT INTO store (prefix, key, value, created_at, updated_at, expires_at, ttl_minutes) "
                  "SELECT prefix, ?, value, created_at, updated_at, {}, 30 FROM store WHERE key = 'seed'")
        async with self.execution() as store:
            await store.aput(NS, "seed", VALUE, ttl=None)
            await store.conn.executemany(insert.format("datetime(?, '-2 hours')"),
                                         [(f"space-{index}", cutoff) for index in range(600)])
            # Later 'T' rows expired one hour before the cutoff; their +03:00 wall text sorts after it.
            await store.conn.executemany(
                insert.format("strftime('%Y-%m-%dT%H:%M:%S', ?, '+2 hours') || '+03:00'"),
                [(f"t-{index}", cutoff) for index in range(600)])
            await store.conn.commit()
        with patch.object(TTLStore, "sweep_expired", partialmethod(TTLStore.sweep_expired, cutoff=cutoff)):
            async with self.execution() as reopened:
                # Idle open: counted on an independent connection, so only committed deletions count.
                with closing(sqlite3.connect(self.database)) as conn:
                    left = [key for (key,) in conn.execute("SELECT key FROM store WHERE expires_at IS NOT NULL")]
                    expired = conn.execute(
                        "SELECT count(*) FROM store WHERE julianday(expires_at) <= julianday(?)", (cutoff,)
                    ).fetchone()[0]
                self.assertEqual(1200 - len(left), 1000, "one open deletes exactly its 1,000-row cap")
                # Oldest first: every canonical row went before any later 'T' row.
                self.assertTrue(all(key.startswith("t-") for key in left), left[:5])
                self.assertEqual(expired, 200)
                self.assertIsNone(await reopened.aget(NS, left[0]))
                self.assertEqual([item.key for item in await reopened.asearch(NS)], ["seed"])

    async def test_sweep_is_an_ordered_expiry_index_range(self):
        async with self.execution():
            pass
        from omega_bridge.store_ttl import _SWEEP
        with closing(sqlite3.connect(self.database)) as conn:
            plan = [row[-1] for row in conn.execute("EXPLAIN QUERY PLAN " + _SWEEP, ("now",))]
        # One statement, bounded by an upper chronological key over every date format:
        # few expired rows means few rows examined, in expiry order without a sort.
        self.assertTrue(any(re.search(r"USING (?:COVERING )?INDEX idx_store_expires_fixed_julianday \([^)]*<\?", detail)
                            for detail in plan), plan)
        self.assertFalse(any("TEMP B-TREE" in detail for detail in plan), plan)

    async def test_absent_ttl_keeps_default_rows_persistent_across_executions(self):
        async with self.execution(None) as store:
            # #7828: without store.ttl the owned Store is still the live-row TTLStore, with no default (never expires).
            self.assertEqual((type(store).__name__, store.ttl_config), ("TTLStore", {}))
            await store.aput(NS, "item", VALUE)
            self.assertEqual((await self.row(store))[:2], (None, None))
        async with self.execution(None) as reopened:
            self.assertEqual((await reopened.aget(NS, "item")).value, VALUE)
            self.assertEqual((await self.row(reopened))[:2], (None, None))

    async def test_t3_sweep_without_store_ttl_is_bounded_per_open_and_idempotent(self):
        async with self.execution(None) as store:
            for index in range(1005):
                await store.aput(NS, "item-%d" % index, VALUE, ttl=1)
            await store.conn.execute("UPDATE store SET expires_at = ?", (PAST,))
            await store.conn.commit()
        counts = []
        for _ in range(3):
            async with self.execution(None) as reopened:
                async with reopened.conn.execute("SELECT count(*) FROM store") as cursor:
                    counts.append((await cursor.fetchone())[0])
                self.assertIsNone(await reopened.aget(NS, "item-1004"))  # unswept rows are already invisible
        self.assertEqual(counts, [5, 0, 0])  # at most 1000 rows per open; a repeated sweep is a no-op

    async def test_t3_sweep_failure_is_logged_without_values_and_the_store_still_opens(self):
        import io
        from contextlib import redirect_stderr
        from omega_bridge.store_ttl import TTLStore
        async with self.execution(None) as store:
            await store.aput(NS, "item", {"v": "SECRET-VALUE-MARKER"}, ttl=1)
            await self.expire(store)

        async def failing_sweep(self, *, cutoff="now"):
            raise sqlite3.OperationalError("database is locked near SECRET-VALUE-MARKER item")

        text = io.StringIO()
        with patch.object(TTLStore, "sweep_expired", failing_sweep), redirect_stderr(text):
            async with self.execution(None) as reopened:
                self.assertIsNone(await reopened.aget(NS, "item"))  # still hidden by the live-row filter
                self.assertIsNotNone(await self.row(reopened))  # and not swept
        self.assertEqual(text.getvalue(),
                         "store sweep failed (OperationalError); expired items stay hidden and are swept later\n")

    def assert_store_tasks_finished(self, store):
        for name in ("_task", "_ttl_sweeper_task"):
            task = getattr(store, name, None)
            self.assertTrue(task is None or task.done(), f"pending store task after execution: {name}")

    async def test_no_pending_store_tasks_after_normal_exit(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE)
            self.assertIsNone(getattr(store, "_ttl_sweeper_task", None), "no background TTL sweeper")
        self.assert_store_tasks_finished(store)

    async def test_no_pending_store_tasks_after_exception(self):
        with self.assertRaisesRegex(RuntimeError, "fixture failure"):
            async with self.execution() as store:
                await store.aput(NS, "item", VALUE)
                raise RuntimeError("fixture failure")
        self.assert_store_tasks_finished(store)

    async def test_cancelled_execution_settles_in_flight_caller_and_stops_worker(self):
        async with self.execution() as store:
            await store.aput(NS, "item", VALUE)
        entered, stores, callers = asyncio.Event(), [], []

        async def run():
            async with self.execution() as store:
                stores.append(store)
                native = store.abatch

                async def signalled(ops):
                    entered.set()
                    return await native(ops)

                store.abatch = signalled
                await store.lock.acquire()  # the native batch blocks in flight on this lock
                callers.append(asyncio.ensure_future(store.aget(NS, "item")))
                # Awaited by the execution body: cancellation reaches it by propagation. A
                # caller detached from the body is not settled by teardown (in the SDK source the batch
                # loop leaves in-flight futures pending when its task is cancelled).
                await callers[0]

        task = asyncio.create_task(run())
        try:
            await asyncio.wait_for(entered.wait(), 5)
            task.cancel()
            done, _ = await asyncio.wait({task}, timeout=5)
            self.assertEqual(done, {task}, "cancelled execution must finish in bounded time")
            self.assertTrue(task.cancelled())
            self.assertTrue(callers[0].done(), "pending Store caller must settle before teardown")
            self.assertTrue(callers[0].cancelled())
            self.assert_store_tasks_finished(stores[0])
        finally:
            # After the assertions: release the test-owned lock, then drain what a timeout left.
            if stores and stores[0].lock.locked():
                stores[0].lock.release()
            pending = [item for item in (task, *callers) if not item.done()]
            for item in pending:
                item.cancel()
            if pending:
                await asyncio.wait(pending, timeout=5)


if __name__ == "__main__":
    unittest.main()
