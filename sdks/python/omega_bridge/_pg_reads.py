"""Mode-selected read twins for the langgraph suites. Test helper only; never imported by product code.

The suites used to read `checkpoints.sqlite3` / `store.sqlite3` directly. Under OMEGA_BRIDGE_TEST_POSTGRES=1 the
bridge child keeps those rows in its deployment's Postgres schema instead, so a suite asks this module:

    is_pg()                    -> True in Postgres mode
    target(path)               -> (uri, schema) for the deployment that owns `path` (any path under its data root), or None
    sync_conn(path)            -> psycopg connection (dict rows, autocommit) with search_path = the deployment schema
    checkpoint_saver(path)     -> saver(path) for a child's data path in Postgres mode, else the SQLite saver on the file
    saver(path)                -> async context manager: the entry-scoped saver on that schema (original thread ids; no setup)
    store(path)                -> async context manager: AsyncPostgresStore on that schema (no setup, reads only)
    thread_checkpoint_rows(path, thread)  -> [{checkpoint_ns, checkpoint_id, parent_checkpoint_id, metadata}] oldest first
    thread_write_rows(path, thread, checkpoint_id=None) -> [{checkpoint_ns, checkpoint_id, task_id, idx, channel, type}]

Only the CHILD's own per-deployment URI file is read (written by the harness' `_postgres_uri_path`, mode 0600). The URI
is never printed or returned in an exception; the admin file is never touched here.
"""
from __future__ import annotations

import contextlib
import hashlib
import os
import re
from pathlib import Path
from urllib.parse import unquote, urlsplit

_ROLE = re.compile(r"^omega_bridge_r_[0-9a-f]{8,64}$")


def is_pg():
    return os.environ.get("OMEGA_BRIDGE_TEST_POSTGRES") == "1"


_SELECTION = None


def bind(selection_module):
    """Pass the loaded test_langgraph_selection module; its HARNESS (the fixture's tests/test_langgraph.py, loaded by
    preflight) owns the provisioning state."""
    global _SELECTION
    _SELECTION = selection_module


def _harness():
    return getattr(_SELECTION, "HARNESS", None)


def _uri_file(path):
    harness = _harness()
    state = getattr(harness, "_PG", None) if harness is not None else None
    if not state or "dir" not in state:
        return None
    base = Path(state["dir"].name)
    current = Path(path).resolve()
    for candidate in (current, *current.parents):
        file = base / ("uri-" + hashlib.sha256(str(candidate).encode()).hexdigest()[:16])
        if file.is_file():
            return file
    return None


def target(path):
    file = _uri_file(path)
    if file is None:
        return None
    uri = file.read_text().strip()
    user = unquote(urlsplit(uri).username or "")
    if not _ROLE.match(user):
        return None
    return uri, "omega_bridge_" + user[len("omega_bridge_r_"):]


def _require(path):
    found = target(path)
    if found is None:
        raise AssertionError("pg_target_missing")
    return found


def _raw_sync_conn(path):
    import psycopg
    from psycopg.rows import dict_row
    uri, schema = _require(path)
    return psycopg.connect(uri, autocommit=True, prepare_threshold=None, row_factory=dict_row,
                           options="-csearch_path=" + schema)


_THREAD_LITERAL = re.compile(r"thread_id\s*=\s*'([^']*)'")
_THREAD_PARAM = re.compile(r"thread_id\s*=\s*%s")


class _ScopedConnection:
    """The suites' raw SQL names the ORIGINAL thread id (`thread_id = 'stable'` or `thread_id = %s`); under Postgres the
    table stores the entry-scoped id (saver_scope.py), so this connection rewrites exactly those two equality forms to the
    scoped id of the entry that owns the data path. Everything else (INSERT ... SELECT thread_id, namespaces) is untouched."""

    def __init__(self, raw, path, entry):
        self._raw, self._path, self._entry = raw, path, entry

    def _scoped(self, thread):
        from omega_bridge import saver_scope
        if self._entry is None:
            self._entry = entry_of(self._path, self._raw)
        return saver_scope.scoped_thread_id(self._entry, thread)

    def execute(self, query, params=None, *args, **kwargs):
        if isinstance(query, str) and "thread_id" in query:
            query = _THREAD_LITERAL.sub(lambda m: "thread_id = '" + self._scoped(m.group(1)).replace("'", "''") + "'", query)
            if params is not None and not isinstance(params, dict):
                params = list(params)
                for match in _THREAD_PARAM.finditer(query):
                    index = query[:match.start()].count("%s")
                    if index < len(params) and isinstance(params[index], str):
                        params[index] = self._scoped(params[index])
        return self._raw.execute(query, params, *args, **kwargs)

    def __enter__(self):
        self._raw.__enter__()
        return self

    def __exit__(self, *exc):
        return self._raw.__exit__(*exc)

    def __getattr__(self, name):
        return getattr(self._raw, name)

    def __setattr__(self, name, value):
        if name in ("_raw", "_path", "_entry"):
            object.__setattr__(self, name, value)
        else:
            setattr(self._raw, name, value)  # e.g. `connection.autocommit = False`


def sync_conn(path, entry=None):
    return _ScopedConnection(_raw_sync_conn(path), path, entry)


def _present(connection, table):
    return connection.execute("SELECT to_regclass(%s) AS t", (table,)).fetchone()["t"] is not None


ENTRY_HINTS = ("chosen", "agent", "left", "right", "other", "own", "a", "b", "first", "second", "missing")


