"""Platform CLI for the bridge's Postgres backend: provision and erase one deployment (never run inside the bridge child).

A platform (or the Studio host) runs this with the ADMIN database URI path and the HMAC key path in its ENVIRONMENT:

    OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH=<file>  OMEGA_BRIDGE_POSTGRES_KEY_PATH=<file>
    python -I -B provision_cli.py provision --deployment <id> --uri-out <path> [--owner <uid>:<gid>]
    python -I -B provision_cli.py erase     --deployment <id>
    (or: python -m omega_bridge.provision_cli ...)

Both paths come from the environment only, never from argv values, and each is opened with O_NOFOLLOW and checked by fstat: a
regular file, mode exactly 0600, owned by the effective uid, at most 4096 bytes (URI) / 1024 bytes (key). Contents never enter an
environment.

`provision` creates or rotates the deployment's role and schema (persistence.provision_deployment) and writes the CHILD URI to
--uri-out (a directory it creates 0700, or an existing one owned by us or --owner with no group/other bits, opened O_NOFOLLOW; the file is created under a temp name, owned and moded on its descriptor, then renamed; nothing is chowned by path; ownership moves to --owner only when that differs from ours).
`erase` drops the deployment's sessions, schema, grants and role (persistence.erase_provisioned). Both are idempotent; erase of a
deployment that was never provisioned is a success with existed:false. A missing record never means skip.

stdout is exactly ONE JSON object, and never a URI, password, host, userinfo or path; stderr is empty:
    provision: {"ok":true,"verb":"provision","schema":...,"role":...,"created":bool,"rotated":bool}
    erase:     {"ok":true,"verb":"erase","existed":bool}
    failure:   {"ok":false,"verb":...,"code":<fixed token>}
Exit codes: 0 ok; 2 usage; 3 config (missing, unreadable, symlinked, wrong-mode, wrong-owner or oversize admin or key file);
4 persistence_public_connect_remains; 5 database_unreachable; 6 erase_incomplete; 7 provision_failed; 8 interpreter_lacks_psycopg.
When the interpreter cannot import psycopg, stdout is exactly {"ok":false,"code":"interpreter_lacks_psycopg"} and nothing else is printed.
"""
import argparse
import asyncio
import json
import os
import stat
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from omega_bridge import persistence  # noqa: E402

ADMIN_ENV, KEY_ENV = "OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH", "OMEGA_BRIDGE_POSTGRES_KEY_PATH"
URI_MAX_BYTES, KEY_MAX_BYTES = 4096, 1024
EXIT_USAGE, EXIT_CONFIG, EXIT_PUBLIC_CONNECT, EXIT_UNREACHABLE, EXIT_ERASE, EXIT_PROVISION = 2, 3, 4, 5, 6, 7
EXIT_NO_PSYCOPG = 8


class ConfigRefused(Exception):
    """A host input path failed its checks; exit 3, and nothing about the path or its contents is printed."""


class Usage(Exception):
    pass


class LacksPsycopg(Exception):
    """The interpreter that runs this helper cannot import psycopg; exit 8 with one fixed code and nothing else."""


def _psycopg():
    try:
        import psycopg
    except ImportError:
        raise LacksPsycopg() from None
    return psycopg


class _Parser(argparse.ArgumentParser):
    def error(self, message):  # a fixed code only: argparse's own text can echo caller values
        raise Usage()


def _read_checked(path, max_bytes):
    """Open with O_NOFOLLOW, then fstat the descriptor: a regular file, mode exactly 0600, the effective uid's, within the cap."""
    if not path or not Path(path).is_absolute():
        raise ConfigRefused()
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        raise ConfigRefused() from None
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600 or info.st_uid != os.geteuid() or info.st_size > max_bytes:
            raise ConfigRefused()
        with os.fdopen(descriptor, "rb", closefd=False) as handle:
            return handle.read(max_bytes + 1)
    finally:
        os.close(descriptor)


def _inputs():
    """The admin target and the key, read through the checked descriptors (never a second open of a path)."""
    uri = _read_checked(os.environ.get(ADMIN_ENV), URI_MAX_BYTES).decode("utf-8", "replace").strip()
    key = _read_checked(os.environ.get(KEY_ENV), KEY_MAX_BYTES).strip()
    if len(key) < 16:
        raise ConfigRefused()
    try:
        admin = persistence.resolve_postgres_target({"POSTGRES_URI": uri})
    except persistence.PersistenceConfigError:
        raise ConfigRefused() from None
    if admin is None:
        raise ConfigRefused()
    return admin, key


