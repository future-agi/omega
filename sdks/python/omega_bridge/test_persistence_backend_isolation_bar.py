"""Role, schema and connection isolation under Postgres: real Postgres with PASSWORD auth (never trust), raw SQL probes.

Fixture-class evidence: a throwaway userspace Postgres 16 (pgserver binaries) on a loopback port, scram-sha-256 for every
TCP login, no model, no external network.
Run: python test_persistence_backend_isolation_bar.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import asyncio
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve()
PYTHON_ROOT = HERE.parents[1]
FAILED, SEEN = [], []
KEY = b"host-only-key-for-the-test-0123456789"
EXPECTED = [
    "BAR5-CONNECT-REFUSED-ON-POSTGRES-TEMPLATE1-AND-OTHER-DB", "BAR5-CONNECT-STILL-WORKS-ON-BRIDGE-DB",
    "BAR6-NO-TENANT-ID-IN-PG-NAMESPACE-OR-PG-ROLES", "BAR6-NAMES-ARE-KEYED-AND-STABLE", "BAR6-DIFFERENT-KEY-DIFFERENT-NAMES",
    "BAR6-CHILD-USES-ITS-OWN-SCHEMA-WITHOUT-THE-KEY",
    "BAR7-CONNECTION-LIMIT-REFUSES-ONE-PAST", "BAR7-STATEMENT-TIMEOUT-CANCELS-PG-SLEEP",
    "BAR7-OLD-PASSWORD-FAILS-REAL-LOGIN-AFTER-REPROVISION", "BAR7-NEW-PASSWORD-LOGS-IN-WITH-REAL-AUTH",
    "BAR7-PASSWORD-IS-RANDOM-PER-DEPLOYMENT",
    "BAR8-CHILD-CANNOT-DROP-OR-ALTER-OUTSIDE-OWN-SCHEMA", "BAR8-HOST-ERASE-REMOVES-WHAT-CHILD-ERASE-CANNOT",
    "BAR9-DATABASE-CREATED-AFTER-PROVISIONING-IS-REVOKED-AT-NEXT-PROVISION", "BAR9-FAILED-REVOKE-HANDS-OUT-NO-URI",
    "BAR9-FAILED-REVOKE-ERROR-IS-FIXED-AND-NAMES-NO-DATABASE", "BAR10-IDLE-IN-TRANSACTION-SESSION-IS-ENDED",
    "BAR10-CONNECTION-LIMIT-KEPT-ON-REPROVISION",
]
TENANTS = ("acme-org-7731", "ws-blue-4402")


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Cluster:
    """initdb with scram for every host line; the superuser has a password, so no connection is trusted."""

    def __init__(self, root):
        import pgserver
        self.bin = Path(pgserver.__file__).parent / "pginstall" / "bin"
        self.data, self.port, self.password = Path(root) / "data", free_port(), secrets.token_urlsafe(18)
        pwfile = Path(root) / "pw"
        pwfile.write_text(self.password)
        subprocess.run([self.bin / "initdb", "-D", self.data, "-U", "admin", f"--pwfile={pwfile}", "--auth=scram-sha-256"],
                       check=True, capture_output=True)
        subprocess.run([self.bin / "pg_ctl", "-D", self.data, "-o",
                        f"-c listen_addresses=127.0.0.1 -p {self.port} -c unix_socket_directories={root}",
                        "-l", Path(root) / "log", "-w", "start"], check=True, capture_output=True)

    def uri(self, database="postgres", user="admin", password=None):
        return f"postgresql://{user}:{password or self.password}@127.0.0.1:{self.port}/{database}"

    def stop(self):
        subprocess.run([self.bin / "pg_ctl", "-D", self.data, "-m", "immediate", "stop"], capture_output=True)


def login_refused(uri):
    import psycopg
    try:
        psycopg.connect(uri, connect_timeout=5).close()
    except psycopg.OperationalError:
        return True
    return False


def child_uri(target, database):
    from urllib.parse import urlsplit, urlunsplit
    parts = urlsplit(target.connection_string())
    return urlunsplit((parts.scheme, parts.netloc, "/" + database, parts.query, ""))


def main(cluster):
    sys.path.insert(0, str(PYTHON_ROOT))
    import psycopg
    from omega_bridge import persistence as p

    admin_uri = cluster.uri("omega_h")
    with psycopg.connect(cluster.uri(), autocommit=True) as root:
        root.execute("CREATE DATABASE omega_h")
        root.execute("CREATE DATABASE other_db")
    admin = p.resolve_postgres_target({"POSTGRES_URI": admin_uri})
    a = p.provision_deployment(admin, TENANTS[0], key=KEY, connection_limit=3, statement_timeout_ms=1500)
    b = p.provision_deployment(admin, TENANTS[1], key=KEY)
    # 5: CONNECT is revoked from PUBLIC on the bridge DB and on every other DB, template databases included.
    check("BAR5-CONNECT-REFUSED-ON-POSTGRES-TEMPLATE1-AND-OTHER-DB",
          all(login_refused(child_uri(a, db)) for db in ("postgres", "template1", "other_db")))
    with psycopg.connect(a.connection_string()) as mine:
        check("BAR5-CONNECT-STILL-WORKS-ON-BRIDGE-DB", mine.execute("SELECT 1").fetchone() == (1,))
    # 6: names are a keyed HMAC; no tenant id (or a digest of one) shows up in the catalog.
    asyncio.run(_seed(p, a, TENANTS[0], KEY))
    with psycopg.connect(a.connection_string()) as mine:
        names = [r[0] for r in mine.execute("SELECT nspname FROM pg_namespace UNION ALL SELECT rolname FROM pg_roles")]
    import hashlib
    unkeyed = {hashlib.sha256(t.encode()).hexdigest()[:32] for t in TENANTS}
    check("BAR6-NO-TENANT-ID-IN-PG-NAMESPACE-OR-PG-ROLES",
          not any(t in n or t.replace("-", "_") in n or any(u in n for u in unkeyed) for n in names for t in TENANTS)
          and any(n.startswith("omega_bridge_") for n in names))
    check("BAR6-NAMES-ARE-KEYED-AND-STABLE",
          p.role_name(TENANTS[0], key=KEY) == p.role_name(TENANTS[0], key=KEY) != p.role_name(TENANTS[1], key=KEY)
          and p.schema_name(TENANTS[0], key=KEY).split("omega_bridge_")[1] == p.role_name(TENANTS[0], key=KEY).split("omega_bridge_r_")[1])
    check("BAR6-DIFFERENT-KEY-DIFFERENT-NAMES", p.role_name(TENANTS[0], key=KEY) != p.role_name(TENANTS[0], key=b"another-key-0123456789abcdef-xx"))
    # The child has no key: it learns its schema from its own role, and its saver/store land in that schema.
    p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": a.connection_string()}, TENANTS[0])
    mine_schema = p.schema_name(TENANTS[0])
    with psycopg.connect(a.connection_string()) as mine:
        rows = mine.execute(f'SELECT count(*) FROM "{mine_schema}".checkpoints').fetchone()[0]
    check("BAR6-CHILD-USES-ITS-OWN-SCHEMA-WITHOUT-THE-KEY", mine_schema == p.schema_name(TENANTS[0], key=KEY) and rows == 1)
    # 7: connection limit, role-level statement timeout, real password login.
    held = []
    try:
        for _ in range(3):
            held.append(psycopg.connect(a.connection_string(), autocommit=True))
        try:
            psycopg.connect(a.connection_string(), connect_timeout=5).close()
            over = False
        except psycopg.OperationalError:
            over = True
    finally:
        pass
    check("BAR7-CONNECTION-LIMIT-REFUSES-ONE-PAST", over and len(held) == 3)
    started = time.time()
    try:
        held[0].execute("SELECT pg_sleep(30)")
        cancelled = False
    except psycopg.errors.QueryCanceled:
        cancelled = time.time() - started < 10
    check("BAR7-STATEMENT-TIMEOUT-CANCELS-PG-SLEEP", cancelled)
    for connection in held:
        connection.close()
    again = p.provision_deployment(admin, TENANTS[0], key=KEY, connection_limit=3, statement_timeout_ms=1500)
    check("BAR7-OLD-PASSWORD-FAILS-REAL-LOGIN-AFTER-REPROVISION", login_refused(a.connection_string()))
    with psycopg.connect(again.connection_string()) as mine:
        check("BAR7-NEW-PASSWORD-LOGS-IN-WITH-REAL-AUTH", mine.execute("SELECT current_user").fetchone()[0] == p.role_name(TENANTS[0], key=KEY))
    from urllib.parse import urlsplit
    check("BAR7-PASSWORD-IS-RANDOM-PER-DEPLOYMENT", urlsplit(a.connection_string()).password != urlsplit(b.connection_string()).password
          and urlsplit(again.connection_string()).password != urlsplit(a.connection_string()).password
          and len(urlsplit(b.connection_string()).password) >= 32)
    # 8: the child's own role (the child erase route's identity) cannot drop or alter anything outside its schema.
    other_schema, other_role = p.schema_name(TENANTS[1], key=KEY), p.role_name(TENANTS[1], key=KEY)
    refused = []
    with psycopg.connect(again.connection_string(), autocommit=True) as mine:
        for statement in (f'DROP SCHEMA "{other_schema}" CASCADE', "DROP SCHEMA public CASCADE", f'DROP ROLE "{other_role}"',
                          f'ALTER ROLE "{other_role}" PASSWORD \'x\'', f'ALTER ROLE "{other_role}" NOLOGIN',
                          f'ALTER SCHEMA "{other_schema}" RENAME TO stolen', "DROP DATABASE other_db",
                          "ALTER SYSTEM SET max_connections = 1"):
            try:
                mine.execute(statement)
                refused.append(False)
            except psycopg.Error:
                refused.append(True)
    with psycopg.connect(admin_uri, autocommit=True) as root:
        intact = root.execute("SELECT count(*) FROM pg_namespace WHERE nspname = %s", (other_schema,)).fetchone()[0] == 1 \
            and root.execute("SELECT count(*) FROM pg_roles WHERE rolname = %s", (other_role,)).fetchone()[0] == 1
    check("BAR8-CHILD-CANNOT-DROP-OR-ALTER-OUTSIDE-OWN-SCHEMA", all(refused) and len(refused) == 8 and intact)
    asyncio.run(p.erase_provisioned(admin, TENANTS[0], key=KEY))
    with psycopg.connect(admin_uri, autocommit=True) as root:
        gone = root.execute("SELECT count(*) FROM pg_roles WHERE rolname = %s", (p.role_name(TENANTS[0], key=KEY),)).fetchone()[0] == 0
    check("BAR8-HOST-ERASE-REMOVES-WHAT-CHILD-ERASE-CANNOT", gone and login_refused(again.connection_string()))
    # 9: a database created AFTER provisioning is revoked again at the next provision (the host provisions on every start),
    # and a revoke that did not take effect hands out no URI.
    with psycopg.connect(cluster.uri(), autocommit=True) as root:
        root.execute("CREATE DATABASE later_db")
    b_again = p.provision_deployment(admin, TENANTS[1], key=KEY, connection_limit=3, statement_timeout_ms=1500, idle_in_transaction_timeout_ms=1000)
    check("BAR9-DATABASE-CREATED-AFTER-PROVISIONING-IS-REVOKED-AT-NEXT-PROVISION",
          login_refused(child_uri(b_again, "later_db")) and login_refused(child_uri(b_again, "template1")))
    original = p._revoke_public_connect
    p._revoke_public_connect = lambda root: None  # a revoke that silently did nothing
    handed, text = None, ""
    try:
        with psycopg.connect(cluster.uri(), autocommit=True) as root:
            root.execute("CREATE DATABASE after_failed_revoke")
        handed = p.provision_deployment(admin, TENANTS[1], key=KEY)
    except p.PersistenceConfigError as error:
        text = str(error) + repr(error) + repr(error.args)
    finally:
        p._revoke_public_connect = original
    check("BAR9-FAILED-REVOKE-HANDS-OUT-NO-URI", handed is None and text != "")
    check("BAR9-FAILED-REVOKE-ERROR-IS-FIXED-AND-NAMES-NO-DATABASE",
          text != "" and "after_failed_revoke" not in text and "later_db" not in text and "127.0.0.1" not in text.replace("host=127.0.0.1", ""))
    # 10: idle-in-transaction sessions are ended; the connection limit survives re-provisioning.
    sessions = p.provision_deployment(admin, TENANTS[1], key=KEY, connection_limit=3, statement_timeout_ms=1500, idle_in_transaction_timeout_ms=1000)
    idle = psycopg.connect(sessions.connection_string())
    idle.execute("SELECT 1")  # opens a transaction (autocommit off) and leaves it idle
    time.sleep(2.5)
    try:
        idle.execute("SELECT 1")
        ended = False
    except psycopg.Error:
        ended = True
    finally:
        try:
            idle.close()
        except psycopg.Error:
            pass
    check("BAR10-IDLE-IN-TRANSACTION-SESSION-IS-ENDED", ended)
    with psycopg.connect(admin_uri, autocommit=True) as root:
        limit = root.execute("SELECT rolconnlimit FROM pg_roles WHERE rolname = %s", (p.role_name(TENANTS[1], key=KEY),)).fetchone()[0]
    check("BAR10-CONNECTION-LIMIT-KEPT-ON-REPROVISION", limit == 3)
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


async def _seed(p, target, deployment, key):
    from langgraph.checkpoint.base import empty_checkpoint
    p.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": target.connection_string()}, deployment)
    async with p.open_saver(target, deployment) as saver:
        await saver.aput({"configurable": {"thread_id": "t", "checkpoint_ns": ""}}, empty_checkpoint(),
                         {"source": "input", "step": -1, "parents": {}}, {})


if __name__ == "__main__":
    sys.path.insert(0, str(PYTHON_ROOT))
    with tempfile.TemporaryDirectory() as directory:
        cluster = Cluster(directory)
        try:
            code = main(cluster)
        except Exception as error:
            print("FAIL BAR-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:200])
            code = 1
            for name in EXPECTED:
                if name not in SEEN:
                    print("FAIL " + name + " (not reached)")
        finally:
            cluster.stop()
    sys.exit(code)
