"""Owned SQLite TTL correctness for the pinned SDK; no background sweeper."""
from omega_bridge._orjson_compat import ensure_orjson
ensure_orjson()
import asyncio
import sqlite3

from langgraph.store.sqlite.aio import AsyncSqliteStore

# 100 years of 365 days: refreshed expiries stay far inside SQLite's year-9999 range.
MAX_TTL_MINUTES = 52_560_000


def validate_store_ttl(store):
    if not isinstance(store, dict) or set(store) != {"ttl"}:
        raise ValueError("Unsupported LangGraph store settings")
    ttl = store["ttl"]
    if not isinstance(ttl, dict) or set(ttl) - {"default_ttl", "refresh_on_read"}:
        raise ValueError("Unsupported LangGraph TTL settings")
    minutes = ttl.get("default_ttl")
    # Range comparison rejects NaN/inf and huge JSON ints without float conversion.
    if "default_ttl" in ttl and (type(minutes) not in (int, float)
                                or not 0 < minutes <= MAX_TTL_MINUTES):
        raise ValueError(f"default_ttl must be positive minutes, at most {MAX_TTL_MINUTES}")
    if "refresh_on_read" in ttl and type(ttl["refresh_on_read"]) is not bool:
        raise ValueError("refresh_on_read must be boolean")
    return dict(ttl)


# Fixed SQLite time-values are dates, times or numbers, never words. Do not feed
# clock-relative words ('now', 'subsec', etc.) to a date function in an index.
_EXPIRY = ("CASE WHEN CAST(expires_at AS TEXT) NOT GLOB '[a-zA-Z]*' "
           "THEN julianday(expires_at) END")
_LIVE = f"(expires_at IS NULL OR {_EXPIRY} > julianday('now'))"
_SOURCE = f"FROM (SELECT * FROM store WHERE {_LIVE})"
# A refresh that cannot compute a date keeps the finite expiry; NULL would mean immortal.
_REFRESH = ("UPDATE store SET expires_at = COALESCE(strftime('%Y-%m-%d %H:%M:%f', 'now', "
            "'+' || ttl_minutes || ' minutes'), expires_at) WHERE prefix = ? AND key = ? "
            "AND ttl_minutes IS NOT NULL AND " + _LIVE)
# One ordered range for all fixed date formats; invalid/relative values index as NULL.
_SWEEP_INDEX = f"CREATE INDEX IF NOT EXISTS idx_store_expires_fixed_julianday ON store ({_EXPIRY})"
_SWEEP = ("DELETE FROM store WHERE rowid IN (SELECT rowid FROM store "
          f"WHERE {_EXPIRY} <= julianday(?) ORDER BY {_EXPIRY} LIMIT 1000)")


# How often a set-up is tried while another connection sets up the same file, and the pause between two tries.
SETUP_TRIES, _SETUP_PAUSE_SECONDS = 40, 0.05


def _another_was_ahead(error):
    """Whether a step of the SDK's set-up failed because another connection has just done it."""
    return ((isinstance(error, sqlite3.IntegrityError) and "_migrations.v" in str(error))
            or (isinstance(error, sqlite3.OperationalError) and str(error).startswith("duplicate column name")))


class TTLStore(AsyncSqliteStore):
    async def setup(self):
        # Runs that start together open one new file, each with a connection of its own. The SDK does a step and then notes it, not in one
        # transaction, so another connection can be ahead between the two. The next try goes on from the step that is noted by then.
        for tried in range(1, SETUP_TRIES + 1):
            try:
                await super().setup()
                break
            except sqlite3.Error as error:
                if tried == SETUP_TRIES or not _another_was_ahead(error):
                    raise
                await asyncio.sleep(_SETUP_PAUSE_SECONDS)
        async with self.lock:
            await self.conn.execute(_SWEEP_INDEX)
            # Retire the bridge's unguarded index if this database has already used it.
            await self.conn.execute("DROP INDEX IF EXISTS idx_store_expires_julianday")

    # Filter before refresh, DISTINCT and pagination, not after reading a page.
    def _get_batch_GET_ops_queries(self, get_ops):
        queries = []
        for idx, op in get_ops:
            query = super()._get_batch_GET_ops_queries([(idx, op._replace(refresh_ttl=False))])[0]
            queries.append(query._replace(query=query.query + " AND " + _LIVE))
            if op.refresh_ttl:
                queries.append(query._replace(query=_REFRESH, kind="refresh"))
        return queries

    def _prepare_batch_PUT_queries(self, put_ops):
        # Every put path (aput, put, abatch) builds here; deletes carry value None.
        for _, op in put_ops:
            if op.value is not None and op.ttl is not None and not op.ttl <= MAX_TTL_MINUTES:
                raise ValueError(f"ttl must be at most {MAX_TTL_MINUTES} minutes")
        return super()._prepare_batch_PUT_queries(put_ops)

    def _prepare_batch_search_queries(self, search_ops):
        queries, embeddings = super()._prepare_batch_search_queries(search_ops)
        return [(sql.replace("FROM store", _SOURCE), params, False)
                for sql, params, _ in queries], embeddings

    async def _batch_search_ops(self, search_ops, results, cur):
        await super()._batch_search_ops(search_ops, results, cur)
        for idx, op in search_ops:
            if op.refresh_ttl:
                for item in results[idx]:
                    await cur.execute(_REFRESH, (".".join(item.namespace), item.key))

    def _get_batch_list_namespaces_queries(self, list_ops):
        return [(sql.replace("FROM store", _SOURCE), params)
                for sql, params in super()._get_batch_list_namespaces_queries(list_ops)]

    async def sweep_expired(self, *, cutoff="now"):
        # Bounded deletion per execution, oldest first; unswept rows stay invisible to reads.
        async with self.lock:
            async with self.conn.execute(_SWEEP, (cutoff,)):
                pass
