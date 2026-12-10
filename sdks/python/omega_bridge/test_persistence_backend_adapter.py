"""The adapter's run/history/interrupt paths on the configured backend: real LangGraph, real Postgres (pgserver).

The same graph runs under Postgres (POSTGRES_URI via persistence.configure) and under the SQLite fallback. Run:
python test_persistence_backend_adapter.py
"""
from __future__ import annotations

import asyncio
import operator
import sys
import tempfile
from pathlib import Path
from typing import Annotated, TypedDict

FAILED = []


def check(name, condition):
    print(("PASS " if condition else "FAIL ") + name)
    if not condition:
        FAILED.append(name)


def build_agent():
    from langgraph.graph import END, START, StateGraph
    from langgraph.types import interrupt

    class State(TypedDict):
        log: Annotated[list, operator.add]
        mode: str

    def step(state):
        if state["mode"] == "interrupt":
            interrupt("approval")
        return {"log": [state["mode"]]}

    builder = StateGraph(State)
    builder.add_node("step", step)
    builder.add_edge(START, "step")
    builder.add_edge("step", END)
    return builder.compile()


def build_nested_agent():
    from langgraph.graph import END, START, StateGraph
    from langgraph.types import interrupt

    class Inner(TypedDict):
        log: Annotated[list, operator.add]

    def ask(state):
        interrupt("child question")
        return {"log": ["answered"]}

    inner = StateGraph(Inner)
    inner.add_node("ask", ask)
    inner.add_edge(START, "ask")
    inner.add_edge("ask", END)
    outer = StateGraph(Inner)
    outer.add_node("child", inner.compile())
    outer.add_edge(START, "child")
    outer.add_edge("child", END)
    return outer.compile()


def state(directory, thread, run, mode, resume=None):
    return {"entryId": "agent", "threadId": thread, "runId": run, "previous": None, "history": [], "resume": resume,
            "traceparent": "", "contentLane": True, "dataDir": str(directory), "checkpoint_ns": ""}


async def drive(adapter, agent, thread_state, mode):
    frames = []
    async for frame in adapter.run(agent, {"log": [], "mode": mode}, thread_state):
        frames.append(frame)
    return frames


async def exercise(label, adapter, agent, directory, expect_sqlite_file):
    first = await drive(adapter, agent, state(directory, "t1", "r1", "one"), "one")
    second = await drive(adapter, agent, state(directory, "t1", "r2", "two"), "two")
    check(label + "-RUNS-FINISH", first[-1]["kind"] != "error" and second[-1]["kind"] != "error")
    history = await adapter.native_history(agent, state(directory, "t1", None, "x"), limit=50)
    check(label + "-HISTORY-ACCUMULATES", len(history) >= 4)
    paused = await drive(adapter, agent, state(directory, "t2", "r3", "interrupt"), "interrupt")
    check(label + "-INTERRUPT-FRAME", any(frame.get("kind") == "interrupt" or "interrupt" in str(frame).lower() for frame in paused))
    pending = await adapter.native_pending_interrupts(agent, state(directory, "t2", None, "x"))
    check(label + "-PENDING-INTERRUPT-READ", len(pending["interrupts"]) == 1)
    check(label + "-HAS-PENDING", await adapter._has_pending_interrupt(state(directory, "t2", None, "x")) is True)
    check(label + "-UNKNOWN-THREAD-EMPTY", await adapter.native_history(agent, state(directory, "nope", None, "x"), limit=5) == [])
    check(label + "-SQLITE-FILE-" + ("PRESENT" if expect_sqlite_file else "ABSENT"),
          (directory / "checkpoints.sqlite3").exists() == expect_sqlite_file)


