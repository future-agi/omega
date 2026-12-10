"""Bridge persistence backend selection: Postgres when a database URI is configured, SQLite otherwise.

This module is configuration and policy only; it opens no connection. The URI is a secret: it is held in a
private slot, never appears in repr/str/errors, and errors carry a fixed code plus the host only.
"""
from __future__ import annotations

import hashlib
import ipaddress
import re
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

# Order is precedence: the *_PATH file beats env, POSTGRES_URI beats DATABASE_URI.
URI_NAMES = ("POSTGRES_URI", "DATABASE_URI")
# The host hands the child its own role's URI as a PATH in this variable (*_PATH, never *_FILE: a platform that expands every
# *_FILE variable would put the contents in an environment). The former POSTGRES_URI_FILE / DATABASE_URI_FILE names are not read,
# with no alias, but stay hidden from every child process.
FILE_NAMES = ("OMEGA_BRIDGE_POSTGRES_URI_PATH",)
HIDDEN_ENV_NAMES = (*URI_NAMES, *FILE_NAMES, *(name + "_FILE" for name in URI_NAMES))
SCHEMA_PREFIX = "omega_bridge_"
_SCHEMES = {"postgresql", "postgres"}
_STRONG_SSLMODES = {"require", "verify-ca", "verify-full"}
_MAX_URI_BYTES = 4096
_SCHEMA_PATTERN = re.compile(r"^omega_bridge_[0-9a-f]{32}$")


class PersistenceConfigError(Exception):
    """A configuration refusal. The message is a fixed code; it never carries any part of the URI."""

    def __init__(self, code="persistence_uri_invalid"):
        super().__init__(code)
        self.code = code


class PostgresTarget:
    __slots__ = ("_uri", "host", "sslmode")

    def __init__(self, uri, host, sslmode):
        self._uri, self.host, self.sslmode = uri, host, sslmode

    def connection_string(self):
        return self._uri

    def _loopback(self):
        host = self.host
        if host in ("localhost", "") or host.startswith("/"):
            return True
        try:
            return ipaddress.ip_address(host).is_loopback
        except ValueError:
            return False

    def tls_warning(self):
        """One value-free line for a non-loopback host without sslmode=require/verify-*; otherwise None."""
        if self._loopback() or self.sslmode in _STRONG_SSLMODES:
            return None
        return "persistence backend: connection is not required to use TLS; set sslmode=require or verify-full"

    def __repr__(self):
        return "PostgresTarget(<redacted>)"

    __str__ = __repr__


def _read_file(path):
    candidate = Path(path)
    if not candidate.is_absolute() or candidate.is_symlink() or not candidate.is_file():
        raise PersistenceConfigError("persistence_uri_file_invalid")
    data = candidate.read_bytes()
    if len(data) > _MAX_URI_BYTES:
        raise PersistenceConfigError("persistence_uri_file_invalid")
    return data.decode("utf-8", "replace").strip()


def resolve_postgres_target(environ):
    """The configured Postgres target, or None when the SQLite backend applies."""
    raw = None
    for name in FILE_NAMES:
        if environ.get(name):
            raw = _read_file(environ[name])
            break
    if raw is None:
        for name in URI_NAMES:
            if environ.get(name):
                raw = environ[name].strip()
                break
    if raw is None:
        return None
    if len(raw) > _MAX_URI_BYTES:
        raise PersistenceConfigError()
    try:
        parts = urlsplit(raw)
        host = parts.hostname or ""
        query = parse_qs(parts.query)
    except ValueError:
        raise PersistenceConfigError() from None
    if parts.scheme not in _SCHEMES or any(ch.isspace() for ch in raw):
        raise PersistenceConfigError()
    if not host and "host" not in query:
        host = ""
    sslmode = (query.get("sslmode") or [None])[-1]
    return PostgresTarget(raw, host or (query.get("host") or [""])[-1], sslmode)


def redact_error(error, target):
    """The only text a persistence failure may show: a fixed code and the host."""
    return f"persistence_backend_unavailable host={target.host}"


def child_environment(environ):
    """An environment for child processes: the URI variables are the process's own and are never inherited."""
    return {key: value for key, value in environ.items() if key not in HIDDEN_ENV_NAMES}


def tenant_token(deployment, key):
    """A keyed HMAC of the deployment id. The key is host-only; the token reveals no org, workspace or deployment id."""
    import hmac
    if not isinstance(deployment, str) or not deployment or not isinstance(key, (bytes, bytearray)) or len(key) < 16:
        raise ValueError("Invalid persistence deployment or key")
    return hmac.new(bytes(key), deployment.encode("utf-8"), hashlib.sha256).hexdigest()[:32]