def _owner(text):
    try:
        uid, gid = text.split(":")
        if not (uid.isdigit() and gid.isdigit()) or int(uid) > 2147483647 or int(gid) > 2147483647:
            raise ValueError
        return int(uid), int(gid)
    except ValueError:
        raise Usage() from None


def _admin_state(admin, role, schema):
    """(role exists, schema exists) over the admin connection; OperationalError means the database is unreachable."""
    psycopg = _psycopg()
    with psycopg.connect(admin.connection_string(), autocommit=True, connect_timeout=10, options=persistence.ADMIN_OPTIONS) as connection:
        has_role = connection.execute("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = %s", (role,)).fetchone() is not None
        has_schema = connection.execute("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = %s", (schema,)).fetchone() is not None
    return has_role, has_schema


def _emit(payload):
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")


def _fail(verb, code, exit_code):
    _emit({"ok": False, "verb": verb, "code": code})
    return exit_code


def _provision(args):
    psycopg = _psycopg()
    admin, key = _inputs()
    deployment = args.deployment
    role, schema = persistence.role_name(deployment, key), persistence.schema_name(deployment, key)
    try:
        had_role, _ = _admin_state(admin, role, schema)
    except psycopg.OperationalError:
        return _fail("provision", "database_unreachable", EXIT_UNREACHABLE)
    try:
        target = persistence.provision_deployment(admin, deployment, key=key)
    except persistence.PersistenceConfigError as error:
        if error.code == "persistence_public_connect_remains":
            return _fail("provision", "persistence_public_connect_remains", EXIT_PUBLIC_CONNECT)
        return _fail("provision", "provision_failed", EXIT_PROVISION)
    except Exception:
        return _fail("provision", "provision_failed", EXIT_PROVISION)
    try:
        out = Path(args.uri_out)
        if not out.is_absolute():
            raise Usage()
        out.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Descriptor-based: the directory is checked and the file written, owned and renamed through descriptors (persistence).
        persistence.write_uri_file(out, target, owner=_owner(args.owner) if args.owner else None)
    except Usage:
        raise
    except persistence.PersistenceConfigError as error:
        if error.code == "persistence_uri_dir_invalid":
            raise ConfigRefused() from None
        return _fail("provision", "provision_failed", EXIT_PROVISION)
    except Exception:
        return _fail("provision", "provision_failed", EXIT_PROVISION)
    _emit({"ok": True, "verb": "provision", "schema": schema, "role": role, "created": not had_role, "rotated": had_role})
    return 0


def _erase(args):
    psycopg = _psycopg()
    admin, key = _inputs()
    role, schema = persistence.role_name(args.deployment, key), persistence.schema_name(args.deployment, key)
    try:
        had_role, had_schema = _admin_state(admin, role, schema)
    except psycopg.OperationalError:
        return _fail("erase", "database_unreachable", EXIT_UNREACHABLE)
    try:
        asyncio.run(persistence.erase_provisioned(admin, args.deployment, key=key))
    except Exception:
        return _fail("erase", "erase_incomplete", EXIT_ERASE)
    _emit({"ok": True, "verb": "erase", "existed": bool(had_role or had_schema)})
    return 0


def main(argv):
    verb = argv[0] if argv and argv[0] in ("provision", "erase") else "usage"
    try:
        parser = _Parser(add_help=False)
        parser.add_argument("verb", choices=("provision", "erase"))
        parser.add_argument("--deployment", required=True)
        if verb == "provision":
            parser.add_argument("--uri-out", required=True)
            parser.add_argument("--owner")
        args = parser.parse_args(argv)
        if not args.deployment or len(args.deployment) > 4096:
            raise Usage()
        return _provision(args) if verb == "provision" else _erase(args)
    except Usage:
        return _fail(verb, "usage", EXIT_USAGE)
    except LacksPsycopg:
        _emit({"ok": False, "code": "interpreter_lacks_psycopg"})
        return EXIT_NO_PSYCOPG
    except ConfigRefused:
        return _fail(verb, "config", EXIT_CONFIG)
    except Exception:
        return _fail(verb, "provision_failed" if verb == "provision" else "erase_incomplete", EXIT_PROVISION if verb == "provision" else EXIT_ERASE)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
