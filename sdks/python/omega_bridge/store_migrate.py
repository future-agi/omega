"""One-time, copy-only merge of the per-entry Store files into the project Store.

Older bridge children kept one store.sqlite3 per entry under adapters/<entry hash>/.
The project Store lives at <data root>/store/store.sqlite3 and is shared by every
graph entry, as an Agent Server deployment's store is. Legacy files are opened
read-only and are never modified or deleted. Standard library only: no SDK import.
"""
import os
from pathlib import Path
import sqlite3
import sys

STORE_DDL = (
    "CREATE TABLE IF NOT EXISTS store_migrations (v INTEGER PRIMARY KEY)",
    """CREATE TABLE IF NOT EXISTS store (
    prefix text NOT NULL, key text NOT NULL, value text NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (prefix, key))""",
    "CREATE INDEX IF NOT EXISTS store_prefix_idx ON store (prefix)",
    "ALTER TABLE store ADD COLUMN expires_at TIMESTAMP",
    "ALTER TABLE store ADD COLUMN ttl_minutes REAL",
    "CREATE INDEX IF NOT EXISTS idx_store_expires_at ON store (expires_at) WHERE expires_at IS NOT NULL",
)
VECTOR_DDL = (
    "CREATE TABLE IF NOT EXISTS vector_migrations (v INTEGER PRIMARY KEY)",
    """CREATE TABLE IF NOT EXISTS store_vectors (
    prefix text NOT NULL, key text NOT NULL, field_name text NOT NULL, embedding BLOB,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (prefix, key, field_name),
    FOREIGN KEY (prefix, key) REFERENCES store(prefix, key) ON DELETE CASCADE)""",
)
MARKER = ".legacy-migrated"
COLUMNS = ("value", "created_at", "updated_at", "expires_at", "ttl_minutes")


def project_store(data_root):
    """(directory, database) of the project Store, refusing a symlink or an escape from the data root."""
    root = Path(data_root).resolve()
    directory = root / "store"
    if directory.is_symlink() or not directory.resolve().is_relative_to(root):
        raise ValueError("Unsafe Store scope")
    database = directory / "store.sqlite3"
    if database.is_symlink():
        raise ValueError("Unsafe Store file")
    return directory, database


def _fsync(path, flags=os.O_RDONLY):
    descriptor = os.open(path, flags)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _legacy_files(root):
    adapters = root / "adapters"
    if adapters.is_symlink() or not adapters.is_dir():
        return []
    found = []
    for entry in sorted(adapters.iterdir()):
        database = entry / "store.sqlite3"
        if entry.is_dir() and not entry.is_symlink() and database.is_file() and not database.is_symlink():
            found.append(database)
    return found


def _rows(database, columns_wanted):
    connection = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True, timeout=0)
    try:
        tables = {name for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "store" not in tables:
            return [], {}, False
        present = {name for _, name, *_ in connection.execute("PRAGMA table_info(store)")}
        select = ", ".join(name if name in present else "NULL" for name in columns_wanted)
        rows = {(prefix, key): values for prefix, key, *values in
                connection.execute("SELECT prefix, key, " + select + " FROM store")}
        vectors = {}
        if "store_vectors" in tables:
            for prefix, key, field, blob, created, updated in connection.execute(
                    "SELECT prefix, key, field_name, embedding, created_at, updated_at FROM store_vectors"):
                vectors.setdefault((prefix, key), []).append((field, blob, created, updated))
        return rows, vectors, "store_vectors" in tables
    finally:
        connection.close()


def migrate(data_root, notice=None):
    """Merge legacy entry stores once. Idempotent across a crash at any point; returns the merged count or None."""
    notice = notice or (lambda text: print(text, file=sys.stderr, flush=True))
    root = Path(data_root).resolve()
    directory, target = project_store(root)
    marker = directory / MARKER
    legacy = _legacy_files(root)
    if marker.exists() or not legacy and not target.exists():
        return None
    if target.exists():
        # Crash between rename and marker: the store is already complete.
        marker.write_text("done\n")
        _fsync(marker)
        _fsync(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
        return None
    directory.mkdir(mode=0o700, exist_ok=True)
    os.chmod(directory, 0o700)
    for stale in directory.glob(".store-migrate-*"):
        stale.unlink()
    temporary = directory / (".store-migrate-" + os.urandom(8).hex() + ".sqlite3")
    winners, vectors_by_key, collisions, any_vectors = {}, {}, 0, False
    for database in legacy:
        rows, vectors, has_vectors = _rows(database, COLUMNS)
        any_vectors = any_vectors or has_vectors
        for key, values in rows.items():
            if key in winners:
                collisions += 1
                # Newest updated_at wins; a tie keeps the first file in sorted entry order.
                if str(values[2] or "") <= str(winners[key][2] or ""):
                    continue
            winners[key] = values
            vectors_by_key[key] = vectors.get(key, [])
    connection = sqlite3.connect(temporary)
    try:
        for statement in STORE_DDL:
            connection.execute(statement)
        connection.executemany("INSERT INTO store_migrations (v) VALUES (?)", [(v,) for v in range(5)])
        if any_vectors:
            for statement in VECTOR_DDL:
                connection.execute(statement)
            connection.execute("INSERT INTO vector_migrations (v) VALUES (0)")
        connection.executemany(
            "INSERT INTO store (prefix, key, value, created_at, updated_at, expires_at, ttl_minutes) VALUES (?,?,?,?,?,?,?)",
            [(prefix, key, *values) for (prefix, key), values in sorted(winners.items())])
        if any_vectors:
            connection.executemany(
                "INSERT INTO store_vectors (prefix, key, field_name, embedding, created_at, updated_at) VALUES (?,?,?,?,?,?)",
                [(prefix, key, *vector) for (prefix, key), vectors in sorted(vectors_by_key.items()) for vector in vectors])
        connection.commit()
    finally:
        connection.close()
    _fsync(temporary)
    if os.environ.get("LANGGRAPH_BRIDGE_TEST_STORE_MIGRATE_FAULT") == "before-rename":
        os._exit(97)
    os.chmod(temporary, 0o600)
    os.replace(temporary, target)
    _fsync(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    if os.environ.get("LANGGRAPH_BRIDGE_TEST_STORE_MIGRATE_FAULT") == "before-marker":
        os._exit(97)
    marker.write_text("done\n")
    _fsync(marker)
    _fsync(directory, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    notice("omega-bridge: merged %d legacy entry store file(s) into the project store (%d item(s), %d colliding key(s) "
           "kept newest; legacy files untouched)" % (len(legacy), len(winners), collisions))
    return len(winners)