def schema_name(deployment, key=None):
    """The deployment's own schema: a fixed prefix plus a token, so no caller text reaches an identifier.

    With the host's `key` the token is a keyed HMAC. A child holds no key: under a provisioned role it uses the schema
    named by its own role (see configure); otherwise (single-URI mode) the unkeyed digest.
    """
    if not isinstance(deployment, str) or not deployment:
        raise ValueError("Invalid persistence deployment")
    if key is not None:
        return SCHEMA_PREFIX + tenant_token(deployment, key)
    if _ACTIVE["schema"] is not None and str(deployment) == _ACTIVE["deployment"]:
        return _ACTIVE["schema"]
    return SCHEMA_PREFIX + hashlib.sha256(deployment.encode("utf-8")).hexdigest()[:32]


def erase_statement(schema):
    """Erase drops only a schema this module named; nothing outside it can be dropped."""
    if not _SCHEMA_PATTERN.match(schema):
        raise ValueError("Invalid persistence schema")
    return f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'


# ---- connections (Postgres): one schema per deployment, the saver's and store's own DDL only ----------------------

async def _connect(target, schema=None, *, read_only=False):
    """An autocommit connection whose search_path is the deployment's own schema (created if absent)."""
    from psycopg import AsyncConnection
    from psycopg.errors import InsufficientPrivilege
    from psycopg.rows import dict_row

    try:
        if schema is not None and not read_only:
            bootstrap = await AsyncConnection.connect(target.connection_string(), autocommit=True)
            try:
                await bootstrap.execute(f'CREATE SCHEMA IF NOT EXISTS "{_checked_schema(schema)}"')
            except InsufficientPrivilege:
                pass  # A provisioned role may not create schemas; its own schema already exists (provision_deployment).
            finally:
                await bootstrap.close()
        # A read-only open never creates the schema. (The session is not forced read-only: the SDK's get() is a statement with
        # a data-modifying CTE, so a read-only transaction would refuse it even with refresh_ttl=False.)
        extra = {"options": f"-csearch_path={_checked_schema(schema)},{EXT_SCHEMA}"} if schema is not None else {}
        return await AsyncConnection.connect(target.connection_string(), autocommit=True, prepare_threshold=0,
                                             row_factory=dict_row, **extra)
    except PersistenceConfigError:
        raise
    except Exception:
        # Driver text can carry the URI; only the fixed code and host leave this function.
        raise PersistenceConfigError(redact_error(None, target)) from None


def connect_sync(target, deployment, *, create=False, autocommit=False):
    """A sync connection (by default NON-autocommit: one transaction for the caller) on the deployment's own schema.

    The schema is created only when `create` is set; errors carry the fixed code and host only.
    """
    from psycopg import Connection
    from psycopg.errors import InsufficientPrivilege
    from psycopg.rows import dict_row

    schema = _checked_schema(schema_name(deployment))
    try:
        if create:
            with Connection.connect(target.connection_string(), autocommit=True) as bootstrap:
                try:
                    bootstrap.execute(f'CREATE SCHEMA IF NOT EXISTS "{schema}"')
                except InsufficientPrivilege:
                    pass  # A provisioned role's schema already exists.
        return Connection.connect(target.connection_string(), autocommit=autocommit, prepare_threshold=0,
                                  row_factory=dict_row, options=f"-csearch_path={schema},{EXT_SCHEMA}")
    except Exception:
        raise PersistenceConfigError(redact_error(None, target)) from None


def store_table_present(target, deployment):
    """Whether the deployment's schema already holds the Store table (an unused deployment has none; a read never creates it)."""
    with connect_sync(target, deployment, autocommit=True) as connection:
        return connection.execute("SELECT pg_catalog.to_regclass('store') IS NOT NULL AS present").fetchone()["present"]


def _checked_schema(schema):
    if not _SCHEMA_PATTERN.match(schema):
        raise ValueError("Invalid persistence schema")
    return schema


import contextlib  # noqa: E402


@contextlib.asynccontextmanager
async def open_saver(target, deployment, *, saver_class=None):
    """The deployment's AsyncPostgresSaver (or `saver_class`, a subclass of it); setup() runs only its own DDL inside the
    deployment's schema."""
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver

    connection = await _connect(target, schema_name(deployment))
    try:
        saver = (saver_class or AsyncPostgresSaver)(connection)
        await saver.setup()
        yield saver
    finally:
        await connection.close()


