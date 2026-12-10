"""Entry scoping for Postgres thread checkpoints (one schema per deployment, many entries, rows keyed by thread_id).

SQLite keeps each entry's checkpoints in its own per-entry, per-thread file. Under Postgres every entry of a deployment
shares the deployment's three saver tables, so the thread id the database stores carries the entry:

    omega-entry-v1:<N>:<entry id>:<thread id>        N = the entry id's length in characters, in decimal

The prefix is LENGTH-PREFIXED, not a delimiter join, so the pair is recoverable and injective: entry `a:b` + thread `c`
is `omega-entry-v1:3:a:b:c` and entry `a` + thread `b:c` is `omega-entry-v1:1:a:b:c`. Nothing here selects rows by prefix,
LIKE or range: every query is an exact equality on the full encoded id (`scoped_thread_id`). The project's graph code and
the HTTP routes only ever see the ORIGINAL thread id; `EntryScopedSaver` maps it in and back out of every saver call, and
REFUSES (`ScopeRefused`, one fixed message) any row the database returns whose stored id is not the caller's own.

A row written before this scoping carries the bare thread id. It cannot be attributed to an entry (that was the leak), so
it is never served: `refuse_legacy_rows` makes the first access to such a thread fail with the same fixed refusal.
"""
from __future__ import annotations

TAG = "omega-entry-v1"
REFUSAL = "Thread storage is not scoped to this entry"
LEGACY_REFUSAL = "Thread storage holds unscoped rows from before entry scoping; erase the deployment's data to continue"


class ScopeRefused(ValueError):
    """A stored thread id is outside the caller's scope (or an unscoped legacy row): fixed text, nothing echoed."""

    def __init__(self, message=REFUSAL):
        super().__init__(message)


def scope_prefix(entry_id):
    entry = str(entry_id)
    return f"{TAG}:{len(entry)}:{entry}:"


def scoped_thread_id(entry_id, thread_id):
    """The one id the database stores for (entry, thread): length-prefixed entry, then the thread id verbatim."""
    return scope_prefix(entry_id) + str(thread_id)


def unscoped_thread_id(entry_id, stored):
    """The original thread id of a stored id, or ScopeRefused when `stored` is not exactly this entry's own."""
    prefix = scope_prefix(entry_id)
    if not isinstance(stored, str) or not stored.startswith(prefix) or len(stored) == len(prefix):
        raise ScopeRefused()
    return stored[len(prefix):]


def split_scoped(stored):
    """(entry id, thread id) of a stored id in the scoped form, else None (a bare legacy id). For operators and tests."""
    head = TAG + ":"
    if not isinstance(stored, str) or not stored.startswith(head):
        return None
    digits, _, rest = stored[len(head):].partition(":")
    if not digits.isascii() or not digits.isdecimal():
        return None
    size = int(digits)
    if len(rest) < size + 1 or rest[size] != ":":
        return None
    return rest[:size], rest[size + 1:]


def _thread_of(config):
    configurable = (config or {}).get("configurable")
    if not isinstance(configurable, dict) or not isinstance(configurable.get("thread_id"), str):
        raise ScopeRefused()
    return configurable["thread_id"]


def _swap(config, thread):
    """A copy of `config` naming `thread` (everything else untouched)."""
    return {**config, "configurable": {**config["configurable"], "thread_id": thread}}


def _tuple_out(entry_id, expected, item):
    """The saver's tuple with its (and its parent's) stored thread id replaced by the original; foreign ids refused."""
    if item is None:
        return None
    if unscoped_thread_id(entry_id, _thread_of(item.config)) != expected:
        raise ScopeRefused()
    parent = item.parent_config
    if parent is not None and unscoped_thread_id(entry_id, _thread_of(parent)) != expected:
        raise ScopeRefused()
    return item._replace(config=_swap(item.config, expected), parent_config=None if parent is None else _swap(parent, expected))


_CLASSES = {}