def _leaf_hashes(path):
    """(sha256 of the entry id, sha256 of the thread or run id) from a bridge data path adapters/<h>/threads|runs/<h>/..."""
    parts = Path(path).parts
    for index, part in enumerate(parts):
        if part == "adapters" and len(parts) > index + 3 and parts[index + 2] in ("threads", "runs"):
            return parts[index + 1], parts[index + 3]
    return None


def entry_of(path, connection=None, entry=None):
    """The entry id that owns the bridge data path: found among the stored scoped ids (its hash is in the path), else a
    well-known test entry whose hash matches, else the explicit `entry`. Postgres rows carry the entry (saver_scope.py)."""
    if entry is not None:
        return entry
    from omega_bridge import saver_scope

    hashes = _leaf_hashes(path)
    digest = lambda text: hashlib.sha256(text.encode("utf-8")).hexdigest()
    if hashes is None:
        return ENTRY_HINTS[0]
    if connection is not None:
        for table in ("checkpoints", "checkpoint_writes", "checkpoint_blobs"):
            if _present(connection, table):
                for row in connection.execute(f"SELECT DISTINCT thread_id FROM {table}"):
                    pair = saver_scope.split_scoped(row["thread_id"])
                    if pair is not None and digest(pair[0]) == hashes[0]:
                        return pair[0]
    for hint in ENTRY_HINTS:
        if digest(hint) == hashes[0]:
            return hint
    return ENTRY_HINTS[0]


def checkpoint_saver(path, serde=None):
    """The saver for `path`: the deployment's entry-scoped Postgres saver when `path` belongs to a bridge child's data root
    under Postgres mode, else the plain SQLite saver on that file (native oracle databases are outside the deployment).
    `serde` is the serializer the project's checkpointer.serde builds (None: LangGraph's default)."""
    if is_pg() and target(path) is not None:
        return saver(path, serde=serde)
    return _sqlite_saver(path, serde)


@contextlib.asynccontextmanager
async def _sqlite_saver(path, serde):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    async with AsyncSqliteSaver.from_conn_string(str(path)) as reader:
        if serde is not None:
            reader.serde = serde
        yield reader


@contextlib.asynccontextmanager
async def saver(path, entry=None, serde=None):
    """A saver on the deployment schema, restricted to the entry that owns `path` (original thread ids in and out)."""
    from langgraph.checkpoint.postgres.aio import AsyncPostgresSaver
    from psycopg import AsyncConnection
    from psycopg.rows import dict_row
    from omega_bridge import saver_scope
    uri, schema = _require(path)
    with _raw_sync_conn(path) as probe:
        owner = entry_of(path, probe, entry)
    connection = await AsyncConnection.connect(uri, autocommit=True, prepare_threshold=0, row_factory=dict_row,
                                               options="-csearch_path=" + schema)
    try:
        yield saver_scope.EntryScopedSaver(AsyncPostgresSaver(connection, serde=serde), owner)
    finally:
        await connection.close()


@contextlib.asynccontextmanager
async def store(path):
    from langgraph.store.postgres.aio import AsyncPostgresStore
    from psycopg import AsyncConnection
    from psycopg.rows import dict_row
    uri, schema = _require(path)
    connection = await AsyncConnection.connect(uri, autocommit=True, prepare_threshold=0, row_factory=dict_row,
                                               options="-csearch_path=" + schema)
    try:
        yield AsyncPostgresStore(connection)
    finally:
        await connection.close()


def _stored_ids(connection, table, path, thread, entry=None):
    """Every stored id of `table` that is `thread` of the entry owning `path` (exact equality on the scoped id). A path
    above the thread leaves (the data root) names no entry: then every entry's rows of that thread id are returned."""
    from omega_bridge import saver_scope

    if entry is None and _leaf_hashes(path) is None:
        found = []
        for row in connection.execute(f"SELECT DISTINCT thread_id FROM {table}"):
            pair = saver_scope.split_scoped(row["thread_id"])
            if pair is not None and pair[1] == thread:
                found.append(row["thread_id"])
        return found
    stored = saver_scope.scoped_thread_id(entry_of(path, connection, entry), thread)
    return [row["thread_id"] for row in connection.execute(f"SELECT DISTINCT thread_id FROM {table} WHERE thread_id = %s", (stored,))]


def thread_checkpoint_rows(path, thread, entry=None):
    with _raw_sync_conn(path) as connection:
        if not _present(connection, "checkpoints"):
            return []
        ids = _stored_ids(connection, "checkpoints", path, thread, entry)
        return [dict(row) for row in connection.execute(
            "SELECT checkpoint_ns, checkpoint_id, parent_checkpoint_id, metadata FROM checkpoints "
            "WHERE thread_id = ANY(%s) ORDER BY checkpoint_ns, checkpoint_id", (ids,))]


def thread_write_rows(path, thread, checkpoint_id=None, entry=None):
    with _raw_sync_conn(path) as connection:
        if not _present(connection, "checkpoint_writes"):
            return []
        ids = _stored_ids(connection, "checkpoint_writes", path, thread, entry)
        query = ("SELECT checkpoint_ns, checkpoint_id, task_id, idx, channel, type FROM checkpoint_writes "
                 "WHERE thread_id = ANY(%s)")
        arguments = [ids]
        if checkpoint_id is not None:
            query += " AND checkpoint_id = %s"
            arguments.append(checkpoint_id)
        return [dict(row) for row in connection.execute(query + " ORDER BY checkpoint_ns, checkpoint_id, task_id, idx",
                                                        arguments)]
