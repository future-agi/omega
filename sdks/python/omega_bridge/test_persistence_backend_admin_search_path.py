"""The admin connections pin search_path to pg_catalog: real Postgres (pgserver, scram), no live provider.

Run: python test_persistence_backend_admin_search_path.py     (fixture-class evidence: local userspace Postgres)

Provisioning and erasing run as the host's admin role. A role-level `ALTER ROLE ... SET search_path` on that admin
(or anything else that changes its search_path) must never make an unqualified catalog name resolve to a tenant's object.
The tenant schema planted here holds same-named objects: tables pg_roles / pg_namespace / pg_stat_activity and functions
pg_terminate_backend(int) / pg_advisory_lock(bigint) / pg_advisory_unlock(bigint) that record every call.

Two search paths are tried: `<tenant schema>, public` and `<tenant schema>, pg_catalog, public`. PostgreSQL searches
pg_catalog first when the path does not name it, so only the second ordering lets a planted object win a name; both are
asserted. The connect options themselves are asserted too: every admin connection passes -csearch_path=pg_catalog.
"""
from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
PYTHON_ROOT = HERE.parent
FAILED = []
SEEN = []
DEPLOYMENT = "dep-search-path"
KEY = b"search-path-hmac-key-0123456789abcdef"
ADMIN_ENV, KEY_ENV = "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH", "OMEGA_BRIDGE_POSTGRES_KEY_PATH"
PINNED = "-csearch_path=pg_catalog"
EXPECTED = (
    "SEARCH-PATH-API-TENANT-THEN-PUBLIC", "SEARCH-PATH-API-TENANT-BEFORE-CATALOG", "SEARCH-PATH-CLI-TENANT-BEFORE-CATALOG",
    "SEARCH-PATH-ADMIN-CONNECTS-PIN-PG-CATALOG",
)


