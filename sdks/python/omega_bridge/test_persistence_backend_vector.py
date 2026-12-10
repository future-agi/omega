"""pgvector under per-deployment NOSUPERUSER roles: the host's provisioning installs the extension once, in a shared
read-only schema; the child only uses it.

Fixture-class evidence: a throwaway userspace Postgres (pgserver binaries, which bundle pgvector), a deterministic embedder,
no model, no external network. The native oracle is langgraph's InMemoryStore on the same data.
Run: python test_persistence_backend_vector.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve()
PYTHON_ROOT = HERE.parents[1]
FAILED, SEEN = [], []
KEY = b"host-only-key-for-the-test-0123456789"
EXT_SCHEMA = "omega_bridge_ext"
EXPECTED = [
    "PG-VECTOR-INDEX-WORKS-UNDER-DEPLOYMENT-ROLE", "PG-VECTOR-SHARED-SCHEMA-READ-ONLY",
    "PG-VECTOR-CHILD-CANNOT-ALTER-EXTENSION", "PG-VECTOR-OTHER-DEPLOYMENT-TABLE-UNREACHABLE",
    "PG-VECTOR-ERASE-KEEPS-EXTENSION", "PG-VECTOR-ABSENT-FAILS-CLEANLY", "PG-VECTOR-TEXT-FIELDS-SPELLING-IS-THE-FIELDS-OPTION",
]
VECTORS = {"north": [1.0, 0.0], "diagonal": [0.6, 0.8], "south": [-1.0, 0.0], "polar": [0.9, 0.1]}


def embed(texts):
    return [VECTORS[text] for text in texts]


INDEX = {"embed": embed, "dims": 2, "fields": ["text"]}


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def refused(connection, sql):
    """True when the DATABASE refuses the statement for lack of privilege (SQLSTATE 42501)."""
    import psycopg
    try:
        connection.execute(sql)
    except psycopg.errors.InsufficientPrivilege:
        return True
    except psycopg.Error:
        return False
    return False


async def put_and_search(p, target, deployment):
    async with p.open_store(target, deployment, index=INDEX) as store:
        for key in ("north", "diagonal", "south"):
            await store.aput(("docs",), key, {"text": key})
        return [item.key for item in await store.asearch(("docs",), query="polar", limit=3)]


async def fields_spelling(p, target, deployment):
    """The entry's index spells its text fields `text_fields`: only that field is embedded (a decoy field is not an embeddable text)."""
    index = {"embed": embed, "dims": 2, "text_fields": ["text"]}
    async with p.open_store(target, deployment, index=index) as store:
        for key in ("north", "diagonal", "south"):
            await store.aput(("fields",), key, {"text": key, "decoy": "not a vector text"})
        return [item.key for item in await store.asearch(("fields",), query="polar", limit=3)]


async def oracle():
    from langgraph.store.memory import InMemoryStore
    store = InMemoryStore(index=INDEX)
    for key in ("north", "diagonal", "south"):
        await store.aput(("docs",), key, {"text": key})
    return [item.key for item in await store.asearch(("docs",), query="polar", limit=3)]