@contextlib.asynccontextmanager
async def open_store(target, deployment, *, ttl=None, index=None, read_only=False):
    """The deployment's AsyncPostgresStore, in the same per-deployment schema.

    `ttl` is the project's store.ttl ({default_ttl minutes, refresh_on_read}); the SDK enforces it on every read
    (an expired row is never returned) and the sweep below removes expired rows, idempotently, before the store is used.
    `read_only` is for inspection: no schema creation, no setup() migrations and no sweep (migrations run once, on the
    writer's boot-time open); the caller issues reads only.
    """
    from langgraph.store.postgres.aio import AsyncPostgresStore

    connection = await _connect(target, schema_name(deployment), read_only=read_only)
    try:
        options = {}
        if ttl is not None:
            # omit_expired: the SDK hides an expired row from get/search/namespaces even before a sweep removes it.
            options["ttl"] = {**{key: ttl[key] for key in ("default_ttl", "refresh_on_read") if key in ttl},
                              "omit_expired": True, "sweep_interval_minutes": None}
        if index is not None:
            # The entry's index names its text fields `text_fields` (the SQLite store's spelling); the Postgres store reads `fields`.
            options["index"] = {**{key: value for key, value in index.items() if key != "text_fields"},
                                **({"fields": index["text_fields"]} if "text_fields" in index else {})}
        store = AsyncPostgresStore(connection, **options)
        if not read_only:
            try:
                await store.setup()
            except Exception as error:
                if index is not None and _vector_missing(error):
                    # pgvector is installed by the host's provisioning, never by the child.
                    raise PersistenceConfigError("persistence_store_index_unavailable") from None
                raise
            if ttl is not None:
                await store.sweep_ttl()
        yield store
    finally:
        await connection.close()


async def erase(target, deployment):
    """Erase one deployment: drops only its own schema, so every checkpoint and Store row of the scope goes."""
    statement = erase_statement(schema_name(deployment))
    connection = await _connect(target)
    try:
        await connection.execute(statement)
    finally:
        await connection.close()


# ---- erase and rollback under Postgres: one deployment schema, thread rows keyed by thread_id -----------------------

SAVER_TABLES = ("checkpoints", "checkpoint_blobs", "checkpoint_writes")


def _sync_connect(target, schema):
    """A synchronous transactional connection in the deployment's schema. It never creates the schema."""
    import psycopg

    try:
        return psycopg.connect(target.connection_string(), prepare_threshold=None,
                               options=f"-csearch_path={_checked_schema(schema)}")
    except PersistenceConfigError:
        raise
    except Exception:
        raise PersistenceConfigError(redact_error(None, target)) from None


def _tables_present(connection, schema):
    """Which saver tables exist in the deployment schema (none before the first run)."""
    return {table for table in SAVER_TABLES if connection.execute(
        "SELECT to_regclass(%s)", (f'"{_checked_schema(schema)}"."{table}"',)).fetchone()[0] is not None}


async def forget_thread_rows(target, deployment, thread_id, entry_id):
    """Delete one entry's thread rows from the saver tables in one transaction (exact scoped id; a sibling entry's rows
    of the same thread id and a legacy unscoped row stay). Nothing outside this schema is addressed."""
    from omega_bridge import saver_scope

    thread_id = saver_scope.scoped_thread_id(entry_id, thread_id)
    schema = _checked_schema(schema_name(deployment))
    connection = await _connect(target)
    try:
        async with connection.transaction():
            for table in SAVER_TABLES:
                cursor = await connection.execute("SELECT to_regclass(%s) AS present", (f'"{schema}"."{table}"',))
                if (await cursor.fetchone())["present"] is not None:
                    await connection.execute(f'DELETE FROM "{schema}"."{table}" WHERE thread_id = %s', (thread_id,))
    except PersistenceConfigError:
        raise
    except Exception:
        raise PersistenceConfigError(redact_error(None, target)) from None
    finally:
        await connection.close()


async def forget_store_namespaces(target, deployment, label, thread_id):
    """Delete the thread's own long-term items from the deployment's Store: rows whose namespace is rooted at the thread id
    (under the project scope `label`), in one transaction. Every other namespace stays; no Store is ever created."""
    schema = _checked_schema(schema_name(deployment))
    text = label + "." + thread_id
    escaped = text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    connection = await _connect(target)
    try:
        async with connection.transaction():
            for table in ("store_vectors", "store"):
                cursor = await connection.execute("SELECT to_regclass(%s) AS present", (f'"{schema}"."{table}"',))
                if (await cursor.fetchone())["present"] is not None:
                    await connection.execute(f'DELETE FROM "{schema}"."{table}" WHERE prefix = %s OR prefix LIKE %s',
                                             (text, escaped + ".%"))
    except PersistenceConfigError:
        raise
    except Exception:
        raise PersistenceConfigError(redact_error(None, target)) from None
    finally:
        await connection.close()


