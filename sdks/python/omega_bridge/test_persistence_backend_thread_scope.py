"""Entry scoping of Postgres thread checkpoints.

Two entries of ONE deployment that use the same thread id must never share a checkpoint chain: under Postgres the
deployment's schema holds every entry's rows, so the thread id the saver stores carries the entry (SQLite keeps one file
per entry and thread). Fixture-class evidence: real LangGraph, a real Postgres (userspace pgserver), no model, no network.
Run: python test_persistence_backend_thread_scope.py   (PASS/FAIL lines, exit code 1 on any FAIL)
"""
from __future__ import annotations

import asyncio
import sys
import tempfile
from pathlib import Path

FAILED, SEEN = [], []


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name, flush=True)
    SEEN.append(name)
    if not condition:
        FAILED.append(name)


async def guarded(name, coroutine):
    """Run one named scenario; an exception is that scenario's FAIL (the suite goes on)."""
    try:
        await coroutine
    except Exception as error:  # noqa: BLE001 - a RED scenario fails by name, whatever the reason
        check(name + "-RAISED-" + type(error).__name__, False)


def body(entry, thread, run="r"):
    return {"runId": run, "entryId": entry, "threadId": thread, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True}


def raw_rows(uri, deployment, table="checkpoints"):
    """Every thread_id stored in one saver table of the deployment's schema (a raw probe, no scoping)."""
    import psycopg
    from omega_bridge import persistence

    with psycopg.connect(uri, autocommit=True, options="-csearch_path=" + persistence.schema_name(deployment)) as c:
        try:
            return sorted(row[0] for row in c.execute(f"SELECT thread_id FROM {table}").fetchall())
        except psycopg.errors.UndefinedTable:
            return []


async def chain(adapter, agent, root, entry, thread, limit=50):
    from omega_bridge import registry

    state = registry.thread_state(body(entry, thread, "h"), root)
    return await adapter.native_history(agent, state, limit=limit)


async def run(adapter, agent, root, entry, thread, mode, run_id):
    from omega_bridge import registry

    state = registry.thread_state(body(entry, thread, run_id), root)
    frames = []
    async for frame in adapter.run(agent, {"log": [], "mode": mode}, state):
        frames.append(frame)
    return frames


async def read_write_scenarios(uri, root, deployment, adapter, agent):
    # PG-THREAD-ENTRY-SCOPE-WRITE: B's run on A's thread id starts a fresh chain and never extends A's.
    await run(adapter, agent, root, "ea", "shared", "one", "a1")
    await run(adapter, agent, root, "ea", "shared", "two", "a2")
    a_before = await chain(adapter, agent, root, "ea", "shared")
    await run(adapter, agent, root, "eb", "shared", "one", "b1")
    b_chain = await chain(adapter, agent, root, "eb", "shared")
    a_after = await chain(adapter, agent, root, "ea", "shared")
    first_len = len(await chain(adapter, agent, root, "ea", "fresh-probe") or [])
    check("PG-THREAD-ENTRY-SCOPE-WRITE-A-CHAIN-UNCHANGED", len(a_before) >= 4 and a_after == a_before)
    check("PG-THREAD-ENTRY-SCOPE-WRITE-B-STARTS-FRESH", 0 < len(b_chain) < len(a_before) and first_len == 0)
    # PG-THREAD-ENTRY-SCOPE-READ: B never sees A's checkpoints, state or pending interrupts, and the reverse.
    check("PG-THREAD-ENTRY-SCOPE-READ-HISTORY",
          not ({c["checkpoint_id"] for c in a_after} & {c["checkpoint_id"] for c in b_chain})
          if a_after and b_chain and "checkpoint_id" in a_after[0] else a_after != b_chain)
    await run(adapter, agent, root, "ea", "only-a", "interrupt", "a3")
    from omega_bridge import registry

    b_view = registry.thread_state(body("eb", "only-a", "p"), root)
    pending_b = await adapter.native_pending_interrupts(agent, b_view)
    check("PG-THREAD-ENTRY-SCOPE-READ-PENDING-INTERRUPTS", pending_b["interrupts"] == [])
    check("PG-THREAD-ENTRY-SCOPE-READ-HAS-PENDING", await adapter._has_pending_interrupt(b_view) is False)
    check("PG-THREAD-ENTRY-SCOPE-READ-EMPTY-HISTORY", await chain(adapter, agent, root, "eb", "only-a") == [])
    a_view = registry.thread_state(body("ea", "only-a", "p"), root)
    check("PG-THREAD-ENTRY-SCOPE-READ-OWN-PENDING-STILL-VISIBLE",
          len((await adapter.native_pending_interrupts(agent, a_view))["interrupts"]) == 1)


