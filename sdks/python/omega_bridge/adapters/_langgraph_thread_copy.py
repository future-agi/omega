"""Synchronous, caller-reserved native SQLite copy on a trusted private filesystem."""
import contextlib
from contextlib import closing
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import stat
import tempfile

# checkpoint-sqlite 3.1.3 setup (aio.py and the sync saver create the same two tables), as written by
# langgraph-checkpoint 4.3.1 and 4.3.2: full schema, including task_path and both PKs.
_SCHEMA = (
    """CREATE TABLE checkpoints (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        type TEXT,
        checkpoint BLOB,
        metadata BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
    )""",
    """CREATE TABLE writes (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        task_path TEXT NOT NULL DEFAULT '',
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        type TEXT,
        value BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
    )""",
)
_DATABASE = "checkpoints.sqlite3"


def _require(condition):
    if not condition:
        raise ValueError("Unsupported or unsafe native thread copy")


def _directory(value):
    path = Path(value)
    _require(path.is_absolute() and path.resolve(strict=True) == path)
    info = path.lstat()
    _require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return path


def _schema(sql):
    return "".join(sql.lower().split()).replace("ifnotexists", "")


def saver_schema_matches():
    """True when the installed saver creates exactly the tables, columns and keys of _SCHEMA.

    A saver release that changes its layout turns native copy and replay OFF instead of copying a
    layout this module has not seen. Answers once per process; the probe uses an in-memory database.
    """
    global _MATCHES
    from omega_bridge import persistence

    if persistence.active_target() is not None:
        return _pg_saver_schema_matches(persistence.active_target(), persistence.active_deployment())
    if _MATCHES is None:
        try:
            from langgraph.checkpoint.sqlite import SqliteSaver

            with closing(sqlite3.connect(":memory:")) as connection:
                SqliteSaver(connection).setup()
                actual = {_schema(sql) for (sql,) in connection.execute(
                    "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")}
            _MATCHES = actual == {_schema(sql) for sql in _SCHEMA}
        except Exception:
            _MATCHES = False
    return _MATCHES


def forget_saver_schema():
    global _MATCHES, _PG_MATCHES
    _MATCHES = _PG_MATCHES = None


_MATCHES = None


MARKER, REPLAY_MARKER, EDIT_MARKER = "static-interrupt.json", "replay-interrupt.json", "state-edit.json"
EDIT_INTENT_MARKER = "state-edit-intent.json"


class _SqliteProbe:
    """The marker-vs-latest-checkpoint reads against the staged SQLite copy (the original queries)."""

    def __init__(self, connection, thread_id):
        self.connection, self.thread_id = connection, thread_id

    def latest(self):
        return self.connection.execute(
            "SELECT checkpoint_id FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' "
            "ORDER BY checkpoint_id DESC LIMIT 1", (self.thread_id,)).fetchone()

    def latest_row(self):
        row = self.connection.execute(
            "SELECT checkpoint_id, parent_checkpoint_id, metadata FROM checkpoints "
            "WHERE thread_id = ? AND checkpoint_ns = '' ORDER BY checkpoint_id DESC LIMIT 1",
            (self.thread_id,)).fetchone()
        return None if row is None else (row[0], row[1], json.loads(row[2]))

    def has(self, checkpoint_id):
        return self.connection.execute(
            "SELECT 1 FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' AND checkpoint_id = ?",
            (self.thread_id, checkpoint_id)).fetchone() is not None