def capture_rows(target, deployment, thread_id, *, entry_id, checkpoint_id=None, replay=None, edit_checkpoint_id=None):
    """The Postgres twin of registry._capture_checkpoint_rows: head/selected-base writes, never checkpoint payloads.

    Same frontier rules (root head, replay/selected base, active child heads, one edit base) over one REPEATABLE READ
    snapshot. uuid6 checkpoint IDs sort in creation order, so "IDs between this root and the next" replaces SQLite's
    rowid bounds. Blobs have no order: their (namespace, channel, version) keys are kept so restore can drop later ones.
    """
    from omega_bridge import saver_scope

    schema = _checked_schema(schema_name(deployment))
    # `thread_id` stays the original id in the journal and in the replay marker; every query uses the entry-scoped id.
    plain, thread_id = thread_id, saver_scope.scoped_thread_id(entry_id, thread_id)
    saved = {"backend": "postgres", "thread_id": plain, "entry_id": str(entry_id), "heads": [], "writes": [], "blobs": []}
    connection = _sync_connect(target, schema)
    try:
        import psycopg

        connection.isolation_level = psycopg.IsolationLevel.REPEATABLE_READ
        connection.read_only = True
        if _tables_present(connection, schema) != set(SAVER_TABLES):
            return saved  # No run has opened this deployment's saver yet.
        one = lambda sql, params: connection.execute(sql, params).fetchone()
        head = one('SELECT checkpoint_id FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = \'\' '
                   'ORDER BY checkpoint_id COLLATE "C" DESC LIMIT 1', (thread_id,))
        if head is None:
            return saved
        roots = [head[0]]
        if (checkpoint_id is None and isinstance(replay, list) and len(replay) == 3
                and replay[0] == plain and replay[2] == head[0] and isinstance(replay[1], str)):
            checkpoint_id = replay[1]
        if checkpoint_id is not None and checkpoint_id != head[0] and one(
                "SELECT 1 FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' AND checkpoint_id = %s",
                (thread_id, checkpoint_id)) is not None:
            roots.append(checkpoint_id)  # A replay can mutate an old root's pending writes.
        seen = set()
        for identity in roots:
            saved["heads"].append(["", identity])
            seen.add(("", identity))
            following = one("SELECT min(checkpoint_id COLLATE \"C\") FROM checkpoints WHERE thread_id = %s "
                            "AND checkpoint_ns = '' AND checkpoint_id COLLATE \"C\" > %s", (thread_id, identity))[0]
            bound, params = ("", ()) if following is None else (' AND checkpoint_id COLLATE "C" < %s', (following,))
            namespaces = connection.execute(
                "SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id = %s AND checkpoint_ns != '' "
                'AND checkpoint_id COLLATE "C" > %s' + bound + " ORDER BY checkpoint_ns",
                (thread_id, identity, *params)).fetchall()
            for (namespace,) in namespaces:
                child = one('SELECT checkpoint_id FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = %s '
                            'ORDER BY checkpoint_id COLLATE "C" DESC LIMIT 1', (thread_id, namespace))[0]
                if (namespace, child) not in seen:
                    saved["heads"].append([namespace, child])
                    seen.add((namespace, child))
        if (edit_checkpoint_id is not None and ("", edit_checkpoint_id) not in seen and one(
                "SELECT 1 FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' AND checkpoint_id = %s",
                (thread_id, edit_checkpoint_id)) is not None):
            saved["heads"].append(["", edit_checkpoint_id])
        for namespace, identity in saved["heads"]:
            for row in connection.execute(
                    "SELECT checkpoint_ns, checkpoint_id, task_id, idx, channel, type, task_path, blob "
                    "FROM checkpoint_writes WHERE thread_id = %s AND checkpoint_ns = %s AND checkpoint_id = %s "
                    "ORDER BY task_id, idx", (thread_id, namespace, identity)):
                saved["writes"].append([*row[:-1], None if row[-1] is None else bytes(row[-1]).hex()])
        # Bounded by the channels, not the history: the newest version per (namespace, channel). Versions only grow, so
        # a blob a later run adds is exactly one above (or a pair absent from) this frontier.
        saved["blobs"] = [list(row) for row in connection.execute(
            'SELECT checkpoint_ns, channel, max(version COLLATE "C") FROM checkpoint_blobs WHERE thread_id = %s '
            "GROUP BY checkpoint_ns, channel ORDER BY checkpoint_ns, channel", (thread_id,))]
        return saved
    finally:
        connection.close()