async def forget_scenario(uri, root, deployment, adapter, agent):
    from omega_bridge import registry

    await run(adapter, agent, root, "ea", "doomed", "one", "fa")
    await run(adapter, agent, root, "eb", "doomed", "one", "fb")
    a_rows = len(await chain(adapter, agent, root, "ea", "doomed"))
    await registry.forget_thread({"id": "eb"}, adapter, agent, "doomed", root)
    check("PG-THREAD-ENTRY-SCOPE-FORGET-SIBLING-INTACT", len(await chain(adapter, agent, root, "ea", "doomed")) == a_rows > 0)
    check("PG-THREAD-ENTRY-SCOPE-FORGET-OWN-GONE", await chain(adapter, agent, root, "eb", "doomed") == [])


async def copy_scenario(uri, root, deployment, adapter, agent):
    from omega_bridge import registry

    await run(adapter, agent, root, "ea", "src", "one", "ca")
    await run(adapter, agent, root, "eb", "src", "one", "cb")
    await run(adapter, agent, root, "eb", "src", "two", "cb2")
    b_len = len(await chain(adapter, agent, root, "eb", "src"))
    a_len = len(await chain(adapter, agent, root, "ea", "src"))
    registry.copy_thread({"id": "ea"}, adapter, agent, "src", "dst", root)
    copied = await chain(adapter, agent, root, "ea", "dst")
    check("PG-THREAD-ENTRY-SCOPE-COPY-STAYS-IN-ENTRY", len(copied) == a_len and a_len != b_len)
    check("PG-THREAD-ENTRY-SCOPE-COPY-SIBLING-HAS-NO-COPY", await chain(adapter, agent, root, "eb", "dst") == [])
    check("PG-THREAD-ENTRY-SCOPE-COPY-SIBLING-SOURCE-INTACT", len(await chain(adapter, agent, root, "eb", "src")) == b_len)


async def rollback_scenario(uri, root, deployment, adapter, agent):
    from omega_bridge import registry

    await run(adapter, agent, root, "eb", "rb", "one", "rb1")
    capture = body("eb", "rb", "rbc")
    with registry.checkpoint_rollback(capture, root) as restore:
        await run(adapter, agent, root, "ea", "rb", "one", "ra1")  # a sibling writes the same thread id meanwhile
        a_len = len(await chain(adapter, agent, root, "ea", "rb"))
        restore()
    check("PG-THREAD-ENTRY-SCOPE-ROLLBACK-SIBLING-INTACT", len(await chain(adapter, agent, root, "ea", "rb")) == a_len > 0)


def lock_scenario(deployment):
    from omega_bridge import persistence

    k = persistence.thread_lock_key
    check("PG-THREAD-ENTRY-SCOPE-LOCK-KEYS-DIFFER", k(deployment, "ea", "t") != k(deployment, "eb", "t"))
    check("PG-THREAD-ENTRY-SCOPE-LOCK-KEYS-INJECTIVE", k(deployment, "a:b", "c") != k(deployment, "a", "b:c"))