class _PostgresProbe:
    """The same reads against the deployment schema's checkpoints table, by thread (inside the copy transaction)."""

    def __init__(self, connection, thread_id):
        self.connection, self.thread_id = connection, thread_id

    def latest(self):
        row = self.connection.execute(
            "SELECT checkpoint_id FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' "
            'ORDER BY checkpoint_id COLLATE "C" DESC LIMIT 1', (self.thread_id,)).fetchone()
        return None if row is None else (row["checkpoint_id"],)

    def latest_row(self):
        row = self.connection.execute(
            "SELECT checkpoint_id, parent_checkpoint_id, metadata FROM checkpoints "
            "WHERE thread_id = %s AND checkpoint_ns = '' "
            'ORDER BY checkpoint_id COLLATE "C" DESC LIMIT 1', (self.thread_id,)).fetchone()
        if row is None:
            return None
        metadata = row["metadata"]
        return row["checkpoint_id"], row["parent_checkpoint_id"], metadata if isinstance(metadata, dict) else {}

    def has(self, checkpoint_id):
        return self.connection.execute(
            "SELECT 1 FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' AND checkpoint_id = %s",
            (self.thread_id, checkpoint_id)).fetchone() is not None


def _refuse_fork(code):
    from omega_bridge.registry import ThreadForkRefused

    raise ThreadForkRefused(code)


def _fork_checks(incoming, checkpoint_id, head, has_root, has_subgraph):
    """The fork's refusals, in order, before anything is written: unknown or non-root checkpoint, subgraph rows, markers below head.

    Only the code is raised: nothing about the checkpoint or the thread is carried."""
    if not has_root:
        _refuse_fork("checkpoint_not_found")
    if has_subgraph:
        _refuse_fork("thread_fork_subgraph_unsupported")
    if checkpoint_id != head and any((incoming / name).exists() for name in (MARKER, REPLAY_MARKER, EDIT_MARKER, EDIT_INTENT_MARKER)):
        _refuse_fork("thread_fork_markers_unsupported")


def _ancestry(parents, checkpoint_id):
    """The chosen root checkpoint and the checkpoints it descends from by parent_checkpoint_id, never by time."""
    kept, at = [], checkpoint_id
    while at is not None and at in parents and at not in kept:
        kept.append(at)
        at = parents[at]
    return kept


def _read_markers(incoming, source_id, target_id, probe):
    """Validate each staged marker against the source's latest checkpoint and rebind it to the target thread."""
    pause = None
    if (incoming / MARKER).exists():
        _require((incoming / MARKER).stat().st_size <= 65536)
        pause = json.loads((incoming / MARKER).read_text())
        # [thread, root checkpoint, pause] and, since the marker names its leaf, [namespace, checkpoint id].
        _require(isinstance(pause, list) and len(pause) in (3, 4)
                 and (len(pause) == 3 or isinstance(pause[3], list) and len(pause[3]) == 2
                      and isinstance(pause[3][0], str) and isinstance(pause[3][1], str) and bool(pause[3][1]))
                 and pause[0] == source_id and isinstance(pause[1], str)
                 and isinstance(pause[2], dict) and set(pause[2]) == {"breakpoint", "node"}
                 and pause[2]["breakpoint"] in ("before", "after")
                 and isinstance(pause[2]["node"], str) and bool(pause[2]["node"]))
        latest = probe.latest()
        _require(latest == (pause[1],))
        pause[0] = target_id
    replay = None
    if (incoming / REPLAY_MARKER).exists():
        _require((incoming / REPLAY_MARKER).stat().st_size <= 65536)
        replay = json.loads((incoming / REPLAY_MARKER).read_text())
        _require(isinstance(replay, list) and len(replay) == 3 and replay[0] == source_id
                 and all(isinstance(value, str) and value for value in replay[1:]))
        latest = probe.latest()
        _require(latest == (replay[2],))
        _require(probe.has(replay[1]))
        replay[0] = target_id
    edit = None
    if (incoming / EDIT_MARKER).exists():
        _require((incoming / EDIT_MARKER).stat().st_size <= 65536)
        edit = json.loads((incoming / EDIT_MARKER).read_text())
        # A no-op continuation at END keeps the SDK update head, so its
        # consumed tombstone must be rebound just like a pending edit.
        _require(isinstance(edit, list) and len(edit) in (2, 3) and edit[0] == source_id
                 and isinstance(edit[1], str) and bool(edit[1])
                 and (len(edit) == 2 or edit[2] == "consumed"))
        latest = probe.latest()
        _require(latest == (edit[1],))
        edit[0] = target_id
    edit_intent = None
    if (incoming / EDIT_INTENT_MARKER).exists():
        _require((incoming / EDIT_INTENT_MARKER).stat().st_size <= 65536)
        edit_intent = json.loads((incoming / EDIT_INTENT_MARKER).read_text())
        _require(isinstance(edit_intent, list) and len(edit_intent) == 3
                 and edit_intent[0] == source_id
                 and (edit_intent[1] is None or isinstance(edit_intent[1], str) and edit_intent[1])
                 and isinstance(edit_intent[2], str) and re.fullmatch(r"[0-9a-f]{32}", edit_intent[2]))
        latest = probe.latest_row()
        _require(latest is not None and latest[0] != edit_intent[1] and latest[1] == edit_intent[1])
        _require(latest[2].get("source") == "update")
        if edit_intent[1] is not None:
            _require(probe.has(edit_intent[1]))
        edit_intent[0] = target_id
    return pause, replay, edit, edit_intent