def restore_rows(target, deployment, saved):
    """Idempotent redo in ONE transaction: trim the thread to the captured frontier, put the head writes back."""
    from omega_bridge import saver_scope

    schema = _checked_schema(schema_name(deployment))
    thread_id, heads, writes, blobs = saved["thread_id"], saved["heads"], saved["writes"], saved["blobs"]
    entry_id = saved.get("entry_id")
    if not (isinstance(thread_id, str) and isinstance(entry_id, str) and isinstance(heads, list) and isinstance(writes, list) and isinstance(blobs, list)
            and all(isinstance(head, list) and len(head) == 2 and all(isinstance(v, str) for v in head) for head in heads)
            and all(isinstance(row, list) and len(row) == 8 for row in writes)
            and all(isinstance(row, list) and len(row) == 3 and all(isinstance(v, str) for v in row) for row in blobs)
            and (not heads or (heads[0][0] == "" and all(identity for _, identity in heads)))):
        raise ValueError("Invalid checkpoint snapshot")
    thread_id = saver_scope.scoped_thread_id(entry_id, thread_id)
    connection = _sync_connect(target, schema)
    try:
        with connection.transaction():
            if _tables_present(connection, schema) != set(SAVER_TABLES):
                if heads or writes or blobs:
                    raise ValueError("Checkpoint tables missing")
                return
            frontier = max((identity for _, identity in heads), default=None)
            for table in ("checkpoint_writes", "checkpoints"):
                if frontier is None:
                    connection.execute(f"DELETE FROM {table} WHERE thread_id = %s", (thread_id,))
                else:
                    connection.execute(f'DELETE FROM {table} WHERE thread_id = %s AND checkpoint_id COLLATE "C" > %s',
                                       (thread_id, frontier))
            frontier_of = {(namespace, channel): version for namespace, channel, version in blobs}
            current = connection.execute(
                "SELECT checkpoint_ns, channel, version FROM checkpoint_blobs WHERE thread_id = %s", (thread_id,)).fetchall()
            connection.cursor().executemany(
                "DELETE FROM checkpoint_blobs WHERE thread_id = %s AND checkpoint_ns = %s AND channel = %s AND version = %s",
                [(thread_id, *row) for row in current
                 if (row[0], row[1]) not in frontier_of or row[2].encode("utf-8") > frontier_of[(row[0], row[1])].encode("utf-8")])
            for namespace, identity in heads:
                connection.execute("DELETE FROM checkpoint_writes WHERE thread_id = %s AND checkpoint_ns = %s "
                                   "AND checkpoint_id = %s", (thread_id, namespace, identity))
            connection.cursor().executemany(
                "INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, idx, channel, type, "
                "task_path, blob) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)",
                [(thread_id, *row[:-1], bytes.fromhex(row[-1]) if row[-1] is not None else b"") for row in writes])
    finally:
        connection.close()


# ---- the process's configured backend: resolved once at start, URI variables then removed from the environment -----

_ACTIVE = {"target": None, "deployment": None, "schema": None}


def configure(environ, deployment):
    """Resolve the backend once and remove the URI variables so neither project code nor children can read them."""
    from omega_bridge import checkpointer_serde

    checkpointer_serde.capture(environ)  # the host's serde restriction flag, read before the bootstrap removes OMEGA_* names
    target = resolve_postgres_target(environ)
    _ACTIVE["target"], _ACTIVE["deployment"], _ACTIVE["schema"] = target, str(deployment), _provisioned_schema(target)
    for name in HIDDEN_ENV_NAMES:
        environ.pop(name, None)
    return target


def _provisioned_schema(target):
    """The schema a provisioned role (omega_bridge_r_<token>) owns, read from the URI's own user; None otherwise."""
    if target is None:
        return None
    from urllib.parse import unquote, urlsplit
    try:
        user = unquote(urlsplit(target.connection_string()).username or "")
    except ValueError:
        return None
    return SCHEMA_PREFIX + user[len(ROLE_PREFIX):] if _ROLE_PATTERN.match(user) else None


def active_target():
    return _ACTIVE["target"]


def active_deployment():
    return _ACTIVE["deployment"]


# ---- cross-process run admission (Postgres only): one session-level advisory lock per (deployment, entry, thread) ----

ADMISSION_WAIT_SECONDS = 30  # A run waiting longer for another process's run on its thread is refused as busy.
ADMISSION_POLL_SECONDS = 0.05


class AdmissionTimeout(Exception):
    """The thread stayed locked by another process for the whole wait."""


class AdmissionAbandoned(AdmissionTimeout):
    """The waiter was cancelled or its client left before the lock came free."""


