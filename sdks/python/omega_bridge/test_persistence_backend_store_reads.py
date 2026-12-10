"""Read-only Store reads issue no DDL under Postgres: a DDL event trigger on a real Postgres records every
DDL command; setup() (migrations) runs once at boot (a writer open), never on a read.

Fixture-class evidence: a real Postgres (userspace pgserver), no model, no external network.
Run: python test_persistence_backend_store_reads.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path

PYTHON_ROOT = Path(__file__).resolve().parents[1]
FAILED, SEEN = [], []
EXPECTED = ["STORE-READS-CONTROL-WRITER-OPEN-ISSUES-DDL", "STORE-READS-READ-ONLY-GET-ISSUES-NO-DDL",
            "STORE-READS-READ-ONLY-SEARCH-ISSUES-NO-DDL", 
            "STORE-READS-READ-RETURNS-WRITTEN-ITEM", "STORE-READS-MISSING-STORE-TABLES-READ-FAILS-WITHOUT-CREATING-THEM"]


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


async def main(uri):
    sys.path.insert(0, str(PYTHON_ROOT))
    import psycopg
    from omega_bridge import persistence as p

    target = p.resolve_postgres_target({"POSTGRES_URI": uri})
    root = psycopg.connect(uri, autocommit=True)
    root.execute("CREATE TABLE public.ddl_log (tag text)")
    root.execute("CREATE FUNCTION public.log_ddl() RETURNS event_trigger LANGUAGE plpgsql AS $$ BEGIN "
                 "INSERT INTO public.ddl_log VALUES (tg_tag); END $$")
    root.execute("CREATE EVENT TRIGGER log_ddl ON ddl_command_start EXECUTE FUNCTION public.log_ddl()")
    ddl = lambda: root.execute("SELECT count(*) FROM public.ddl_log").fetchone()[0]
    async with p.open_store(target, "dep") as store:  # the boot-time open: migrations run here
        await store.aput(("ns",), "k", {"v": 1})
    check("STORE-READS-CONTROL-WRITER-OPEN-ISSUES-DDL", ddl() > 0)
    root.execute("TRUNCATE public.ddl_log")
    async with p.open_store(target, "dep", read_only=True) as store:
        item = await store.aget(("ns",), "k", refresh_ttl=False)
    check("STORE-READS-READ-ONLY-GET-ISSUES-NO-DDL", ddl() == 0)
    check("STORE-READS-READ-RETURNS-WRITTEN-ITEM", item is not None and item.value == {"v": 1})
    async with p.open_store(target, "dep", read_only=True) as store:
        found = await store.asearch(("ns",), refresh_ttl=False)
    check("STORE-READS-READ-ONLY-SEARCH-ISSUES-NO-DDL", ddl() == 0 and len(found) == 1)
    root.execute("TRUNCATE public.ddl_log")
    try:
        async with p.open_store(target, "fresh-deployment", read_only=True) as store:
            await store.aget(("ns",), "k", refresh_ttl=False)
        failed = False
    except psycopg.errors.UndefinedTable:
        failed = True
    created = root.execute("SELECT count(*) FROM pg_namespace WHERE nspname = %s", (p.schema_name("fresh-deployment"),)).fetchone()[0]
    check("STORE-READS-MISSING-STORE-TABLES-READ-FAILS-WITHOUT-CREATING-THEM", failed and ddl() == 0 and created == 0)
    root.close()
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(PYTHON_ROOT))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        except Exception as error:
            print("FAIL STORE-READS-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:200])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            server.cleanup()
    sys.exit(code)