# langgraph-checkpoint-postgres 3.x AsyncPostgresSaver/PostgresSaver tables (the three the copy moves).
_PG_COLUMNS = {
    "checkpoints": ("thread_id", "checkpoint_ns", "checkpoint_id", "parent_checkpoint_id", "type", "checkpoint", "metadata"),
    "checkpoint_blobs": ("thread_id", "checkpoint_ns", "channel", "version", "type", "blob"),
    "checkpoint_writes": ("thread_id", "checkpoint_ns", "checkpoint_id", "task_id", "idx", "channel", "type", "blob",
                          "task_path"),
}
_PG_LAYOUT = {
    "checkpoints": {"thread_id": ("text", "NO"), "checkpoint_ns": ("text", "NO"), "checkpoint_id": ("text", "NO"),
                    "parent_checkpoint_id": ("text", "YES"), "type": ("text", "YES"), "checkpoint": ("jsonb", "NO"),
                    "metadata": ("jsonb", "NO")},
    "checkpoint_blobs": {"thread_id": ("text", "NO"), "checkpoint_ns": ("text", "NO"), "channel": ("text", "NO"),
                         "version": ("text", "NO"), "type": ("text", "NO"), "blob": ("bytea", "YES")},
    "checkpoint_writes": {"thread_id": ("text", "NO"), "checkpoint_ns": ("text", "NO"), "checkpoint_id": ("text", "NO"),
                          "task_id": ("text", "NO"), "idx": ("integer", "NO"), "channel": ("text", "NO"),
                          "type": ("text", "YES"), "blob": ("bytea", "NO"), "task_path": ("text", "NO")},
}
_PG_KEYS = {
    "checkpoints": ("thread_id", "checkpoint_ns", "checkpoint_id"),
    "checkpoint_blobs": ("thread_id", "checkpoint_ns", "channel", "version"),
    "checkpoint_writes": ("thread_id", "checkpoint_ns", "checkpoint_id", "task_id", "idx"),
}


def _pg_layout_matches(connection):
    """True when the connection's schema holds exactly the three tables, columns and primary keys of _PG_LAYOUT."""
    tables = {row["table_name"] for row in connection.execute(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() "
        "AND table_name = ANY(%s)", (list(_PG_LAYOUT),)).fetchall()}
    if tables != set(_PG_LAYOUT):
        return False
    for table, expected in _PG_LAYOUT.items():
        actual = {row["column_name"]: (row["data_type"], row["is_nullable"]) for row in connection.execute(
            "SELECT column_name, data_type, is_nullable FROM information_schema.columns "
            "WHERE table_schema = current_schema() AND table_name = %s", (table,)).fetchall()}
        if actual != expected:
            return False
        key = tuple(row["column_name"] for row in connection.execute(
            "SELECT k.column_name FROM information_schema.table_constraints c "
            "JOIN information_schema.key_column_usage k ON k.constraint_name = c.constraint_name "
            "AND k.constraint_schema = c.constraint_schema AND k.table_name = c.table_name "
            "WHERE c.table_schema = current_schema() AND c.table_name = %s AND c.constraint_type = 'PRIMARY KEY' "
            "ORDER BY k.ordinal_position", (table,)).fetchall())
        if key != _PG_KEYS[table]:
            return False
    return True