def thread_lock_key(deployment, entry_id, thread_id):
    """A stable signed 64-bit key over (deployment schema, entry id, thread id); length-prefixed so parts cannot merge."""
    digest = hashlib.sha256()
    for part in (schema_name(deployment), str(entry_id), str(thread_id)):
        raw = part.encode("utf-8", "surrogatepass")
        digest.update(len(raw).to_bytes(8, "big") + raw)
    return int.from_bytes(digest.digest()[:8], "big", signed=True)


class ThreadLock:
    """A held lock. It lives on its own connection: closing it, or the process dying, releases the lock."""

    def __init__(self, connection, key):
        self._connection, self._key = connection, key

    def release(self):
        connection, self._connection = self._connection, None
        if connection is None:
            return
        try:
            connection.execute("SELECT pg_advisory_unlock(%s)", (self._key,))
        except Exception:
            pass  # closing the session below releases it regardless
        try:
            connection.close()
        except Exception:
            pass


def acquire_thread_lock(target, deployment, entry_id, thread_id, timeout=ADMISSION_WAIT_SECONDS, abandoned=None):
    """Block until this process holds the thread's cross-process lock; AdmissionTimeout after `timeout` seconds.

    `abandoned` is polled while waiting; true raises AdmissionAbandoned. Errors carry a fixed code plus host only.
    """
    import time
    import psycopg

    key = thread_lock_key(deployment, entry_id, thread_id)
    try:
        connection = psycopg.connect(target.connection_string(), autocommit=True, connect_timeout=10)
    except Exception:
        raise PersistenceConfigError(redact_error(None, target)) from None
    deadline = time.monotonic() + timeout
    try:
        while True:
            if abandoned is not None and abandoned():
                raise AdmissionAbandoned("admission_abandoned")
            if connection.execute("SELECT pg_try_advisory_lock(%s)", (key,)).fetchone()[0]:
                held, connection = ThreadLock(connection, key), None
                return held
            if time.monotonic() >= deadline:
                raise AdmissionTimeout("admission_timeout")
            time.sleep(ADMISSION_POLL_SECONDS)
    except psycopg.Error:
        raise PersistenceConfigError(redact_error(None, target)) from None
    finally:
        if connection is not None:
            connection.close()


# ---- per-deployment isolation: one role and one schema per deployment ------------------
#
# The child that receives a deployment's URI runs customer code, so whatever that URI reaches, raw SQL reaches.
# The host therefore provisions, over an ADMIN target the child never sees, a role that owns exactly its own schema,
# and hands the child only that role's URI. Other deployments' schemas grant it nothing, so the database itself
# refuses a SELECT, UPDATE or DELETE against them.

ROLE_PREFIX = "omega_bridge_r_"
_ROLE_PATTERN = re.compile(r"^omega_bridge_r_[0-9a-f]{32}$")


def role_name(deployment, key=None):
    """The deployment's own login role: a fixed prefix plus the same token as its schema (keyed when `key` is given)."""
    if not isinstance(deployment, str) or not deployment:
        raise ValueError("Invalid persistence deployment")
    token = tenant_token(deployment, key) if key is not None else hashlib.sha256(deployment.encode("utf-8")).hexdigest()[:32]
    return ROLE_PREFIX + token


def _checked_role(role):
    if not _ROLE_PATTERN.match(role):
        raise ValueError("Invalid persistence role")
    return role


def _with_credentials(target, role, password):
    from urllib.parse import quote, urlsplit, urlunsplit

    parts = urlsplit(target.connection_string())
    host = parts.hostname or ""
    netloc = quote(role, safe="") + ":" + quote(password, safe="") + "@" + (f"[{host}]" if ":" in host else host)
    if parts.port is not None:
        netloc += f":{parts.port}"
    return PostgresTarget(urlunsplit((parts.scheme, netloc, parts.path, parts.query, "")), target.host, target.sslmode)


def _revoke_public_connect(root):
    """REVOKE CONNECT FROM PUBLIC on every database in the cluster (template databases included)."""
    from psycopg import sql
    for (name,) in root.execute("SELECT datname FROM pg_catalog.pg_database").fetchall():
        root.execute(sql.SQL("REVOKE CONNECT ON DATABASE {} FROM PUBLIC").format(sql.Identifier(name)))


EXT_SCHEMA = "omega_bridge_ext"
# Every admin connection pins its own search_path: a role-level search_path (or a tenant schema ahead of pg_catalog)
# must never make a catalog name resolve to a tenant's object.
ADMIN_OPTIONS = "-csearch_path=pg_catalog"