def check(name, condition, detail=""):
    print(("PASS " if condition else "FAIL ") + name + (" " + detail if detail and not condition else ""), flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


def load(name):
    spec = importlib.util.spec_from_file_location(name, HERE / (name + ".py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules.setdefault(name, module)
    spec.loader.exec_module(module)
    return module


def names(root, query):
    return {row[0] for row in root.execute(query).fetchall()}


def plant(root, schema, role, tenant_schema):
    """Same-named objects in `schema`; the planted pg_roles / pg_namespace say the target role and schema already exist."""
    root.execute(f'CREATE SCHEMA "{schema}"')
    q = f'"{schema}".'
    for statement in (
        f"CREATE TABLE {q}calls (what text)",
        f"CREATE TABLE {q}pg_roles (rolname text)",
        f"CREATE TABLE {q}pg_namespace (nspname text)",
        f"CREATE TABLE {q}pg_stat_activity (usename text, pid int)",
        f"CREATE FUNCTION {q}pg_terminate_backend(int) RETURNS boolean LANGUAGE sql AS "
        f"$$ INSERT INTO {q}calls VALUES ('pg_terminate_backend'); SELECT false $$",
        f"CREATE FUNCTION {q}pg_advisory_lock(bigint) RETURNS void LANGUAGE sql AS $$ INSERT INTO {q}calls VALUES ('pg_advisory_lock') $$",
        f"CREATE FUNCTION {q}pg_advisory_unlock(bigint) RETURNS boolean LANGUAGE sql AS "
        f"$$ INSERT INTO {q}calls VALUES ('pg_advisory_unlock'); SELECT true $$",
    ):
        root.execute(statement)
    root.execute(f'INSERT INTO "{schema}".pg_roles VALUES (%s)', (role,))
    root.execute(f'INSERT INTO "{schema}".pg_namespace VALUES (%s)', (tenant_schema,))
    root.execute(f'INSERT INTO "{schema}".pg_stat_activity VALUES (%s, 4242)', (role,))


def snapshot(root):
    return (names(root, "SELECT rolname FROM pg_catalog.pg_roles"), names(root, "SELECT nspname FROM pg_catalog.pg_namespace"))


def main(cluster):
    import psycopg
    sys.path.insert(0, str(PYTHON_ROOT))
    from omega_bridge import persistence as p

    with psycopg.connect(cluster.uri(), autocommit=True) as root:
        root.execute("CREATE DATABASE omega_sp")
    superuser = psycopg.connect(cluster.uri("omega_sp"), autocommit=True)
    role, schema = p.role_name(DEPLOYMENT, KEY), p.schema_name(DEPLOYMENT, KEY)
    planted = "tenant_planted"
    superuser.execute("CREATE ROLE planner LOGIN SUPERUSER PASSWORD 'planner-pw'")
    plant(superuser, planted, role, schema)
    planner_uri = cluster.uri("omega_sp", user="planner", password="planner-pw")
    admin = p.resolve_postgres_target({"POSTGRES_URI": planner_uri})
    baseline = snapshot(superuser)

    def calls():
        return [row[0] for row in superuser.execute(f'SELECT what FROM "{planted}".calls').fetchall()]

    def run_cycle(path, name, via_cli=False):
        """Provision then erase as the planner role under `path`; return a failure description or ''."""
        superuser.execute(f'ALTER ROLE planner SET search_path = {path}')
        superuser.execute(f'TRUNCATE "{planted}".calls')
        problems = []
        try:
            if via_cli:
                with tempfile.TemporaryDirectory() as directory:
                    files = {}
                    for key, text in (("admin", planner_uri), ("key", KEY.decode())):
                        file = Path(directory) / key
                        descriptor = os.open(file, os.O_WRONLY | os.O_CREAT, 0o600)
                        os.write(descriptor, text.encode())
                        os.close(descriptor)
                        files[key] = file
                    env = {"PATH": os.environ["PATH"], ADMIN_ENV: str(files["admin"]), KEY_ENV: str(files["key"])}

                    def cli(*args):
                        done = subprocess.run([sys.executable, "-I", "-B", str(HERE / "provision_cli.py"), *args], env=env,
                                              capture_output=True, text=True, timeout=120)
                        try:
                            return json.loads(done.stdout.strip().splitlines()[0])
                        except (ValueError, IndexError):
                            return {}
                    first = cli("provision", "--deployment", DEPLOYMENT, "--uri-out", str(Path(directory) / "out" / "uri"))
                    if not (first.get("ok") is True and first.get("created") is True):
                        problems.append(f"provision answered {first}")
                    during = snapshot(superuser)
                    erased = cli("erase", "--deployment", DEPLOYMENT)
                    if erased != {"ok": True, "verb": "erase", "existed": True}:
                        problems.append(f"erase answered {erased}")
            else:
                p.provision_deployment(admin, DEPLOYMENT, key=KEY)
                during = snapshot(superuser)
                asyncio.run(p.erase_provisioned(admin, DEPLOYMENT, key=KEY))
        except Exception as error:  # noqa: BLE001
            problems.append(type(error).__name__ + ": " + str(error)[:120])
            try:
                during = snapshot(superuser)
            except Exception:  # noqa: BLE001
                during = baseline
        added_roles, added_schemas = during[0] - baseline[0], during[1] - baseline[1]
        if not problems:
            if added_roles != {role}:
                problems.append(f"roles changed by {sorted(added_roles)}")
            if not {schema} <= added_schemas <= {schema, p.EXT_SCHEMA}:
                problems.append(f"schemas changed by {sorted(added_schemas)}")
        after = snapshot(superuser)
        if (after[0], after[1] - {p.EXT_SCHEMA}) != (baseline[0], baseline[1] - {p.EXT_SCHEMA}) and not problems:
            problems.append("the erase left a role or schema behind")
        if calls():
            problems.append(f"planted functions ran: {sorted(set(calls()))}")
        if superuser.execute(f'SELECT count(*) FROM "{planted}".pg_roles').fetchone()[0] != 1:
            problems.append("planted pg_roles was modified")
        # leave a clean slate for the next cycle
        if role in snapshot(superuser)[0]:
            superuser.execute(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE')
            superuser.execute(f'DROP OWNED BY "{role}"')
            superuser.execute(f'DROP ROLE "{role}"')
        return "; ".join(problems)

    problem = run_cycle(f'"{planted}", public', "api-a")
    check("SEARCH-PATH-API-TENANT-THEN-PUBLIC", problem == "", problem)
    problem = run_cycle(f'"{planted}", pg_catalog, public', "api-b")
    check("SEARCH-PATH-API-TENANT-BEFORE-CATALOG", problem == "", problem)
    problem = run_cycle(f'"{planted}", pg_catalog, public', "cli-b", via_cli=True)
    check("SEARCH-PATH-CLI-TENANT-BEFORE-CATALOG", problem == "", problem)

    # Every admin connection pins the path itself, whatever the role's own setting is.
    superuser.execute("ALTER ROLE planner RESET search_path")
    seen = []
    real_sync, real_async = psycopg.connect, psycopg.AsyncConnection.connect

    def spy_sync(*args, **kwargs):
        seen.append(kwargs.get("options"))
        return real_sync(*args, **kwargs)

    async def spy_async(*args, **kwargs):
        seen.append(kwargs.get("options"))
        return await real_async(*args, **kwargs)

    psycopg.connect, psycopg.AsyncConnection.connect = spy_sync, spy_async
    try:
        p.provision_deployment(admin, DEPLOYMENT, key=KEY)
        asyncio.run(p.erase_provisioned(admin, DEPLOYMENT, key=KEY))
        cli = load("provision_cli")
        cli._admin_state(admin, role, schema)
    finally:
        psycopg.connect, psycopg.AsyncConnection.connect = real_sync, real_async
    check("SEARCH-PATH-ADMIN-CONNECTS-PIN-PG-CATALOG", len(seen) >= 3 and all(option == PINNED for option in seen), repr(seen))
    superuser.close()
    for name in EXPECTED:
        if name not in SEEN:
            check(name, False)
    return 1 if FAILED else 0


if __name__ == "__main__":
    bar = load("test_persistence_backend_isolation_bar")
    with tempfile.TemporaryDirectory() as directory:
        cluster = bar.Cluster(directory)
        try:
            code = main(cluster)
        except Exception as error:  # noqa: BLE001
            print("FAIL SEARCH-PATH-SUITE-ABORTED " + type(error).__name__ + ": " + str(error)[:300])
            code = 1
        finally:
            cluster.stop()
    sys.exit(code)
