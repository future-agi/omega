"""Pure-Python tests for the bridge persistence backend selection.

Deterministic fixture tests: no database is contacted. They pin how the Postgres URI is read, kept secret,
reported and scoped. Run: python test_persistence_backend_config.py
"""
from __future__ import annotations

import hashlib
import os
import sys
import tempfile
from pathlib import Path

SECRET = "s3cr3t-Passw0rd"
URI = f"postgresql://svc:{SECRET}@db.example.net:5432/app?sslmode=require"
FAILED = []


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILED.append(name)


def main():
    from omega_bridge import persistence as p

    check("PERSIST-UNSET-SQLITE", p.resolve_postgres_target({}) is None)
    check("PERSIST-ENV-POSTGRES_URI", p.resolve_postgres_target({"POSTGRES_URI": URI}).host == "db.example.net")
    check("PERSIST-ENV-DATABASE_URI", p.resolve_postgres_target({"DATABASE_URI": URI}).host == "db.example.net")
    check("PERSIST-POSTGRES_URI-WINS", p.resolve_postgres_target(
        {"POSTGRES_URI": URI, "DATABASE_URI": "postgresql://other/x"}).host == "db.example.net")
    with tempfile.TemporaryDirectory() as directory:
        secret_file = Path(directory) / "uri"
        secret_file.write_text(URI + "\n")
        target = p.resolve_postgres_target({"OMEGA_BRIDGE_POSTGRES_URI_PATH": str(secret_file), "POSTGRES_URI": "postgresql://env/x"})
        check("PERSIST-FILE-PREFERRED-OVER-ENV", target is not None and target.host == "db.example.net")
        check("PERSIST-FILE-URI-USED", target.connection_string() == URI)
        link = Path(directory) / "link"
        link.symlink_to(secret_file)
        try:
            p.resolve_postgres_target({"OMEGA_BRIDGE_POSTGRES_URI_PATH": str(link)})
            check("PERSIST-FILE-SYMLINK-REFUSED", False)
        except p.PersistenceConfigError as error:
            check("PERSIST-FILE-SYMLINK-REFUSED", SECRET not in str(error))
    target = p.resolve_postgres_target({"POSTGRES_URI": URI})
    check("PERSIST-REPR-NO-SECRET", SECRET not in repr(target) and SECRET not in str(target) and "svc" not in repr(target))
    try:
        p.resolve_postgres_target({"POSTGRES_URI": f"mysql://u:{SECRET}@h/x"})
        check("PERSIST-BAD-SCHEME-REFUSED", False)
    except p.PersistenceConfigError as error:
        check("PERSIST-BAD-SCHEME-REFUSED", SECRET not in str(error) and error.code == "persistence_uri_invalid")
    try:
        p.resolve_postgres_target({"POSTGRES_URI": "not a uri " + SECRET})
        check("PERSIST-GARBAGE-ERROR-NO-SECRET", False)
    except p.PersistenceConfigError as error:
        check("PERSIST-GARBAGE-ERROR-NO-SECRET", SECRET not in str(error) and SECRET not in repr(error.args))
    message = p.redact_error(RuntimeError(f"connection to {URI} failed for svc:{SECRET}"), target)
    check("PERSIST-ERROR-CODE-AND-HOST-ONLY", message == "persistence_backend_unavailable host=db.example.net")
    check("PERSIST-HIDDEN-NAMES", {"POSTGRES_URI", "DATABASE_URI", "OMEGA_BRIDGE_POSTGRES_URI_PATH", "POSTGRES_URI_FILE", "DATABASE_URI_FILE"} <= set(p.HIDDEN_ENV_NAMES))
    with tempfile.TemporaryDirectory() as ignored_directory:
        ignored = Path(ignored_directory) / "uri"
        ignored.write_text(URI + "\n")
        check("PERSIST-OLD-FILE-NAMES-IGNORED", p.resolve_postgres_target({"POSTGRES_URI_FILE": str(ignored)}) is None
              and p.resolve_postgres_target({"DATABASE_URI_FILE": str(ignored)}) is None)
        check("PERSIST-CHILD-CONFIGURES-FROM-URI-PATH-ONLY", p.FILE_NAMES == ("OMEGA_BRIDGE_POSTGRES_URI_PATH",)
              and p.resolve_postgres_target({"OMEGA_BRIDGE_POSTGRES_URI_PATH": str(ignored)}).host == "db.example.net")
    child = p.child_environment({"PATH": "/bin", "POSTGRES_URI": URI, "DATABASE_URI": URI, "DATABASE_URI_FILE": "/x", "POSTGRES_URI_FILE": "/y", "OMEGA_BRIDGE_POSTGRES_URI_PATH": "/z"})
    check("PERSIST-NOT-PASSED-TO-CHILDREN", child == {"PATH": "/bin"})
    # TLS: sslmode honoured, non-loopback without require/verify gets one value-free warning.
    check("PERSIST-SSLMODE-HONOURED", target.sslmode == "require" and target.tls_warning() is None)
    weak = p.resolve_postgres_target({"POSTGRES_URI": f"postgresql://u:{SECRET}@db.example.net/app"})
    warning = weak.tls_warning()
    check("PERSIST-NONLOOPBACK-NO-SSL-WARNS", warning is not None and "\n" not in warning and SECRET not in warning
          and "db.example.net" not in warning)
    local = p.resolve_postgres_target({"POSTGRES_URI": "postgresql://u@127.0.0.1/app"})
    check("PERSIST-LOOPBACK-NO-WARNING", local.tls_warning() is None)
    disabled = p.resolve_postgres_target({"POSTGRES_URI": "postgresql://u@db.example.net/app?sslmode=disable"})
    check("PERSIST-SSLMODE-DISABLE-NONLOOPBACK-WARNS", disabled.tls_warning() is not None)
    verify = p.resolve_postgres_target({"POSTGRES_URI": "postgresql://u@db.example.net/app?sslmode=verify-full"})
    check("PERSIST-VERIFY-FULL-NO-WARNING", verify.tls_warning() is None)
    # Isolation: own schema per deployment, allowlisted identifier only.
    one, two = p.schema_name("deployment-one"), p.schema_name("deployment-two")
    check("PERSIST-SCHEMA-PER-DEPLOYMENT", one != two and one == p.schema_name("deployment-one"))
    check("PERSIST-SCHEMA-IDENTIFIER-SAFE", all(name.startswith("omega_bridge_") and name.replace("_", "").isalnum()
          and name == name.lower() and len(name) <= 63 for name in (one, two, p.schema_name('x"; DROP SCHEMA public;--'))))
    check("PERSIST-SCHEMA-DIGEST", one == "omega_bridge_" + hashlib.sha256(b"deployment-one").hexdigest()[:32])
    try:
        p.schema_name("")
        check("PERSIST-SCHEMA-EMPTY-REFUSED", False)
    except ValueError:
        check("PERSIST-SCHEMA-EMPTY-REFUSED", True)
    # Erase only touches the bridge's own schema.
    statement = p.erase_statement(one)
    check("PERSIST-ERASE-OWN-SCHEMA-ONLY", statement == f'DROP SCHEMA IF EXISTS "{one}" CASCADE')
    try:
        p.erase_statement("public")
        check("PERSIST-ERASE-REFUSES-FOREIGN-SCHEMA", False)
    except ValueError:
        check("PERSIST-ERASE-REFUSES-FOREIGN-SCHEMA", True)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    sys.exit(main())
