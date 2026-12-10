"""Live-Postgres tests (userspace pgserver, no docker): isolation, erase and secret-safe errors.

Real Postgres + real AsyncPostgresSaver/AsyncPostgresStore. Run: python test_persistence_backend_postgres.py
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path

FAILED = []


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILED.append(name)


async def rows(target, schema, table):
    from omega_bridge import persistence as p
    connection = await p._connect(target)
    try:
        cursor = await connection.execute(
            "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema=%s AND table_name=%s", (schema, table))
        if (await cursor.fetchone())["n"] == 0:
            return 0
        cursor = await connection.execute(f'SELECT count(*) AS n FROM "{schema}"."{table}"')
        return (await cursor.fetchone())["n"]
    finally:
        await connection.close()


async def main(uri):
    from omega_bridge import persistence as p

    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    config = lambda thread: {"configurable": {"thread_id": thread, "checkpoint_ns": ""}}
    checkpoint = {"v": 4, "id": "1ef4f797-8335-6428-8001-8a1503f9b875", "ts": "2024-07-31T20:14:19.804150+00:00",
                  "channel_values": {"k": "v"}, "channel_versions": {"k": 1}, "versions_seen": {}, "updated_channels": None}
    async with p.open_saver(target, "dep-a") as a, p.open_saver(target, "dep-b") as b:
        await a.aput(config("t1"), checkpoint, {"source": "input", "step": 0}, {"k": 1})
        check("PG-SAVER-ROUNDTRIP", (await a.aget_tuple(config("t1"))) is not None)
        check("PG-ISOLATION-CHECKPOINTS", (await b.aget_tuple(config("t1"))) is None)
    async with p.open_store(target, "dep-a") as sa, p.open_store(target, "dep-b") as sb:
        await sa.aput(("ns",), "key", {"x": 1})
        check("PG-STORE-ROUNDTRIP", (await sa.aget(("ns",), "key")) is not None)
        check("PG-ISOLATION-STORE-GET", (await sb.aget(("ns",), "key")) is None)
        check("PG-ISOLATION-STORE-SEARCH", await sb.asearch(("ns",)) == [])
    schema_a, schema_b = p.schema_name("dep-a"), p.schema_name("dep-b")
    check("PG-ROWS-BEFORE-ERASE", await rows(target, schema_a, "checkpoints") == 1)
    await p.erase(target, "dep-a")
    check("PG-ERASE-LEAVES-ZERO-ROWS", await rows(target, schema_a, "checkpoints") == 0
          and await rows(target, schema_a, "store") == 0)
    async with p.open_saver(target, "dep-b") as b:
        await b.aput(config("t2"), checkpoint, {"source": "input", "step": 0}, {"k": 1})
    await p.erase(target, "dep-a")
    check("PG-ERASE-ONLY-OWN-SCHEMA", await rows(target, schema_b, "checkpoints") == 1)
    # Errors: fixed code plus host only, never the URI/userinfo.
    bad = p.resolve_postgres_target({"POSTGRES_URI": "postgresql://leaky:hunter2pw@127.0.0.1:1/none"})
    try:
        async with p.open_saver(bad, "dep-a"):
            pass
        check("PG-UNREACHABLE-ERROR-REDACTED", False)
    except p.PersistenceConfigError as error:
        text = str(error) + repr(error) + repr(error.args)
        check("PG-UNREACHABLE-ERROR-REDACTED", "hunter2pw" not in text and "leaky" not in text and "127.0.0.1" in text)
    await p.erase(target, "dep-b")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        finally:
            server.cleanup()
    sys.exit(code)