async def raw_queries(adapter, directory, thread):
    """The pause-origin proof's own SQL (writes of a checkpoint, namespace range) answers the same on either backend."""
    results = {}
    async with adapter._checkpointer(directory / "checkpoints.sqlite3", state(directory, thread, None, "x")) as saver:
        spaces = [row[0] async for row in adapter._saver_rows(
            saver, "SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id=? AND checkpoint_ns>=? AND checkpoint_ns<?",
            'SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id=%s AND checkpoint_ns COLLATE "C">=%s '
            'AND checkpoint_ns COLLATE "C"<%s', (adapter._scoped_thread(saver, thread), "child:", "child:}"))]
        results["namespaces"] = sorted(spaces)
        head = await saver.aget_tuple({"configurable": {"thread_id": thread, "checkpoint_ns": ""}})
        writes = [row async for row in adapter._saver_rows(
            saver, "SELECT task_id, task_path, channel FROM writes WHERE thread_id=? AND checkpoint_ns=? AND checkpoint_id=?",
            "SELECT task_id, task_path, channel FROM checkpoint_writes WHERE thread_id=%s AND checkpoint_ns=%s AND checkpoint_id=%s",
            (adapter._scoped_thread(saver, thread), "", head.config["configurable"]["checkpoint_id"]))]
        results["channels"] = sorted(row[2] for row in writes)
        results["paths"] = all(isinstance(row[1], str) for row in writes)
    return results


async def collect(stream_context):
    out = []
    async with stream_context as stream:
        async for row in stream:
            out.append(row)
    return out


async def store_checks(label, adapter, agent, directory):
    """The entry's own Store through the HTTP-store operations and the streaming reads, on the configured backend."""
    from time import monotonic

    st = state(directory, "t1", None, "x")
    put = await adapter.store_op(agent, st, "put", {"namespace": ["notes", "a"], "key": "k1", "value": {"n": 1}})
    check(label + "-STORE-PUT", put["item"]["key"] == "k1" and put["item"]["value"] == {"n": 1})
    got = await adapter.store_op(agent, st, "get", {"namespace": ["notes", "a"], "key": "k1"})
    check(label + "-STORE-GET", got["item"]["value"] == {"n": 1})
    await adapter.store_op(agent, st, "put", {"namespace": ["notes", "b"], "key": "k2", "value": {"n": 2}})
    found = await adapter.store_op(agent, st, "search", {"namespacePrefix": ["notes"], "limit": 10, "offset": 0})
    check(label + "-STORE-SEARCH", sorted(item["key"] for item in found["items"]) == ["k1", "k2"])
    spaces = await adapter.store_op(agent, st, "namespaces", {"limit": 10, "offset": 0})
    check(label + "-STORE-NAMESPACES", sorted(spaces["namespaces"]) == [["notes", "a"], ["notes", "b"]])
    deadline = monotonic() + 20
    streamed = await collect(adapter.search_store(agent, st, namespace_prefix=["notes"], filter=None, limit=10, offset=0, deadline=deadline))
    check(label + "-STREAM-SEARCH", sorted(row["key"] for row in streamed) == ["k1", "k2"])
    listed = await collect(adapter.list_store_namespaces(agent, st, prefix=["notes"], suffix=[], max_depth=None, limit=10, offset=0, deadline=deadline))
    check(label + "-STREAM-NAMESPACES", sorted(listed) == [["notes", "a"], ["notes", "b"]])
    one = await collect(adapter.get_store_item(agent, st, namespace=["notes", "a"], key="k1", deadline=deadline))
    check(label + "-STREAM-GET", len(one) == 1 and one[0]["value"] == {"n": 1})
    deleted = await adapter.store_op(agent, st, "delete", {"namespace": ["notes", "b"], "key": "k2"})
    check(label + "-STORE-DELETE", deleted == {"deleted": True})
    await adapter.store_op(agent, st, "put", {"namespace": ["big"], "key": "huge", "value": {"x": "y" * 1_100_000}})
    try:
        await adapter.store_op(agent, st, "get", {"namespace": ["big"], "key": "huge"})
        check(label + "-STORE-OVERSIZED-REFUSED", False)
    except adapter.StoreOpRefused as error:
        check(label + "-STORE-OVERSIZED-REFUSED", error.code == "store_op_too_large")
    refused = await collect(adapter.get_store_item(agent, st, namespace=["big"], key="huge", deadline=deadline))
    check(label + "-STREAM-OVERSIZED-NONE", refused == [None])


