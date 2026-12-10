"""Thread copy on the configured Postgres backend: real LangGraph, real Postgres (pgserver).

A copy is one transaction in the deployment schema; a refused copy leaves nothing for the target thread. Run:
python test_persistence_backend_copy.py
"""
from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from pathlib import Path

FAILED = []
TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILED.append(name)


def rows(uri, deployment, thread):
    """Every row of the saver's three tables for one thread, as comparable dicts with thread_id blanked."""
    import psycopg
    from psycopg.rows import dict_row
    from omega_bridge import persistence, saver_scope

    schema = persistence.schema_name(deployment)
    out = {}
    with psycopg.connect(uri, autocommit=True, row_factory=dict_row, options=f"-csearch_path={schema}") as connection:
        for table in TABLES:
            try:
                found = connection.execute(f"SELECT * FROM {table} WHERE thread_id = %s",
                                           (saver_scope.scoped_thread_id("agent", thread),)).fetchall()
            except psycopg.errors.UndefinedTable:
                found = []  # the deployment never created its tables: no rows
            out[table] = sorted((json.dumps({**row, "thread_id": None}, sort_keys=True, default=lambda v: bytes(v).hex())
                                 for row in found))
    return out


def count(uri, deployment, thread):
    return sum(len(value) for value in rows(uri, deployment, thread).values())


def private(root, name):
    path = Path(root) / name
    path.mkdir(mode=0o700)
    return path.resolve()


def attempt(adapter, agent, source_thread, target_thread, source_dir, target_dir):
    try:
        adapter.copy_thread(agent, source_thread_id=source_thread, target_thread_id=target_thread,
                            source_data_dir=str(source_dir), target_data_dir=str(target_dir),
                            entry_id="agent")
        return None
    except Exception as error:  # the refusal type is not part of this contract
        return error


async def main(uri):
    from omega_bridge import persistence
    from omega_bridge.adapters import langgraph as adapter
    from test_persistence_backend_adapter import build_agent, build_nested_agent, drive, state

    agent, nested = build_agent(), build_nested_agent()
    with tempfile.TemporaryDirectory() as raw:
        root = Path(raw).resolve()
        deployment = str(root / "dep-a")
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, deployment)
        data = private(root, "data")
        check("PG-SUPPORTS-THREAD-COPY", adapter.supports_thread_copy(agent) is True)
        await drive(adapter, agent, state(data, "t1", "r1", "one"), "one")
        await drive(adapter, agent, state(data, "t1", "r2", "two"), "two")
        before = rows(uri, deployment, "t1")
        check("PG-SOURCE-HAS-ROWS-IN-ALL-TABLES", all(before[table] for table in ("checkpoints", "checkpoint_writes"))
              and sum(len(v) for v in before.values()) > 4)

        # 1. A copy gives the target thread the identical history and leaves the source untouched.
        source_dir, target_dir = private(root, "s1"), private(root, "d1")
        error = attempt(adapter, agent, "t1", "t1-copy", source_dir, target_dir)
        check("PG-COPY-SUCCEEDS", error is None)
        check("PG-COPY-IDENTICAL-ROWS", rows(uri, deployment, "t1-copy") == before)
        check("PG-COPY-SOURCE-UNTOUCHED", rows(uri, deployment, "t1") == before)
        source_history = await adapter.native_history(agent, state(data, "t1", None, "x"), limit=50)
        target_history = await adapter.native_history(agent, state(data, "t1-copy", None, "x"), limit=50)
        check("PG-COPY-HISTORY-IDENTICAL", len(target_history) >= 4 and target_history == source_history)
        check("PG-COPY-NO-SQLITE-FILE", not (target_dir / "checkpoints.sqlite3").exists())
        # A second copy onto a thread that already has rows is refused and changes nothing.
        error = attempt(adapter, agent, "t1", "t1-copy", private(root, "s1b"), private(root, "d1b"))
        check("PG-COPY-ONTO-EXISTING-THREAD-REFUSED", error is not None and rows(uri, deployment, "t1-copy") == before)

        # 2. A pause the validation refuses (declared child lost) leaves 0 rows for the target.
        await drive(adapter, nested, state(data, "n1", "rn", "x"), "x")
        intact = attempt(adapter, nested, "n1", "n1-ok", private(root, "s2"), private(root, "d2"))
        check("PG-NESTED-PAUSE-COPIES-WHEN-PROVEN", intact is None and count(uri, deployment, "n1-ok") > 0)
        import psycopg
        from omega_bridge import saver_scope
        schema = persistence.schema_name(deployment)
        with psycopg.connect(uri, autocommit=True, options=f"-csearch_path={schema}") as connection:
            connection.execute("DELETE FROM checkpoints WHERE thread_id = %s AND checkpoint_ns <> ''",
                               (saver_scope.scoped_thread_id("agent", "n1"),))
        damaged = rows(uri, deployment, "n1")
        target = private(root, "d3")
        error = attempt(adapter, nested, "n1", "n1-refused", private(root, "s3"), target)
        check("PG-PAUSE-REFUSED", isinstance(error, ValueError) and "unproven" in str(error))
        check("PG-PAUSE-REFUSED-ZERO-ROWS", count(uri, deployment, "n1-refused") == 0)
        check("PG-PAUSE-REFUSED-NOTHING-PUBLISHED", tuple(target.iterdir()) == ())
        check("PG-PAUSE-REFUSED-SOURCE-UNTOUCHED", rows(uri, deployment, "n1") == damaged)

        # 3. A source thread that does not exist is refused and creates nothing.
        target = private(root, "d4")
        error = attempt(adapter, agent, "ghost", "ghost-copy", private(root, "s4"), target)
        check("PG-MISSING-SOURCE-REFUSED", error is not None)
        check("PG-MISSING-SOURCE-ZERO-ROWS", count(uri, deployment, "ghost-copy") == 0 and tuple(target.iterdir()) == ())

        # 4. Another deployment on the same database cannot copy this deployment's thread.
        other = str(root / "dep-b")
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, other)
        target = private(root, "d5")
        error = attempt(adapter, agent, "t1", "stolen", private(root, "s5"), target)
        check("PG-CROSS-DEPLOYMENT-REFUSED", error is not None)
        check("PG-CROSS-DEPLOYMENT-NOTHING-COPIED", tuple(target.iterdir()) == () and count(uri, other, "stolen") == 0
              and count(uri, deployment, "stolen") == 0)
        check("PG-CROSS-DEPLOYMENT-ERROR-HAS-NO-URI", error is not None and uri not in str(error) and uri not in repr(error))
        check("PG-CROSS-DEPLOYMENT-SOURCE-UNTOUCHED", rows(uri, deployment, "t1") == before)

        # 5. Without a configured URI the SQLite copy is unchanged.
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0"}, deployment)
        check("SQLITE-NO-TARGET", persistence.active_target() is None)
        lite = private(root, "lite")
        await drive(adapter, agent, state(lite, "t1", "r1", "one"), "one")
        error = attempt(adapter, agent, "t1", "t1-copy", lite, private(root, "lite-copy"))
        check("SQLITE-COPY-STILL-WORKS", error is None and (root / "lite-copy" / "checkpoints.sqlite3").exists())
        await persistence.erase(persistence.resolve_postgres_target({"POSTGRES_URI": uri}), deployment)
        await persistence.erase(persistence.resolve_postgres_target({"POSTGRES_URI": uri}), other)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        finally:
            server.cleanup()
    sys.exit(code)
