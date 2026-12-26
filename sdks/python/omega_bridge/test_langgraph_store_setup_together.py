"""Runs that start together open one store file, each with a connection of its own: what LangGraph's set-up does then.

Run: PYTHONPATH=sdks/python $HOME/py312/bin/python -m unittest omega_bridge.test_langgraph_store_setup_together
"""
import asyncio
import sqlite3
import tempfile
import unittest
from contextlib import asynccontextmanager
from pathlib import Path

from omega_bridge import store_ttl
from omega_bridge.store_ttl import TTLStore


@asynccontextmanager
async def opened(file):
    async with TTLStore.from_conn_string(str(file)) as store:
        try:
            yield store
        finally:
            store._task.cancel()
            await asyncio.gather(store._task, return_exceptions=True)


async def versions(store):
    async with store.conn.execute("SELECT v FROM store_migrations ORDER BY v") as rows:
        return [row[0] async for row in rows]


class SetupTogether(unittest.TestCase):
    def with_files(self, work):
        with tempfile.TemporaryDirectory(prefix="lg-store-setup-") as folder:
            return asyncio.run(work(Path(folder, "store.sqlite3")))

    def overtaken(self, method, word):
        """One run stands still just before the step with `word`; another one does the whole set-up then. The first goes on behind it."""
        async def work(file):
            async with opened(file) as slow, opened(file) as quick:
                there, on = asyncio.Event(), asyncio.Event()
                step = getattr(slow.conn, method)

                async def paused(sql, *more):
                    if word in sql and not there.is_set():
                        there.set()
                        await on.wait()
                    return await step(sql, *more)

                # The connection's own execute is an async context manager as well: only the statement that is waited for is wrapped.
                original = step
                setattr(slow.conn, method, lambda sql, *more: paused(sql, *more) if word in sql else original(sql, *more))
                task = asyncio.create_task(slow.setup())
                await asyncio.wait_for(there.wait(), 5)
                await quick.setup()
                await quick.aput(("a",), "k", {"from": "quick"})
                on.set()
                await asyncio.wait_for(task, 10)
                self.assertEqual((await slow.aget(("a",), "k")).value, {"from": "quick"})
                self.assertEqual(await versions(slow), list(range(len(slow.MIGRATIONS))))

        self.with_files(work)

    def test_a_run_that_is_overtaken_before_it_notes_a_step_goes_on_behind_it(self):
        self.overtaken("execute", "INSERT INTO store_migrations")

    def test_a_run_that_is_overtaken_before_it_adds_a_column_goes_on_behind_it(self):
        self.overtaken("executescript", "ADD COLUMN expires_at")

    def test_many_at_once(self):
        async def one(file, key):
            async with opened(file) as store:
                await store.setup()
                await store.aput(("a",), key, {"x": key})

        async def work(file):
            await asyncio.gather(*(one(file, str(key)) for key in range(8)))
            async with opened(file) as store:
                await store.setup()
                self.assertEqual(len(await store.asearch(("a",), limit=20)), 8)
                self.assertEqual(await versions(store), list(range(len(store.MIGRATIONS))))

        for _ in range(5):
            self.with_files(work)

    def test_a_fault_that_does_not_pass_is_told_as_it_is(self):
        async def work(file):
            async with opened(file) as store:
                await store.setup()
                # A set-up that was killed between a step and its note: no other connection comes to its help.
                await store.conn.execute("DELETE FROM store_migrations WHERE v >= 3")
            async with opened(file) as store:
                with self.assertRaisesRegex(sqlite3.OperationalError, "duplicate column name: ttl_minutes"):
                    await store.setup()

        tries, store_ttl.SETUP_TRIES = store_ttl.SETUP_TRIES, 3
        try:
            self.with_files(work)
        finally:
            store_ttl.SETUP_TRIES = tries

    def test_any_other_error_is_raised_at_once(self):
        async def work(file):
            file.write_bytes(b"this is no database" * 100)
            async with opened(file) as store:
                with self.assertRaises(sqlite3.DatabaseError):
                    await asyncio.wait_for(store.setup(), 1)

        self.with_files(work)


if __name__ == "__main__":
    unittest.main()