async def ttl_checks(label, adapter, agent, directory):
    adapter._set_store_ttl(agent, {"default_ttl": 0.01})
    st = state(directory, "t1", None, "x")
    await adapter.store_op(agent, st, "put", {"namespace": ["ttl"], "key": "soon", "value": {"v": 1}})
    live = await adapter.store_op(agent, st, "get", {"namespace": ["ttl"], "key": "soon"})
    check(label + "-TTL-LIVE-BEFORE-EXPIRY", live["item"] is not None and live["item"]["expires_at"] is not None)
    await asyncio.sleep(1.5)
    gone = await adapter.store_op(agent, st, "get", {"namespace": ["ttl"], "key": "soon"})
    check(label + "-TTL-EXPIRED-NEVER-RETURNED", gone["item"] is None)
    found = await adapter.store_op(agent, st, "search", {"namespacePrefix": ["ttl"], "limit": 10, "offset": 0})
    check(label + "-TTL-EXPIRED-NOT-SEARCHED", found["items"] == [])
    adapter._set_store_ttl(agent, None)


async def main(uri):
    from omega_bridge import persistence
    from omega_bridge.adapters import langgraph as adapter

    agent = build_agent()
    with tempfile.TemporaryDirectory() as root:
        sqlite_dir = Path(root) / "sqlite"
        sqlite_dir.mkdir()
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0"}, root)
        await exercise("SQLITE", adapter, agent, sqlite_dir, True)
        await store_checks("SQLITE", adapter, agent, sqlite_dir)
        await ttl_checks("SQLITE", adapter, agent, sqlite_dir)
        nested = build_nested_agent()
        await drive(adapter, nested, state(sqlite_dir, "n1", "rn", "x"), "x")
        sqlite_raw = await raw_queries(adapter, sqlite_dir, "n1")
        check("SQLITE-RAW-NAMESPACE-AND-WRITES", len(sqlite_raw["namespaces"]) == 1 and "__interrupt__" in sqlite_raw["channels"])

        env = {"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}
        pg_dir = Path(root) / "pg"
        pg_dir.mkdir()
        persistence.configure(env, root + "/dep-a")
        check("PG-URI-HIDDEN-AFTER-CONFIGURE", "POSTGRES_URI" not in env)
        await exercise("PG", adapter, agent, pg_dir, False)
        await store_checks("PG", adapter, agent, pg_dir)
        await ttl_checks("PG", adapter, agent, pg_dir)
        await drive(adapter, nested, state(pg_dir, "n1", "rn", "x"), "x")
        pg_raw = await raw_queries(adapter, pg_dir, "n1")
        shape = lambda raw: {**raw, "namespaces": [name.split(":")[0] for name in raw["namespaces"]]}
        check("PG-RAW-QUERIES-MATCH-SQLITE", shape(pg_raw) == shape(sqlite_raw))
        # Another deployment on the same database cannot see this deployment's threads.
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, root + "/dep-b")
        other = Path(root) / "other"
        other.mkdir()
        check("PG-DEPLOYMENT-ISOLATION", await adapter.native_history(agent, state(other, "t1", None, "x"), limit=5) == [])
        check("PG-STORE-DEPLOYMENT-ISOLATION", (await adapter.store_op(agent, state(other, "t1", None, "x"), "get",
              {"namespace": ["notes", "a"], "key": "k1"}))["item"] is None)
        target = persistence.active_target()
        await persistence.erase(target, root + "/dep-a")
        persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "POSTGRES_URI": uri}, root + "/dep-a")
        check("PG-ERASED-DEPLOYMENT-EMPTY", await adapter.native_history(agent, state(pg_dir, "t1", None, "x"), limit=5) == [])
        await persistence.erase(target, root + "/dep-a")
        await persistence.erase(target, root + "/dep-b")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
    import pgserver
    with tempfile.TemporaryDirectory() as directory:
        server = pgserver.get_server(directory)
        try:
            code = asyncio.run(main(server.get_uri()))
        finally:
            server.cleanup()
    sys.exit(code)