def _vector_missing(error):
    from psycopg.errors import FeatureNotSupported, InsufficientPrivilege, UndefinedFile, UndefinedObject
    return isinstance(error, (InsufficientPrivilege, FeatureNotSupported, UndefinedFile, UndefinedObject))


def _vector_available(root):
    """True when the server offers the pgvector extension (installed once per database by provisioning)."""
    return root.execute("SELECT 1 FROM pg_catalog.pg_available_extensions WHERE name = 'vector'").fetchone() is not None


def _install_vector(root, role):
    """Install pgvector once per database in the shared schema and give `role` read-only use of it. Returns True when usable.

    The shared schema is owned by the admin; the role gets USAGE only (no CREATE), so it cannot add, alter or drop anything
    there, and cannot ALTER or DROP the extension (it owns neither). Without pgvector on the server this is a no-op:
    provisioning still works and the child's store.index answers the fixed persistence_store_index_unavailable code.
    """
    from psycopg import sql
    if not _vector_available(root):
        return False
    root.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {}").format(sql.Identifier(EXT_SCHEMA)))
    root.execute(sql.SQL("REVOKE ALL ON SCHEMA {} FROM PUBLIC").format(sql.Identifier(EXT_SCHEMA)))
    root.execute(sql.SQL("CREATE EXTENSION IF NOT EXISTS vector SCHEMA {}").format(sql.Identifier(EXT_SCHEMA)))
    root.execute(sql.SQL("GRANT USAGE ON SCHEMA {} TO {}").format(sql.Identifier(EXT_SCHEMA), sql.Identifier(role)))
    return True


def _public_connect_databases(root):
    """The databases whose ACL still grants CONNECT to PUBLIC (a NULL ACL is the default, which does)."""
    return root.execute(
        "SELECT d.datname FROM pg_catalog.pg_database d, pg_catalog.aclexplode(coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba))) a "
        "WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT'").fetchall()


def provision_deployment(admin, deployment, *, key, connection_limit=50, statement_timeout_ms=60000, idle_in_transaction_timeout_ms=60000):
    """Create (or rotate) the deployment's role and schema over the admin target; return the CHILD target.

    The role is NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS and owns only its own schema. CREATE on
    the database and on `public` is revoked from PUBLIC (so no role, this one included, can add objects to a shared
    place), CONNECT is revoked from PUBLIC on every database in the cluster (template databases included) and granted
    to the role on the bridge database only, and the role is the only one granted USAGE on its schema. Names are a
    keyed HMAC of the deployment id (`key` is host-only). The role has a CONNECTION LIMIT and a role-level
    statement_timeout (a session can still SET its own; the role default bounds code that does not). Calling it again
    rotates the random password, so an old URI file stops working. Errors carry the fixed code and the host only.
    """
    import secrets
    import psycopg
    from psycopg import sql

    if not (isinstance(connection_limit, int) and connection_limit >= 1 and isinstance(statement_timeout_ms, int) and statement_timeout_ms >= 1
            and isinstance(idle_in_transaction_timeout_ms, int) and idle_in_transaction_timeout_ms >= 1):
        raise ValueError("Invalid role limits")
    role, schema = _checked_role(role_name(deployment, key)), _checked_schema(schema_name(deployment, key))
    password = secrets.token_urlsafe(32)
    try:
        with psycopg.connect(admin.connection_string(), autocommit=True, options=ADMIN_OPTIONS) as root:
            database = sql.Identifier(root.execute("SELECT pg_catalog.current_database()").fetchone()[0])
            lock = int.from_bytes(hashlib.sha256(role.encode()).digest()[:8], "big", signed=True)
            root.execute("SELECT pg_catalog.pg_advisory_lock(%s)", (lock,))
            try:
                exists = root.execute("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = %s", (role,)).fetchone() is not None
                flags = sql.SQL("LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT {} PASSWORD {}").format(sql.Literal(connection_limit), sql.Literal(password))
                root.execute(sql.SQL("{} ROLE {} {}").format(sql.SQL("ALTER" if exists else "CREATE"), sql.Identifier(role), flags))
                _revoke_public_connect(root)
                root.execute(sql.SQL("REVOKE CREATE ON DATABASE {} FROM PUBLIC").format(database))
                root.execute(sql.SQL("GRANT CONNECT ON DATABASE {} TO {}").format(database, sql.Identifier(role)))
                root.execute(sql.SQL("REVOKE CREATE ON SCHEMA public FROM PUBLIC"))
                root.execute(sql.SQL("CREATE SCHEMA IF NOT EXISTS {} AUTHORIZATION {}").format(sql.Identifier(schema), sql.Identifier(role)))
                root.execute(sql.SQL("REVOKE ALL ON SCHEMA {} FROM PUBLIC").format(sql.Identifier(schema)))
                root.execute(sql.SQL("ALTER ROLE {} SET search_path = {}, {}").format(sql.Identifier(role), sql.Identifier(schema), sql.Identifier(EXT_SCHEMA)))
                _install_vector(root, role)
                root.execute(sql.SQL("ALTER ROLE {} SET statement_timeout = {}").format(
                    sql.Identifier(role), sql.Literal(f"{statement_timeout_ms}ms")))
                root.execute(sql.SQL("ALTER ROLE {} SET idle_in_transaction_session_timeout = {}").format(
                    sql.Identifier(role), sql.Literal(f"{idle_in_transaction_timeout_ms}ms")))
                if _public_connect_databases(root):  # fail closed: never hand out a URI while any database grants PUBLIC CONNECT
                    raise PersistenceConfigError("persistence_public_connect_remains")
            finally:
                root.execute("SELECT pg_catalog.pg_advisory_unlock(%s)", (lock,))
    except PersistenceConfigError:
        raise
    except Exception:
        raise PersistenceConfigError(redact_error(None, admin)) from None
    return _with_credentials(admin, role, password)