async def lock_run_scenario(uri, deployment):
    from omega_bridge import persistence

    target = persistence.active_target()
    held = persistence.acquire_thread_lock(target, deployment, "ea", "same", timeout=2)
    try:
        other = persistence.acquire_thread_lock(target, deployment, "eb", "same", timeout=2)
        check("PG-THREAD-ENTRY-SCOPE-LOCK-OTHER-ENTRY-NOT-BLOCKED", other is not None)
        other.release()
    except persistence.AdmissionTimeout:
        check("PG-THREAD-ENTRY-SCOPE-LOCK-OTHER-ENTRY-NOT-BLOCKED", False)
    finally:
        held.release()


async def id_scenarios(uri, root, deployment, adapter, agent):
    # Injective id: the id is length-prefixed, never a delimiter join: entry a:b + thread c vs entry a + thread b:c.
    from omega_bridge import saver_scope

    one, two = saver_scope.scoped_thread_id("a:b", "c"), saver_scope.scoped_thread_id("a", "b:c")
    check("PG-THREAD-ID-INJECTIVE-DELIMITER-SPLIT", one != two)
    check("PG-THREAD-ID-INJECTIVE-PREFIX-NESTING", saver_scope.scoped_thread_id("a", "bc") != saver_scope.scoped_thread_id("ab", "c"))
    check("PG-THREAD-ID-ROUNDTRIPS", saver_scope.unscoped_thread_id("a:b", one) == "c"
          and saver_scope.unscoped_thread_id("a", two) == "b:c")
    # End to end: the two pairs are distinct threads with distinct chains.
    await run(adapter, agent, root, "a:b", "c", "one", "i1")
    await run(adapter, agent, root, "a", "b:c", "one", "i2")
    await run(adapter, agent, root, "a", "b:c", "two", "i3")
    check("PG-THREAD-ID-INJECTIVE-END-TO-END",
          len(await chain(adapter, agent, root, "a:b", "c")) != len(await chain(adapter, agent, root, "a", "b:c")) > 0)
    # Exact match: no LIKE and no prefix: an entry id with a percent sign or an underscore matches only itself.
    for first, second in (("e_1", "eX1"), ("e%", "ezz"), ("e\\", "e")):
        await run(adapter, agent, root, first, "wild", "one", "w1")
        await run(adapter, agent, root, first, "wild", "two", "w2")
        await run(adapter, agent, root, second, "wild", "one", "w3")
        check("PG-THREAD-LIKE-METACHAR-" + repr(first),
              len(await chain(adapter, agent, root, first, "wild")) > len(await chain(adapter, agent, root, second, "wild")) > 0)


async def list_scenario(uri, root, deployment, adapter, agent):
    # Scoped list: a list across the thread's checkpoints filters on the exact scope; B never lists A's thread ids.
    from omega_bridge import registry

    await run(adapter, agent, root, "la", "only-la-thread", "one", "l1")
    await run(adapter, agent, root, "lb", "lb-thread", "one", "l2")
    b_state = registry.thread_state(body("lb", "lb-thread", "lq"), root)
    seen = set()
    async with adapter._checkpointer(Path(b_state["dataDir"]) / "checkpoints.sqlite3", b_state) as saver:
        async for item in saver.alist(None):
            seen.add(item.config["configurable"]["thread_id"])
        try:
            async for item in saver.alist({"configurable": {"thread_id": "only-la-thread", "checkpoint_ns": ""}}):
                seen.add(item.config["configurable"]["thread_id"])
        except Exception:  # noqa: BLE001 - a fixed refusal is acceptable; a leak is not
            pass
    check("PG-THREAD-LIST-NEVER-SHOWS-OTHER-ENTRY", "only-la-thread" not in seen and seen <= {"lb-thread"})


class _FakeSaver:
    """A saver whose database 'answers' with rows of another scope: the wrapper must refuse them."""

    def __init__(self, rows):
        self.rows = rows

    async def aget_tuple(self, config):
        return self.rows[0] if self.rows else None

    async def alist(self, config, *, filter=None, before=None, limit=None):
        for row in self.rows:
            yield row

    async def aput(self, config, checkpoint, metadata, new_versions):
        return {"configurable": {"thread_id": "someone-elses", "checkpoint_ns": "", "checkpoint_id": "1"}}