def _pg_saver_schema_matches(target, deployment):
    """Probe the installed Postgres saver's layout in the deployment's own schema (its own idempotent setup)."""
    global _PG_MATCHES
    if _PG_MATCHES is None:
        try:
            from langgraph.checkpoint.postgres import PostgresSaver
            from omega_bridge import persistence

            connection = persistence.connect_sync(target, deployment, create=True, autocommit=True)
            try:
                PostgresSaver(connection).setup()  # its migrations need autocommit
                _PG_MATCHES = _pg_layout_matches(connection)
            finally:
                connection.close()
        except Exception:
            return False  # an unreachable database is not cached as a layout answer
    return _PG_MATCHES


_PG_MATCHES = None


def _pg_stage(*, connection, source_id, target_id, validate_pause, incoming, entry_id, checkpoint_id=None):
    """Copy the source thread's rows to the target thread inside the connection's open transaction.

    The rows are this ENTRY's (entry-scoped ids, exact equality): a sibling entry's rows of the same thread id are never
    read or written. Markers keep the original ids. Nothing is committed here: the caller commits after publication or
    rolls back on any refusal.
    """
    from omega_bridge import saver_scope

    _require(isinstance(entry_id, str) and entry_id)
    _require(_pg_layout_matches(connection))
    stored_source, stored_target = (saver_scope.scoped_thread_id(entry_id, value) for value in (source_id, target_id))
    probe = _PostgresProbe(connection, stored_source)
    _require(connection.execute(
        "SELECT 1 FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' LIMIT 1", (stored_source,)).fetchone() is not None)
    for table in _PG_COLUMNS:  # the target must be a fresh thread: never merge into or replace existing rows
        _require(connection.execute(f"SELECT 1 FROM {table} WHERE thread_id = %s LIMIT 1", (stored_target,)).fetchone() is None)
    if checkpoint_id is not None:
        head = probe.latest()
        _fork_checks(incoming, checkpoint_id, None if head is None else head[0], probe.has(checkpoint_id),
                     any(connection.execute(f"SELECT 1 FROM {table} WHERE thread_id = %s AND checkpoint_ns <> '' LIMIT 1",
                                            (stored_source,)).fetchone() is not None for table in ("checkpoints", "checkpoint_writes")))
    for table, columns in _PG_COLUMNS.items():
        others = ", ".join(column for column in columns if column != "thread_id")
        if checkpoint_id is None:
            connection.execute(f"INSERT INTO {table} (thread_id, {others}) SELECT %s, {others} FROM {table} WHERE thread_id = %s",
                               (stored_target, stored_source))
        elif table == "checkpoint_blobs":
            # Blobs are keyed by channel version, not checkpoint: a fork copies only the (namespace, channel, version) triples that the
            # channel_versions of a KEPT checkpoint (already inserted for the target above) name, so dropped later states leave no values.
            blob_columns = ", ".join("b." + column for column in columns if column != "thread_id")
            connection.execute(
                f"INSERT INTO {table} (thread_id, {others}) SELECT %s, {blob_columns} FROM checkpoint_blobs b WHERE b.thread_id = %s "
                "AND EXISTS (SELECT 1 FROM checkpoints c, jsonb_each_text(c.checkpoint -> 'channel_versions') AS v(channel, version) "
                "WHERE c.thread_id = %s AND c.checkpoint_ns = b.checkpoint_ns AND v.channel = b.channel AND v.version = b.version)",
                (stored_target, stored_source, stored_target))
        else:
            # The chosen root checkpoint and its parent_checkpoint_id ancestry, in this same transaction; writes of kept checkpoints only.
            connection.execute(
                "WITH RECURSIVE chain(checkpoint_id, parent_checkpoint_id) AS ("
                "SELECT checkpoint_id, parent_checkpoint_id FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = '' AND checkpoint_id = %s "
                "UNION SELECT c.checkpoint_id, c.parent_checkpoint_id FROM checkpoints c JOIN chain ON c.thread_id = %s "
                "AND c.checkpoint_ns = '' AND c.checkpoint_id = chain.parent_checkpoint_id) "
                f"INSERT INTO {table} (thread_id, {others}) SELECT %s, {others} FROM {table} WHERE thread_id = %s "
                "AND checkpoint_ns = '' AND checkpoint_id IN (SELECT checkpoint_id FROM chain)",
                (stored_source, checkpoint_id, stored_source, stored_target, stored_source))
    if validate_pause is not None:
        validate_pause(connection, stored_target if checkpoint_id is not None else None)
    return _read_markers(incoming, source_id, target_id, probe)