def _scoped_class(base):
    """A subclass of the saver's own class with the SAME name (project code that inspects the type still sees the native
    backend); only the thread-keyed entry points differ. Anything thread-keyed that is not mapped is refused."""
    scoped = _CLASSES.get(base)
    if scoped is not None:
        return scoped

    def own(self, config):
        if (config or {}).get("configurable", {}).get("thread_id") is None:
            raise ScopeRefused()
        return _thread_of(config)

    async def aget_tuple(self, config):
        thread = own(self, config)
        await self._scope_check(thread)
        return _tuple_out(self.scope_entry, thread, await base.aget_tuple(self, _swap(config, scoped_thread_id(self.scope_entry, thread))))

    async def alist(self, config, *, filter=None, before=None, limit=None):
        # `None` means "every thread" natively; here it means the one thread this saver is bound to (SQLite parity: its
        # file holds one entry's one thread). No bound thread, no list: never a scan of the deployment's table.
        thread = self.scope_thread if config is None else own(self, config)
        if thread is None:
            raise ScopeRefused()
        await self._scope_check(thread)
        encoded = scoped_thread_id(self.scope_entry, thread)
        base_config = {"configurable": {"thread_id": encoded}} if config is None else _swap(config, encoded)
        if before is not None:
            # `before` selects by checkpoint id inside the listed thread; a thread it names must be this one.
            named = (before.get("configurable") or {}).get("thread_id")
            if named is not None:
                if named != thread:
                    raise ScopeRefused()
                before = _swap(before, encoded)
        async for item in base.alist(self, base_config, filter=filter, before=before, limit=limit):
            yield _tuple_out(self.scope_entry, thread, item)

    async def aput(self, config, checkpoint, metadata, new_versions):
        thread = own(self, config)
        await self._scope_check(thread)
        result = await base.aput(self, _swap(config, scoped_thread_id(self.scope_entry, thread)), checkpoint, metadata, new_versions)
        if unscoped_thread_id(self.scope_entry, _thread_of(result)) != thread:
            raise ScopeRefused()
        return _swap(result, thread)

    async def aput_writes(self, config, writes, task_id, task_path=""):
        thread = own(self, config)
        await self._scope_check(thread)
        return await base.aput_writes(self, _swap(config, scoped_thread_id(self.scope_entry, thread)), writes, task_id, task_path)

    async def adelete_thread(self, thread_id):
        # Only this entry's own rows: a legacy bare row is left alone (it is refused, not deleted for whoever asks).
        return await base.adelete_thread(self, scoped_thread_id(self.scope_entry, thread_id))

    async def acopy_thread(self, source_thread_id, target_thread_id):
        return await base.acopy_thread(self, scoped_thread_id(self.scope_entry, source_thread_id),
                                       scoped_thread_id(self.scope_entry, target_thread_id))

    async def aprune(self, thread_ids, *, strategy="keep_latest"):
        if isinstance(thread_ids, str):
            raise TypeError("thread_ids must be a sequence of thread IDs, not a str")
        return await base.aprune(self, [scoped_thread_id(self.scope_entry, thread) for thread in thread_ids], strategy=strategy)

    async def aget_delta_channel_history(self, *, config, channels):
        thread = own(self, config)
        await self._scope_check(thread)
        return await base.aget_delta_channel_history(
            self, config=_swap(config, scoped_thread_id(self.scope_entry, thread)), channels=channels)

    async def refused(self, *args, **kwargs):
        raise ScopeRefused()

    async def _scope_check(self, thread):
        if thread in self.scope_checked:
            return
        await refuse_legacy_rows(self, thread)
        self.scope_checked.add(thread)

    scoped = type(base.__name__, (base,), {
        "aget_tuple": aget_tuple, "alist": alist, "aput": aput, "aput_writes": aput_writes, "adelete_thread": adelete_thread,
        "_scope_check": _scope_check,
        # Thread-keyed entry points this wrapper does not map: refused, so none can reach another entry's rows by id.
        "acopy_thread": acopy_thread, "aprune": aprune, "aget_delta_channel_history": aget_delta_channel_history,
        "adelete_for_runs": refused,  # selects by run id across every thread of the table: not offered
        "__module__": base.__module__, "__qualname__": base.__qualname__})
    _CLASSES[base] = scoped
    return scoped


async def refuse_legacy_rows(saver, thread):
    """Refuse a thread whose bare (unscoped) id already has rows: they cannot be attributed to an entry."""
    if thread.startswith(TAG + ":"):
        return  # a bare id in the scoped form is indistinguishable from a scoped row: never treated as legacy
    cursor = await saver.conn.execute("SELECT 1 FROM checkpoints WHERE thread_id = %s LIMIT 1", (thread,))
    if await cursor.fetchone() is not None:
        raise ScopeRefused(LEGACY_REFUSAL)


def EntryScopedSaver(saver, entry_id, thread_id=None):
    """Restrict the opened `saver` (an instance this call owns) to one entry; returns the same object.

    `thread_id` binds `alist(None)` to that one thread. A saver without `conn` (a test double) skips the legacy probe."""
    saver.scope_entry, saver.scope_thread, saver.scope_checked = str(entry_id), thread_id, set()
    saver.__class__ = _scoped_class(type(saver))
    if not hasattr(saver, "conn"):
        saver.scope_checked = _AllChecked()
    return saver


class _AllChecked:
    def __contains__(self, item):
        return True

    def add(self, item):
        pass