async def unwrap_scenario():
    # Refusal: the unwrap REFUSES a row whose stored id is outside the caller's scope; never a pass-through.
    from langgraph.checkpoint.base import CheckpointTuple, empty_checkpoint
    from omega_bridge import saver_scope

    foreign = saver_scope.scoped_thread_id("eb", "t")
    own = saver_scope.scoped_thread_id("ea", "t")
    cfg = lambda thread: {"configurable": {"thread_id": thread, "checkpoint_ns": "", "checkpoint_id": "1"}}
    tuple_for = lambda thread, parent=None: CheckpointTuple(cfg(thread), empty_checkpoint(), {}, parent, [])

    async def refused(awaitable):
        try:
            await awaitable
        except saver_scope.ScopeRefused:
            return True
        except Exception:  # noqa: BLE001
            return False
        return False

    async def drain(generator):
        return [item async for item in generator]

    saver = saver_scope.EntryScopedSaver(_FakeSaver([tuple_for(foreign)]), "ea")
    probe = {"configurable": {"thread_id": "t", "checkpoint_ns": ""}}
    check("PG-THREAD-UNWRAP-REFUSES-FOREIGN-TUPLE", await refused(saver.aget_tuple(probe)))
    check("PG-THREAD-UNWRAP-REFUSES-FOREIGN-LIST", await refused(drain(saver.alist(probe))))
    saver = saver_scope.EntryScopedSaver(_FakeSaver([tuple_for(own, parent=cfg(foreign))]), "ea")
    check("PG-THREAD-UNWRAP-REFUSES-FOREIGN-PARENT", await refused(saver.aget_tuple(probe)))
    saver = saver_scope.EntryScopedSaver(_FakeSaver([tuple_for(own)]), "ea")
    got = await saver.aget_tuple(probe)
    check("PG-THREAD-UNWRAP-OWN-ROW-SHOWS-ORIGINAL-THREAD-ID", got is not None and got.config["configurable"]["thread_id"] == "t")
    check("PG-THREAD-UNWRAP-REFUSES-FOREIGN-PUT-RESULT", await refused(saver.aput(probe, empty_checkpoint(), {}, {})))
    check("PG-THREAD-UNWRAP-PREFIX-LOOKALIKE-IS-FOREIGN",
          await refused(saver_scope.EntryScopedSaver(_FakeSaver([tuple_for(foreign + "x")]), "ea").aget_tuple(probe)))


async def legacy_scenario(uri, root, deployment, adapter, agent):
    # PG-THREAD-LEGACY-ROW: a row written before this fix carries the bare thread id; no entry is served it.
    from langgraph.checkpoint.base import empty_checkpoint
    from omega_bridge import persistence, registry

    async with persistence.open_saver(persistence.active_target(), deployment) as raw:
        await raw.aput({"configurable": {"thread_id": "legacy-thread", "checkpoint_ns": ""}}, empty_checkpoint(),
                       {"source": "input", "step": -1, "parents": {}}, {})
    served = None
    try:
        served = await chain(adapter, agent, root, "ea", "legacy-thread")
        refused = False
    except Exception:  # noqa: BLE001 - the fixed refusal
        refused = True
    check("PG-THREAD-LEGACY-ROW-REFUSED-NOT-SERVED", refused and not served)
    try:
        await run(adapter, agent, root, "eb", "legacy-thread", "one", "lg1")
        wrote = True
    except Exception:  # noqa: BLE001
        wrote = False
    check("PG-THREAD-LEGACY-ROW-REFUSES-A-RUN", not wrote)
    check("PG-THREAD-LEGACY-ROW-LEFT-UNTOUCHED", "legacy-thread" in raw_rows(uri, deployment))