def copy_thread(*, source_thread_id, target_thread_id, source_data_dir, target_data_dir, validate_pause=None, entry_id=None,
                checkpoint_id=None):
    """Copy a thread; with checkpoint_id, fork: the target holds that root checkpoint and its ancestry (and their writes) only."""
    _require(checkpoint_id is None or isinstance(checkpoint_id, str) and 0 < len(checkpoint_id) <= 200 and checkpoint_id.isprintable())
    _require(all(isinstance(value, str) and value.strip() and value.isprintable()
                 for value in (source_thread_id, target_thread_id)))
    _require(source_thread_id != target_thread_id)
    source, target = _directory(source_data_dir), _directory(target_data_dir)
    _require(source != target and not any(target.iterdir()))
    from omega_bridge import persistence

    pg = persistence.active_target()  # None: the SQLite files below are the database
    source_files = tuple(source.iterdir())
    marker, replay_marker, edit_marker, edit_intent_marker = MARKER, REPLAY_MARKER, EDIT_MARKER, EDIT_INTENT_MARKER
    store_files = {"store.sqlite3" + suffix for suffix in ("", "-wal", "-shm", "-journal")}
    allowed = ({_DATABASE + suffix for suffix in ("", "-wal", "-shm", "-journal")}
               | {marker, replay_marker, edit_marker, edit_intent_marker} | store_files)
    _require(pg is not None or _DATABASE in {path.name for path in source_files})
    for path in source_files:
        info = path.lstat()
        _require(path.name in allowed and stat.S_ISREG(info.st_mode)
                 and info.st_uid == os.getuid() and info.st_nlink == 1)
    with (tempfile.TemporaryDirectory(prefix=".native-copy-", dir=target) as temporary,
          contextlib.ExitStack() as transaction):
        staging = Path(temporary)
        incoming = staging / "incoming"
        incoming.mkdir(mode=0o700)
        # Caller-held idle reservations make this file set stable. SQLite only
        # opens these copies: WAL/hot-journal recovery must not touch the source.
        for path in source_files:
            # Long-term store data is not per-thread state: validate its files
            # above, but never stage or clone the database or its companions.
            # Under Postgres the rows are the database; a stray SQLite file is never staged.
            if path.name not in store_files and (pg is None or not path.name.startswith(_DATABASE)):
                shutil.copyfile(path, incoming / path.name)
        if pg is None:
            output = staging / _DATABASE
            descriptor = os.open(output, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
            try:
                os.fchmod(descriptor, 0o600)
            finally:
                os.close(descriptor)
            with (closing(sqlite3.connect(incoming / _DATABASE, timeout=0)) as original,
                  closing(sqlite3.connect(output, timeout=0)) as cloned):
                actual = {_schema(sql) for (sql,) in original.execute(
                    "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL")}
                _require(actual == {_schema(sql) for sql in _SCHEMA})
                _require(original.execute(
                    "SELECT 1 FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = '' LIMIT 1",
                    (source_thread_id,)).fetchone() is not None)
                for table in ("checkpoints", "writes"):
                    _require(original.execute(
                        f"SELECT 1 FROM {table} WHERE thread_id != ? LIMIT 1",
                        (source_thread_id,)).fetchone() is None)
                probe = _SqliteProbe(original, source_thread_id)
                keep = None
                if checkpoint_id is not None:
                    # Refusals first, on the staged bytes: nothing is written for the target.
                    head = probe.latest()
                    _fork_checks(incoming, checkpoint_id, None if head is None else head[0], probe.has(checkpoint_id),
                                 any(original.execute(f"SELECT 1 FROM {table} WHERE thread_id = ? AND checkpoint_ns != '' LIMIT 1",
                                                      (source_thread_id,)).fetchone() is not None for table in ("checkpoints", "writes")))
                    keep = set(_ancestry(dict(original.execute(
                        "SELECT checkpoint_id, parent_checkpoint_id FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ''",
                        (source_thread_id,))), checkpoint_id))
                else:
                    if validate_pause is not None:
                        # Even a read-only WAL connection can create source companions.
                        # Admission therefore reads only these validated, staged bytes.
                        validate_pause(original)
                if checkpoint_id is None or checkpoint_id == head[0]:
                    pause, replay, edit, edit_intent = _read_markers(incoming, source_thread_id, target_thread_id, probe)
                else:
                    pause = replay = edit = edit_intent = None  # none exist below the head (refused above)
                original.backup(cloned)
                # Force all backed-up WAL pages into the main file before publishing.
                _require(cloned.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",))
                if keep is not None:
                    with cloned:
                        for table in ("checkpoints", "writes"):
                            for (kept_id,) in cloned.execute(f"SELECT DISTINCT checkpoint_id FROM {table}").fetchall():
                                if kept_id not in keep:
                                    cloned.execute(f"DELETE FROM {table} WHERE checkpoint_id = ?", (kept_id,))
                    if validate_pause is not None:
                        validate_pause(cloned)  # the pause proof reads the forked thread's own bytes, before the retag
                with cloned:
                    for table in ("checkpoints", "writes"):
                        cloned.execute(f"UPDATE {table} SET thread_id = ? WHERE thread_id = ?",
                                       (target_thread_id, source_thread_id))
        else:
            from omega_bridge import persistence

            # ONE transaction in the deployment's own schema, held open through publication; closing it
            # without the commit below (any refusal or failure) rolls everything back.
            connection = transaction.enter_context(closing(
                persistence.connect_sync(pg, persistence.active_deployment())))
            pause, replay, edit, edit_intent = _pg_stage(
                connection=connection, source_id=source_thread_id, target_id=target_thread_id,
                validate_pause=validate_pause, incoming=incoming, entry_id=entry_id, checkpoint_id=checkpoint_id)
        # Both SQLite handles and the transaction are closed before publication (Postgres: still open).
        markers = {name: value for name, value in ((marker, pause), (replay_marker, replay),
                                                   (edit_marker, edit), (edit_intent_marker, edit_intent))
                   if value is not None}
        for name, value in markers.items():
            with os.fdopen(os.open(staging / name, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as handle:
                os.fchmod(handle.fileno(), 0o600)
                json.dump(value, handle)
        _require(set(target.iterdir()) == {staging})
        published = []
        try:
            # Publish the database last; callers reserve both leaves until return.
            for name in [*markers, *(() if pg is not None else (_DATABASE,))]:
                os.link(staging / name, target / name)  # Atomic no-clobber, never replace.
                published.append(name)
            if pg is not None:
                connection.commit()  # Postgres: the database step is last, so a failed link leaves no rows.
        except BaseException:
            for name in published:
                if (not (target / name).is_symlink() and (target / name).exists()
                        and os.path.samefile(staging / name, target / name)):
                    (target / name).unlink()  # Roll back only links owned by this copy.
            raise