def write_uri_file(path, target, owner=None):
    """Write the target's URI to `path` through descriptors only: never a chown, chmod or open of the final name by path.

    The directory is opened O_DIRECTORY|O_NOFOLLOW and fstat-checked (owned by the running uid or the declared `owner`, no group
    or other bits; anything else is PersistenceConfigError persistence_uri_dir_invalid). The file is created under a NEW temp name
    inside it, relative to that directory descriptor (O_CREAT|O_EXCL|O_NOFOLLOW, 0600), given its owner and mode on its
    DESCRIPTOR, written and fsynced, then renamed onto the final name, and the directory is fsynced. A final name that already
    exists as a symlink, a hardlink or another owner's file is replaced by the rename and never followed or written through.
    `owner` is (uid, gid); ownership moves, on descriptors, only when it differs from the running identity.
    """
    import os
    import secrets
    import stat as stat_module

    destination = os.fspath(path)
    directory, name = os.path.split(destination)
    if not directory or not name or name in (".", ".."):
        raise PersistenceConfigError("persistence_uri_dir_invalid")
    try:
        directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    except OSError:
        raise PersistenceConfigError("persistence_uri_dir_invalid") from None
    try:
        info = os.fstat(directory_fd)
        allowed = {os.geteuid()} | ({owner[0]} if owner is not None else set())
        if info.st_uid not in allowed or stat_module.S_IMODE(info.st_mode) & 0o077:
            raise PersistenceConfigError("persistence_uri_dir_invalid")
        change = owner is not None and tuple(owner) != (os.getuid(), os.getgid())
        temporary = ".uri-" + secrets.token_hex(8)
        descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory_fd)
        try:
            os.fchmod(descriptor, 0o600)
            if change:
                os.fchown(descriptor, owner[0], owner[1])
            os.write(descriptor, target.connection_string().encode("utf-8"))
            os.fsync(descriptor)
        except BaseException:
            os.close(descriptor)
            os.unlink(temporary, dir_fd=directory_fd)
            raise
        os.close(descriptor)
        os.rename(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
        if change:
            os.fchown(directory_fd, owner[0], owner[1])
        os.fchmod(directory_fd, 0o700)
        os.fsync(directory_fd)
    finally:
        os.close(directory_fd)


async def erase_provisioned(admin, deployment, *, key):
    """Erase a provisioned deployment over the admin target: its sessions, schema, grants and role all go."""
    from psycopg import AsyncConnection, sql

    role, schema = _checked_role(role_name(deployment, key)), _checked_schema(schema_name(deployment, key))
    try:
        connection = await AsyncConnection.connect(admin.connection_string(), autocommit=True, options=ADMIN_OPTIONS)
    except Exception:
        raise PersistenceConfigError(redact_error(None, admin)) from None
    try:
        await connection.execute("SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE usename = %s AND pid <> pg_catalog.pg_backend_pid()", (role,))
        await connection.execute(sql.SQL("DROP SCHEMA IF EXISTS {} CASCADE").format(sql.Identifier(schema)))
        if (await (await connection.execute("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = %s", (role,))).fetchone()) is not None:
            await connection.execute(sql.SQL("DROP OWNED BY {}").format(sql.Identifier(role)))
            await connection.execute(sql.SQL("DROP ROLE {}").format(sql.Identifier(role)))
    except Exception:
        raise PersistenceConfigError(redact_error(None, admin)) from None
    finally:
        await connection.close()