async def store_scenarios(uri, root, deployment, adapter, agent):
    from omega_bridge import persistence, registry, store_scope

    # (5) the Store half is held to the same four conditions.
    check("PG-STORE-ID-INJECTIVE", len({store_scope.entry_label(e) for e in ("a:b", "a", "b", "ab", "a%", "a_", "")}) == 7)
    check("PG-STORE-LABEL-FIXED-WIDTH-NO-DOT", all("." not in store_scope.entry_label(e) and len(store_scope.entry_label(e)) == 33
                                                   for e in ("a", "a.b", "x" * 400)))
    # One project Store per deployment: every entry shares it, so the wildcard property is about NAMESPACES: a namespace with
    # a percent sign or an underscore matches only itself.
    keys = lambda r: sorted(item["key"] for item in r["items"])
    for first, second in (("s_1", "sX1"), ("s%", "szz")):
        for namespace, key in ((first, "k1"), (second, "k2")):
            state = registry.thread_state(body("ea", "t", "sp"), root)
            await adapter.store_op(agent, state, "put", {"namespace": [namespace], "key": key, "value": {"o": namespace}})
        found = await adapter.store_op(agent, registry.thread_state(body("eb", "t", "sq"), root), "search",
                                       {"namespacePrefix": [first], "limit": 50, "offset": 0})
        check("PG-STORE-LIKE-METACHAR-SEARCH-" + repr(first), keys(found) == ["k1"])
    spaces = await adapter.store_op(agent, registry.thread_state(body("eb", "t", "sn"), root), "namespaces",
                                    {"limit": 50, "offset": 0})
    check("PG-STORE-LIST-SHOWS-THE-PROJECT-STORE-TO-EVERY-ENTRY",
          sorted(spaces["namespaces"]) == sorted([["s_1"], ["sX1"], ["s%"], ["szz"]]))

    class Fake:
        """A store whose database returns another entry's rows."""

        async def abatch(self, ops):
            from langgraph.store.base import Item
            import datetime
            now = datetime.datetime.now(datetime.timezone.utc)
            return [Item(value={}, key="k", namespace=(store_scope.entry_label("other"), "notes"), created_at=now, updated_at=now)
                    for _ in ops]

    from langgraph.store.base import GetOp
    scoped = store_scope.EntryScopedStore(Fake(), "mine")
    try:
        await scoped.abatch([GetOp(namespace=("notes",), key="k")])
        unwrapped = True
    except Exception as error:  # noqa: BLE001
        unwrapped = not isinstance(error, store_scope.ScopeRefused) if hasattr(store_scope, "ScopeRefused") else True
    check("PG-STORE-UNWRAP-REFUSES-FOREIGN-ROW", not unwrapped)
    # An entry-less caller is refused, never handed the whole deployment's table.
    try:
        async with adapter._execution_store(agent, {"dataDir": str(root)}, read_only=False) as store:
            leaked = True
    except Exception:  # noqa: BLE001
        leaked = False
    check("PG-STORE-NO-ENTRY-IS-REFUSED", not leaked)


async def main(uri):
    from omega_bridge import persistence
    from omega_bridge.adapters import langgraph as adapter
    from test_persistence_backend_adapter import build_agent

    agent = build_agent()
    with tempfile.TemporaryDirectory() as raw:
        root = Path(raw).resolve()
        deployment = str(root)
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, deployment)
        for name, scenario in (
                ("READ-WRITE", read_write_scenarios(uri, root, deployment, adapter, agent)),
                ("FORGET", forget_scenario(uri, root, deployment, adapter, agent)),
                ("COPY", copy_scenario(uri, root, deployment, adapter, agent)),
                ("ROLLBACK", rollback_scenario(uri, root, deployment, adapter, agent)),
                ("ID", id_scenarios(uri, root, deployment, adapter, agent)),
                ("LIST", list_scenario(uri, root, deployment, adapter, agent)),
                ("UNWRAP", unwrap_scenario()),
                ("LEGACY", legacy_scenario(uri, root, deployment, adapter, agent)),
                ("STORE", store_scenarios(uri, root, deployment, adapter, agent)),
                ("LOCK-RUN", lock_run_scenario(uri, deployment))):
            await guarded("PG-THREAD-SCOPE-" + name, scenario)
        lock_scenario(deployment)
        await persistence.erase(persistence.active_target(), deployment)
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        finally:
            server.cleanup()
    sys.exit(code)
