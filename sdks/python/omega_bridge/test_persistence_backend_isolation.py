"""Per-deployment database isolation under Postgres: real Postgres, raw SQL probes.

Fixture-class evidence: a real Postgres (userspace pgserver), no model, no external network.
The child that gets a deployment's URI runs customer code, so whatever the URI reaches, raw SQL reaches. Each
deployment therefore gets its own role and schema, created over an admin connection the child never sees.
Run: python test_persistence_backend_isolation.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import asyncio
import os
import stat
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve()
PYTHON_ROOT = HERE.parents[1]
FAILED, SEEN = [], []
KEY = b"host-only-key-for-the-test-0123456789"
TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes", "store")
EXPECTED = [
    "ISOLATION-PROVISION-RETURNS-CHILD-TARGET-NOT-ADMIN", "ISOLATION-ROLE-IS-UNPRIVILEGED",
    "ISOLATION-ROLE-HAS-NO-CREATE-ON-DATABASE-OR-PUBLIC", "ISOLATION-OWN-SAVER-AND-STORE-WORK",
    "ISOLATION-RAW-SELECT-OTHER-DEPLOYMENT-REFUSED-BY-DB", "ISOLATION-RAW-UPDATE-OTHER-DEPLOYMENT-REFUSED-BY-DB",
    "ISOLATION-RAW-DELETE-OTHER-DEPLOYMENT-REFUSED-BY-DB", "ISOLATION-OTHER-ROWS-INTACT-AFTER-PROBES",
    "ISOLATION-OWN-ROWS-READABLE-BY-RAW-SQL", "ISOLATION-URI-FILE-IS-0600-AND-NOT-A-SYMLINK",
    "ISOLATION-PROVISION-IS-IDEMPOTENT-AND-ROTATES-PASSWORD", "ISOLATION-ERASE-DROPS-SCHEMA-ROLE-AND-LOGIN",
    "ISOLATION-ERASE-LEAVES-OTHER-DEPLOYMENT", "ISOLATION-ERRORS-NEVER-CARRY-USERINFO",
]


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


async def seed(p, target, deployment, mark):
    from langgraph.checkpoint.base import empty_checkpoint
    p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": target.connection_string()}, deployment)  # a child learns its schema from its own role
    async with p.open_saver(target, deployment) as saver:
        config = {"configurable": {"thread_id": "t-" + mark, "checkpoint_ns": ""}}
        await saver.aput(config, empty_checkpoint(), {"source": "input", "step": -1, "parents": {}}, {})
    async with p.open_store(target, deployment) as store:
        await store.aput(("ns", mark), "k", {"v": mark})


def main(admin_uri):
    sys.path.insert(0, str(PYTHON_ROOT))
    import psycopg
    from omega_bridge import persistence as p

    admin = p.resolve_postgres_target({"POSTGRES_URI": admin_uri})
    a = p.provision_deployment(admin, "deployment-a", key=KEY)
    b = p.provision_deployment(admin, "deployment-b", key=KEY)
    check("ISOLATION-PROVISION-RETURNS-CHILD-TARGET-NOT-ADMIN",
          a.connection_string() != admin.connection_string() and "omega_bridge_" in a.connection_string()
          and a.connection_string() != b.connection_string())
    with psycopg.connect(admin_uri, autocommit=True) as root:
        flags = root.execute("SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin "
                             "FROM pg_roles WHERE rolname = %s", (p.role_name("deployment-a", KEY),)).fetchone()
        check("ISOLATION-ROLE-IS-UNPRIVILEGED", flags == (False, False, False, False, False, True))
    with psycopg.connect(a.connection_string(), autocommit=True) as mine:
        check("ISOLATION-ROLE-HAS-NO-CREATE-ON-DATABASE-OR-PUBLIC",
              refused(mine, "CREATE SCHEMA evil") and refused(mine, "CREATE TABLE public.evil (x int)")
              and refused(mine, "CREATE ROLE evil") and refused(mine, "ALTER ROLE " + p.role_name("deployment-a", KEY) + " SUPERUSER"))
    asyncio.run(seed(p, a, "deployment-a", "a"))
    asyncio.run(seed(p, b, "deployment-b", "b"))
    check("ISOLATION-OWN-SAVER-AND-STORE-WORK", True)
    other = p.schema_name("deployment-b", KEY)
    with psycopg.connect(a.connection_string(), autocommit=True) as mine:
        check("ISOLATION-RAW-SELECT-OTHER-DEPLOYMENT-REFUSED-BY-DB",
              all(refused(mine, f'SELECT * FROM "{other}"."{t}"') for t in TABLES))
        check("ISOLATION-RAW-UPDATE-OTHER-DEPLOYMENT-REFUSED-BY-DB",
              all(refused(mine, f'UPDATE "{other}"."{t}" SET {c} = {c}') for t, c in
                  (("checkpoints", "thread_id"), ("checkpoint_blobs", "thread_id"), ("checkpoint_writes", "thread_id"),
                   ("store", "prefix"))))
        check("ISOLATION-RAW-DELETE-OTHER-DEPLOYMENT-REFUSED-BY-DB",
              all(refused(mine, f'DELETE FROM "{other}"."{t}"') for t in TABLES))
        own = p.schema_name("deployment-a", KEY)
        check("ISOLATION-OWN-ROWS-READABLE-BY-RAW-SQL",
              mine.execute(f'SELECT count(*) FROM "{own}".checkpoints').fetchone()[0] == 1)
    with psycopg.connect(admin_uri, autocommit=True) as root:
        counts = [root.execute(f'SELECT count(*) FROM "{other}"."{t}" WHERE true').fetchone()[0] for t in ("checkpoints", "store")]
        check("ISOLATION-OTHER-ROWS-INTACT-AFTER-PROBES", counts == [1, 1])
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / "uri"
        p.write_uri_file(path, a)
        mode = stat.S_IMODE(os.stat(path).st_mode)
        link = Path(directory) / "link"
        link.symlink_to(path)
        inode, content = os.stat(path).st_ino, path.read_bytes()
        p.write_uri_file(link, a)  # a symlink at the final name is REPLACED by the rename, never followed or written through
        clobbered_link = os.stat(path).st_ino != inode or path.read_bytes() != content or link.is_symlink()
        check("ISOLATION-URI-FILE-IS-0600-AND-NOT-A-SYMLINK", mode == 0o600 and not clobbered_link and stat.S_IMODE(os.lstat(link).st_mode) == 0o600
              and p.resolve_postgres_target({"OMEGA_BRIDGE_POSTGRES_URI_PATH": str(path)}).connection_string() == a.connection_string())
    def stored_password():
        with psycopg.connect(admin_uri, autocommit=True) as root:
            return root.execute("SELECT rolpassword FROM pg_authid WHERE rolname = %s", (p.role_name("deployment-a", KEY),)).fetchone()[0]
    before, hash_before = a.connection_string(), stored_password()
    again = p.provision_deployment(admin, "deployment-a", key=KEY)
    with psycopg.connect(again.connection_string(), autocommit=True) as mine:
        still = mine.execute(f'SELECT count(*) FROM "{p.schema_name("deployment-a", KEY)}".checkpoints').fetchone()[0] == 1
    # The test server may trust local TCP, so a changed stored hash (not a refused login) is what proves the rotation.
    check("ISOLATION-PROVISION-IS-IDEMPOTENT-AND-ROTATES-PASSWORD",
          still and again.connection_string() != before and stored_password() != hash_before)
    asyncio.run(p.erase_provisioned(admin, "deployment-a", key=KEY))
    with psycopg.connect(admin_uri, autocommit=True) as root:
        schema_gone = root.execute("SELECT count(*) FROM pg_namespace WHERE nspname = %s", (p.schema_name("deployment-a", KEY),)).fetchone()[0] == 0
        role_gone = root.execute("SELECT count(*) FROM pg_roles WHERE rolname = %s", (p.role_name("deployment-a", KEY),)).fetchone()[0] == 0
        b_rows = root.execute(f'SELECT count(*) FROM "{other}".checkpoints').fetchone()[0]
    try:
        psycopg.connect(again.connection_string(), connect_timeout=5).close()
        can_login = True
    except psycopg.OperationalError:
        can_login = False
    check("ISOLATION-ERASE-DROPS-SCHEMA-ROLE-AND-LOGIN", schema_gone and role_gone and not can_login)
    check("ISOLATION-ERASE-LEAVES-OTHER-DEPLOYMENT", b_rows == 1)
    leak = ""
    try:
        p.provision_deployment(p.resolve_postgres_target({"POSTGRES_URI": "postgresql://adm:hunter2pw@127.0.0.1:1/none"}), "x", key=KEY)
    except Exception as error:
        leak = repr(error) + str(error)
    check("ISOLATION-ERRORS-NEVER-CARRY-USERINFO", leak != "" and "hunter2pw" not in leak and "adm" not in leak.replace("admin", ""))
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
            code = main(server.get_uri())
        except Exception as error:
            print("FAIL ISOLATION-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:200])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            server.cleanup()
    sys.exit(code)