def main(admin_uri):
    sys.path.insert(0, str(PYTHON_ROOT))
    import psycopg
    from omega_bridge import persistence as p

    admin = p.resolve_postgres_target({"POSTGRES_URI": admin_uri})
    a = p.provision_deployment(admin, "deployment-a", key=KEY)
    b = p.provision_deployment(admin, "deployment-b", key=KEY)
    p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": a.connection_string()}, "deployment-a")
    ranked = asyncio.run(put_and_search(p, a, "deployment-a"))
    check("PG-VECTOR-INDEX-WORKS-UNDER-DEPLOYMENT-ROLE", len(ranked) == 3 and ranked == asyncio.run(oracle()))
    check("PG-VECTOR-TEXT-FIELDS-SPELLING-IS-THE-FIELDS-OPTION", asyncio.run(fields_spelling(p, a, "deployment-a")) == asyncio.run(oracle()))
    with psycopg.connect(admin_uri, autocommit=True) as root:
        owner_ok = root.execute("SELECT count(*) FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace "
                                "WHERE e.extname = 'vector' AND n.nspname = %s", (EXT_SCHEMA,)).fetchone()[0] == 1
    with psycopg.connect(a.connection_string(), autocommit=True) as mine:
        check("PG-VECTOR-SHARED-SCHEMA-READ-ONLY",
              owner_ok and refused(mine, f"CREATE TABLE {EXT_SCHEMA}.evil (x int)")
              and refused(mine, f"CREATE VIEW {EXT_SCHEMA}.evil AS SELECT 1")
              and mine.execute("SELECT has_schema_privilege(current_user, %s, 'USAGE'), has_schema_privilege(current_user, %s, 'CREATE')",
                               (EXT_SCHEMA, EXT_SCHEMA)).fetchone() == (True, False))
        check("PG-VECTOR-CHILD-CANNOT-ALTER-EXTENSION",
              refused(mine, "ALTER EXTENSION vector UPDATE") and refused(mine, "DROP EXTENSION vector")
              and refused(mine, f"CREATE FUNCTION {EXT_SCHEMA}.evil() RETURNS int LANGUAGE sql AS 'SELECT 1'")
              and refused(mine, f"CREATE TYPE {EXT_SCHEMA}.evil AS (x int)")
              and refused(mine, f"CREATE OPERATOR {EXT_SCHEMA}.### (LEFTARG = int, RIGHTARG = int, FUNCTION = int4pl)"))
        other = p.schema_name("deployment-b", KEY)
        p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": b.connection_string()}, "deployment-b")
        asyncio.run(put_and_search(p, b, "deployment-b"))
        check("PG-VECTOR-OTHER-DEPLOYMENT-TABLE-UNREACHABLE",
              refused(mine, f'SELECT * FROM "{other}".store_vectors') and refused(mine, f'DELETE FROM "{other}".store_vectors'))
    asyncio.run(p.erase_provisioned(admin, "deployment-a", key=KEY))
    with psycopg.connect(admin_uri, autocommit=True) as root:
        kept = root.execute("SELECT count(*) FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace "
                            "WHERE e.extname = 'vector' AND n.nspname = %s", (EXT_SCHEMA,)).fetchone()[0] == 1
    asyncio.run(p.erase_provisioned(admin, "deployment-b", key=KEY))
    with psycopg.connect(admin_uri, autocommit=True) as root:
        kept = kept and root.execute("SELECT count(*) FROM pg_extension WHERE extname = 'vector'").fetchone()[0] == 1 \
            and root.execute("SELECT count(*) FROM pg_namespace WHERE nspname = %s", (EXT_SCHEMA,)).fetchone()[0] == 1
    check("PG-VECTOR-ERASE-KEEPS-EXTENSION", kept)
    # Absent: a database whose server offers no pgvector. The child cannot create it, and answers with a fixed code.
    with psycopg.connect(admin_uri, autocommit=True) as root:
        root.execute(f"DROP SCHEMA {EXT_SCHEMA} CASCADE")
    with patch.object(p, "_vector_available", lambda root: False):
        c = p.provision_deployment(admin, "deployment-c", key=KEY)
    p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": c.connection_string()}, "deployment-c")
    code = ""
    try:
        asyncio.run(put_and_search(p, c, "deployment-c"))
    except Exception as error:
        code = str(error) + repr(error)
    plain = asyncio.run(_plain_store(p, c, "deployment-c"))
    check("PG-VECTOR-ABSENT-FAILS-CLEANLY",
          "persistence_store_index_unavailable" in code and "127.0.0.1" not in code.replace("host=127.0.0.1", "") and plain)
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


async def _plain_store(p, target, deployment):
    """Provisioning kept working: a store without an index still opens and works."""
    async with p.open_store(target, deployment) as store:
        await store.aput(("n",), "k", {"v": 1})
        return (await store.aget(("n",), "k")).value == {"v": 1}


if __name__ == "__main__":
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = main(server.get_uri())
        except Exception as error:
            import traceback; traceback.print_exc(); print("FAIL VECTOR-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:300])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            server.cleanup()
    sys.exit(code)
