"""Cloud-only single-chain runtime-child pauses; pinned SDK, SQLite and real child.

The independent native oracle rebuilds the root and reopens AsyncSqliteSaver for
EVERY turn. No models/external network. --suite red contains only cases whose
first product assertion is publication of a runtime-child pause, not a setup
failure. Controls also run against the pre-admission adapter. Singleton wire
frames remain value-only; native persisted IDs are checked separately and used
for ID-map routing. Replay, copy, history, commands, edits and simultaneous pauses are covered by
test_langgraph_runtime_child_native.py. No Studio or deployment claim.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import secrets
import sys
from typing import TypedDict
from unittest import mock

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
ANSWER = "child-answer"
COUNT_NAMES = ("host-before", "host-after", "inner-before", "inner-after", "leaf-before", "leaf-after",
               "fast", "join-before")
HEADER = '''from typing import TypedDict
from pathlib import Path
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict, total=False):
    total: int
    steps: list
    call: int

def count(name):
    with Path(__file__).with_name(name).open("a") as counter:
        counter.write("x")

def single(name, node):
    builder = StateGraph(State)
    builder.add_node(name, node)
    builder.add_edge(START, name)
    builder.add_edge(name, END)
    return builder.compile()
'''


def source(*, depth=1, repeat=False, pauses=1, sync=False, declared=False, root_only=False,
           parallel=False, mixed=False, completed_sibling=False, earlier_static_join=False):
    text = HEADER + f'''
def leaf(state):
    count("leaf-before")
    answers = [interrupt({{"at": "leaf", "call": state.get("call", 0), "index": i + 1}})
               for i in range({pauses})]
    count("leaf-after")
    return {{"total": state["total"], "steps": state["steps"] + answers}}

def make_leaf():
    return single("leaf", leaf)
'''
    if earlier_static_join:
        text += '''
from langgraph.errors import GraphInterrupt

def make_static_join():
    builder = StateGraph(State)
    builder.add_node("left", lambda state: {})
    builder.add_node("right", lambda state: {})
    def joined(state):
        count("join-before")
        return {}
    builder.add_node("joined", joined)
    builder.add_edge(START, "left")
    builder.add_edge(START, "right")
    builder.add_edge(["left", "right"], "joined")
    builder.add_edge("joined", END)
    return builder.compile(interrupt_before=["joined"])
'''
    for name, factory, iterations in (("inner", "make_leaf", 1),
                                       ("host", "make_inner" if depth == 2 else "make_leaf", 2 if repeat else 1)):
        text += ("def " if sync else "async def ") + name + "(state, config):\n"
        text += f'    count("{name}-before")\n'
        if name == "host" and earlier_static_join:
            # Deliberately leave a ready static child behind before a later call.
            call = 'make_static_join().invoke(state, config)' if sync else 'await make_static_join().ainvoke(state, config)'
            text += f'    try:\n        {call}\n    except GraphInterrupt:\n        pass\n'
        text += f'    child = {factory}()\n    output = state\n'
        text += f'    for i in range({iterations}):\n'
        call = 'child.invoke({**state, "call": i}, config)' if sync else 'await child.ainvoke({**state, "call": i}, config)'
        text += f'        output = {call}\n    count("{name}-after")\n    return output\n'
        text += f'\ndef make_{name}():\n    return single("{name}", {name})\n'
    if root_only:
        text += '\nagent = make_leaf()\n'
    elif completed_sibling:
        text += '''
def fast(state):
    count("fast")
    return {}

builder = StateGraph(State)
builder.add_node("fast", fast)
builder.add_node("host", host)
for name in ("fast", "host"):
    builder.add_edge(START, name)
    builder.add_edge(name, END)
agent = builder.compile()
'''
    elif parallel or mixed:
        text += '''
builder = StateGraph(State)
builder.add_node("left", host)
builder.add_node("right", leaf if MIXED else host)
for name in ("left", "right"):
    builder.add_edge(START, name)
    builder.add_edge(name, END)
agent = builder.compile()
'''.replace("MIXED", repr(mixed))
    else:
        text += '\nagent = make_host()\n'
    if declared:
        text += '\nagent = single("declared", agent)\n'
    return text


class NativeState(TypedDict, total=False):
    total: int
    steps: list
    call: int


def native_builder(calls, *, depth=1, repeat=False, pauses=1, sync=False, declared=False, root_only=False,
                   completed_sibling=False, earlier_static_join=False):
    """Independent SDK graph, never imports project graph or adapter classifiers."""
    from langgraph.errors import GraphInterrupt
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt

    def single(name, node):
        builder = StateGraph(NativeState)
        builder.add_node(name, node)
        builder.add_edge(START, name)
        builder.add_edge(name, END)
        return builder

    def leaf(state):
        calls.append("leaf-before")
        answers = [interrupt({"at": "leaf", "call": state.get("call", 0), "index": i + 1})
                   for i in range(pauses)]
        calls.append("leaf-after")
        return {"total": state["total"], "steps": state["steps"] + answers}

    def make_leaf():
        return single("leaf", leaf).compile()

    def static_join():
        builder = StateGraph(NativeState)
        builder.add_node("left", lambda state: {})
        builder.add_node("right", lambda state: {})
        def joined(state):
            calls.append("join-before")
            return {}
        builder.add_node("joined", joined)
        builder.add_edge(START, "left")
        builder.add_edge(START, "right")
        builder.add_edge(["left", "right"], "joined")
        builder.add_edge("joined", END)
        return builder.compile(interrupt_before=["joined"])

    def wrapper(name, factory, iterations):
        def invoke(state, config):
            calls.append(name + "-before")
            if name == "host" and earlier_static_join:
                try:
                    static_join().invoke(state, config)
                except GraphInterrupt:
                    pass
            child, output = factory(), state
            for i in range(iterations):
                output = child.invoke({**state, "call": i}, config)
            calls.append(name + "-after")
            return output

        async def ainvoke(state, config):
            calls.append(name + "-before")
            if name == "host" and earlier_static_join:
                try:
                    await static_join().ainvoke(state, config)
                except GraphInterrupt:
                    pass
            child, output = factory(), state
            for i in range(iterations):
                output = await child.ainvoke({**state, "call": i}, config)
            calls.append(name + "-after")
            return output
        return invoke if sync else ainvoke

    def make_inner():
        return single("inner", wrapper("inner", make_leaf, 1)).compile()

    builder = (single("leaf", leaf) if root_only else
               single("host", wrapper("host", make_inner if depth == 2 else make_leaf, 2 if repeat else 1)))
    if completed_sibling:
        def fast(state):
            calls.append("fast")
            return {}
        builder.add_node("fast", fast)
        builder.add_edge(START, "fast")
        builder.add_edge("fast", END)
    return single("declared", builder.compile()) if declared else builder


RESUMED_SIBLINGS_SOURCE = HEADER + '''
def leaf(state):
    answer = interrupt({"at": "leaf"})
    return {"total": state["total"], "steps": state["steps"] + [answer]}

def fast(state):
    interrupt({"at": "fast"})
    count("fast")
    return {}

async def host(state, config):
    interrupt({"at": "host-direct"})
    return await single("leaf", leaf).ainvoke(state, config)

builder = StateGraph(State)
builder.add_node("fast", fast)
builder.add_node("host", host)
for name in ("fast", "host"):
    builder.add_edge(START, name)
    builder.add_edge(name, END)
agent = builder.compile()
'''


async def resumed_siblings_oracle(database):
    """Independent SDK graph with the same shape; never imports the project module or adapter."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import END, START, StateGraph
    from langgraph.types import Command, interrupt

    def make_leaf():
        def leaf(state):
            answer = interrupt({"at": "leaf"})
            return {"total": state["total"], "steps": state["steps"] + [answer]}
        child = StateGraph(NativeState)
        child.add_node("leaf", leaf)
        child.add_edge(START, "leaf")
        child.add_edge("leaf", END)
        return child.compile()

    def fast(state):
        interrupt({"at": "fast"})
        return {}

    async def host(state, config):
        interrupt({"at": "host-direct"})
        return await make_leaf().ainvoke(state, config)

    builder = StateGraph(NativeState)
    builder.add_node("fast", fast)
    builder.add_node("host", host)
    for name in ("fast", "host"):
        builder.add_edge(START, name)
        builder.add_edge(name, END)
    config, result = {"configurable": {"thread_id": "native-siblings"}}, {}
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = builder.compile(checkpointer=saver)
        await graph.ainvoke(S.INPUT, config)
        pending = [pause for task in (await graph.aget_state(config, subgraphs=True)).tasks for pause in task.interrupts]
        result["first"] = sorted((pause.value for pause in pending), key=lambda value: value["at"])
        await graph.ainvoke(Command(resume={pause.id: ANSWER for pause in pending}), config)
        # A completed sibling can keep its old interrupt write in this superstep: only unfinished tasks pause.
        pending = [pause for task in (await graph.aget_state(config, subgraphs=True)).tasks
                   if getattr(task, "result", None) is None for pause in task.interrupts]
        if len(pending) != 1:
            raise RuntimeError("native_resumed_siblings_not_single")
        result["second"] = pending[0].value
        await graph.ainvoke(Command(resume={pending[0].id: ANSWER}), config)
        result["final"] = (await graph.aget_state(config)).values
    return result


async def native_oracle(database, *, mapped=False, answer=ANSWER, durability="sync", **options):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    calls, rows, pause_id = [], [], None
    turns = options.get("pauses", 1) * (2 if options.get("repeat") else 1)
    config = {"configurable": {"thread_id": "native-runtime"}}
    for index in range(turns + 1):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = native_builder(calls, **options).compile(checkpointer=saver)
            value = S.INPUT if index == 0 else Command(resume={pause_id: answer} if mapped else answer)
            await graph.ainvoke(value, config, durability=durability)
            snapshot = await graph.aget_state(config, subgraphs=True)
            pending = [pause for task in snapshot.tasks for pause in task.interrupts]
            if pending:
                if len(pending) != 1:
                    raise RuntimeError("native_single_chain_missing")
                pause_id = pending[0].id
                terminal = {"kind": "interrupt", "value": pending[0].value}
            else:
                terminal = {"kind": "final", "output": snapshot.values}
            rows.append({"terminal": terminal, "counts": {name: calls.count(name) for name in COUNT_NAMES}})
    if rows[-1]["terminal"]["kind"] != "final":
        raise RuntimeError("native_runtime_resume_did_not_complete")
    return rows


def scope(root):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}))


def use(root):
    """Postgres mode: point the in-process adapter at the deployment's schema, as the bridge child sees it.

    The deployment is provisioned (once) exactly as the harness does for a child. The child URI file is re-read on every
    call because every child start rotates the role password; the URI itself is never printed.
    """
    if not P.is_pg():
        return
    data = root / ".data"
    if P.target(data) is None:
        data.mkdir(parents=True, exist_ok=True)
        S.HARNESS._postgres_uri_path(data)
    S.ADAPTER.persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_POSTGRES_URI_PATH": str(P._uri_file(data))}, "runtime-child-interrupts-test")


def pg_conn(root):
    return P.sync_conn(scope(root))


def pg_present(connection, table):
    return connection.execute("SELECT to_regclass(%s) AS t", (table,)).fetchone()["t"] is not None


def saver_for(root):
    """The deployment's AsyncPostgresSaver in Postgres mode, else the thread's SQLite saver."""
    if P.is_pg():
        use(root)
        return P.saver(scope(root))
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    return P.checkpoint_saver(scope(root) / "checkpoints.sqlite3")


def counts(root):
    return {name: len((root / name).read_text()) if (root / name).is_file() else 0 for name in COUNT_NAMES}


def earliest_root(root):
    if P.is_pg():
        with pg_conn(root) as connection:
            return connection.execute("SELECT checkpoint_id FROM checkpoints WHERE thread_id='stable' "
                                      "AND checkpoint_ns='' ORDER BY checkpoint_id LIMIT 1").fetchone()["checkpoint_id"]
    with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
        return connection.execute("SELECT checkpoint_id FROM checkpoints WHERE thread_id='stable' "
                                  "AND checkpoint_ns='' ORDER BY checkpoint_id LIMIT 1").fetchone()[0]


def persisted(root):
    """Raw bounded fixture rows, not the product verifier or rollback serializer."""
    if P.is_pg():
        with pg_conn(root) as connection:
            return tuple(tuple(tuple(row.values()) for row in connection.execute(
                f"SELECT * FROM {table} WHERE thread_id='stable' ORDER BY {order}")) if pg_present(connection, table) else ()
                for table, order in (("checkpoints", "checkpoint_ns, checkpoint_id"),
                                     ("checkpoint_writes", "checkpoint_ns, checkpoint_id, task_id, idx"),
                                     ("checkpoint_blobs", "checkpoint_ns, channel, version")))
    database = scope(root) / "checkpoints.sqlite3"
    with contextlib.closing(sqlite3.connect(database)) as connection:
        return tuple(tuple(connection.execute(
            f"SELECT * FROM {table} ORDER BY checkpoint_ns, checkpoint_id" +
            (", task_id, idx" if table == "writes" else ""))) for table in ("checkpoints", "writes"))


async def native_product_snapshot(root, *, prove=False, queries=None):
    """Native reader of product storage; IDs differ between independent databases."""
    graph = importlib.import_module("selected").agent
    async with saver_for(root) as saver:
        graph = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        snapshot = await graph.aget_state({"configurable": {"thread_id": "stable"}}, subgraphs=True)
        saved = await saver.aget_tuple(snapshot.config)
        if prove:
            if queries is not None and P.is_pg():
                execute = saver.conn.execute

                async def traced(query, params=None, *arguments, **options):
                    queries.append((str(query), params))
                    return await execute(query, params, *arguments, **options)
                saver.conn.execute = traced
            elif queries is not None:
                await saver.conn.set_trace_callback(queries.append)
            admitted = await S.ADAPTER._interrupt_tasks(graph, snapshot, saver, allow_runtime=True)
            return snapshot, saved, admitted
        return snapshot, saved


async def native_seed(root):
    """Control setup bypasses admission, so negative cases also pass on BASE."""
    directory = scope(root)
    directory.mkdir(mode=0o700, parents=True)
    agent = importlib.import_module("selected").agent
    async with saver_for(root) as saver:
        if P.is_pg():
            await saver.setup()
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        output = await graph.ainvoke(S.INPUT, {"configurable": {"thread_id": "stable"}}, durability="sync")
        if not output.get("__interrupt__"):
            raise RuntimeError("native_control_pause_missing")


def pg_corrupt(root, mutation):
    """The same synthetic mutations on the deployment's Postgres tables (checkpoint_writes.blob, jsonb checkpoint)."""
    from psycopg.types.json import Jsonb
    with pg_conn(root) as connection:
        row = connection.execute(
            "SELECT checkpoint_ns, checkpoint_id, metadata, checkpoint FROM checkpoints WHERE thread_id='stable' "
            "AND checkpoint_ns != '' ORDER BY checkpoint_id DESC LIMIT 1").fetchone()
        namespace, identity, metadata = row["checkpoint_ns"], row["checkpoint_id"], row["metadata"]
        where = "thread_id='stable' AND checkpoint_ns=%s AND checkpoint_id=%s"
        if mutation == "writer":
            connection.execute("UPDATE checkpoint_writes SET task_id='foreign-task' WHERE " + where +
                               " AND channel='__interrupt__'", (namespace, identity))
        elif mutation == "namespace":
            foreign = namespace + "-foreign"
            for table in ("checkpoints", "checkpoint_writes", "checkpoint_blobs"):
                connection.execute(f"UPDATE {table} SET checkpoint_ns=%s WHERE thread_id='stable' AND checkpoint_ns=%s",
                                   (foreign, namespace))
        elif mutation == "parents":
            metadata["parents"][""] = "foreign-root-checkpoint"
            connection.execute("UPDATE checkpoints SET metadata=%s WHERE " + where, (Jsonb(metadata), namespace, identity))
        elif mutation == "path":
            connection.execute("UPDATE checkpoint_writes SET task_path='~__pregel_pull, foreign' WHERE " + where +
                               " AND channel='__interrupt__'", (namespace, identity))
        elif mutation == "leaf":
            connection.execute("DELETE FROM checkpoint_writes WHERE " + where + " AND channel='__interrupt__'",
                               (namespace, identity))
        elif mutation == "extra-writer":
            connection.execute("INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, "
                               "idx, channel, type, blob) SELECT thread_id, checkpoint_ns, checkpoint_id, 'foreign-task', "
                               "task_path, idx, channel, type, blob FROM checkpoint_writes WHERE " + where +
                               " AND channel='__interrupt__'", (namespace, identity))
        elif mutation == "extra-invocation":
            other = namespace + "|1"
            connection.execute("INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, "
                               "type, checkpoint, metadata) SELECT thread_id, %s, checkpoint_id, parent_checkpoint_id, "
                               "type, checkpoint, metadata FROM checkpoints WHERE " + where, (other, namespace, identity))
            connection.execute("INSERT INTO checkpoint_writes (thread_id, checkpoint_ns, checkpoint_id, task_id, task_path, "
                               "idx, channel, type, blob) SELECT thread_id, %s, checkpoint_id, task_id, task_path, idx, "
                               "channel, type, blob FROM checkpoint_writes WHERE " + where, (other, namespace, identity))
            connection.execute("INSERT INTO checkpoint_blobs (thread_id, checkpoint_ns, channel, version, type, blob) "
                               "SELECT thread_id, %s, channel, version, type, blob FROM checkpoint_blobs "
                               "WHERE thread_id='stable' AND checkpoint_ns=%s ON CONFLICT DO NOTHING", (other, namespace))
        elif mutation in ("schedule", "head"):
            checkpoint = row["checkpoint"]
            if mutation == "schedule":
                checkpoint["versions_seen"].setdefault("leaf", {})["branch:to:leaf"] = checkpoint["channel_versions"]["branch:to:leaf"]
                connection.execute("UPDATE checkpoints SET checkpoint=%s WHERE " + where,
                                   (Jsonb(checkpoint), namespace, identity))
            else:
                # A synthetic newer head has no interrupt write. The valid OLD head remains in history and must not be
                # searched/adopted. Channel blobs are keyed by version, so the new head shares the old head's blobs.
                new_id = "ffffffff-ffff-6fff-bfff-ffffffffffff"
                checkpoint["id"] = new_id
                connection.execute("INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, "
                                   "type, checkpoint, metadata) VALUES (%s, %s, %s, %s, NULL, %s, %s)",
                                   (connection._scoped("stable"), namespace, new_id, identity, Jsonb(checkpoint), Jsonb(metadata)))
        else:
            raise RuntimeError("unknown_control_mutation")


def corrupt(root, mutation):
    """Synthetic test-owned storage mutations, never caller-supplied production SQL."""
    if P.is_pg():
        return pg_corrupt(root, mutation)
    with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
        namespace, identity, metadata = connection.execute(
            "SELECT checkpoint_ns, checkpoint_id, metadata FROM checkpoints WHERE thread_id='stable' "
            "AND checkpoint_ns != '' ORDER BY checkpoint_id DESC LIMIT 1").fetchone()
        with connection:
            if mutation == "writer":
                connection.execute("UPDATE writes SET task_id='foreign-task' WHERE checkpoint_ns=? "
                                   "AND checkpoint_id=? AND channel='__interrupt__'", (namespace, identity))
            elif mutation == "namespace":
                foreign = namespace + "-foreign"
                for table in ("checkpoints", "writes"):
                    connection.execute(f"UPDATE {table} SET checkpoint_ns=? WHERE checkpoint_ns=?", (foreign, namespace))
            elif mutation == "parents":
                metadata = json.loads(metadata)
                metadata["parents"][""] = "foreign-root-checkpoint"
                connection.execute("UPDATE checkpoints SET metadata=? WHERE checkpoint_ns=? AND checkpoint_id=?",
                                   (json.dumps(metadata), namespace, identity))
            elif mutation == "path":
                connection.execute("UPDATE writes SET task_path='~__pregel_pull, foreign' WHERE checkpoint_ns=? "
                                   "AND checkpoint_id=? AND channel='__interrupt__'", (namespace, identity))
            elif mutation == "leaf":
                connection.execute("DELETE FROM writes WHERE checkpoint_ns=? AND checkpoint_id=? "
                                   "AND channel='__interrupt__'", (namespace, identity))
            elif mutation == "extra-writer":
                connection.execute("INSERT INTO writes SELECT thread_id, checkpoint_ns, checkpoint_id, "
                    "'foreign-task', task_path, idx, channel, type, value FROM writes "
                    "WHERE checkpoint_ns=? AND checkpoint_id=? AND channel='__interrupt__'", (namespace, identity))
            elif mutation == "extra-invocation":
                # Keep the valid first call AND an otherwise identical ordinal
                # head: taking the first matching leaf would hide this ambiguity.
                connection.execute("INSERT INTO checkpoints SELECT thread_id, ?, checkpoint_id, "
                    "parent_checkpoint_id, type, checkpoint, metadata FROM checkpoints "
                    "WHERE checkpoint_ns=? AND checkpoint_id=?", (namespace + "|1", namespace, identity))
                connection.execute("INSERT INTO writes SELECT thread_id, ?, checkpoint_id, task_id, "
                    "task_path, idx, channel, type, value FROM writes WHERE checkpoint_ns=? AND checkpoint_id=?",
                    (namespace + "|1", namespace, identity))
            elif mutation in ("schedule", "head"):
                from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
                serde = JsonPlusSerializer()
                kind, payload = connection.execute("SELECT type, checkpoint FROM checkpoints "
                    "WHERE checkpoint_ns=? AND checkpoint_id=?", (namespace, identity)).fetchone()
                checkpoint = serde.loads_typed((kind, payload))
                if mutation == "schedule":
                    checkpoint["versions_seen"].setdefault("leaf", {})["branch:to:leaf"] = checkpoint["channel_versions"]["branch:to:leaf"]
                    kind, payload = serde.dumps_typed(checkpoint)
                    connection.execute("UPDATE checkpoints SET type=?, checkpoint=? WHERE checkpoint_ns=? AND checkpoint_id=?",
                                       (kind, payload, namespace, identity))
                else:
                    # A synthetic newer head has no interrupt write. The valid OLD
                    # head remains in history and must not be searched/adopted.
                    new_id = "ffffffff-ffff-6fff-bfff-ffffffffffff"
                    checkpoint["id"] = new_id
                    kind, payload = serde.dumps_typed(checkpoint)
                    connection.execute("INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, "
                        "parent_checkpoint_id, type, checkpoint, metadata) VALUES ('stable', ?, ?, ?, ?, ?, ?)",
                        (namespace, new_id, identity, kind, payload, metadata))
            else:
                raise RuntimeError("unknown_control_mutation")


async def earlier_child(root):
    snapshot, _ = await native_product_snapshot(root)
    host = next(task for task in snapshot.tasks if task.name == "host")
    async with saver_for(root) as saver:
        return await saver.aget_tuple({"configurable": {
            "thread_id": "stable", "checkpoint_ns": f"host:{host.id}"}})


def replace_earlier_control_channel(root):
    """Explicitly synthetic unknown scheduler, derived from a native ready barrier."""
    from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer

    saved = asyncio.run(earlier_child(root))
    checkpoint = saved.checkpoint
    old = next(channel for channel in checkpoint["channel_values"] if channel.startswith("join:"))
    new = "future:to:joined"
    for mapping in (checkpoint["channel_values"], checkpoint["channel_versions"],
                    *checkpoint["versions_seen"].values()):
        if old in mapping:
            mapping[new] = mapping.pop(old)
    current = saved.config["configurable"]
    if P.is_pg():
        from psycopg.types.json import Jsonb
        with pg_conn(root) as connection:
            where = "thread_id='stable' AND checkpoint_ns=%s"
            stored = connection.execute("SELECT checkpoint FROM checkpoints WHERE " + where + " AND checkpoint_id=%s",
                                        (current["checkpoint_ns"], current["checkpoint_id"])).fetchone()["checkpoint"]
            version = stored["channel_versions"][old]
            for mapping in (stored.get("channel_values", {}), stored["channel_versions"], *stored["versions_seen"].values()):
                if old in mapping:
                    mapping[new] = mapping.pop(old)
            connection.execute("UPDATE checkpoints SET checkpoint=%s WHERE " + where + " AND checkpoint_id=%s",
                               (Jsonb(stored), current["checkpoint_ns"], current["checkpoint_id"]))
            connection.execute("UPDATE checkpoint_blobs SET channel=%s WHERE " + where + " AND channel=%s AND version=%s",
                               (new, current["checkpoint_ns"], old, str(version)))
        return
    kind, payload = JsonPlusSerializer().dumps_typed(checkpoint)
    with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
        with connection:
            connection.execute("UPDATE checkpoints SET type=?, checkpoint=? WHERE thread_id='stable' "
                               "AND checkpoint_ns=? AND checkpoint_id=?",
                               (kind, payload, current["checkpoint_ns"], current["checkpoint_id"]))


def conflicting_declared_pause(root, mutation):
    """Test-owned contradictory parent/leaf records; copy must not adopt them."""
    from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
    from langgraph.types import Interrupt

    serde = JsonPlusSerializer()
    namespace = "" if mutation.startswith("parent-") else None
    if P.is_pg():
        with pg_conn(root) as connection:
            if namespace is None:
                namespace = connection.execute("SELECT checkpoint_ns FROM checkpoint_writes WHERE thread_id='stable' "
                    "AND checkpoint_ns != '' AND channel='__interrupt__' LIMIT 1").fetchone()["checkpoint_ns"]
            row = connection.execute("SELECT checkpoint_id, task_id, idx, type, blob FROM checkpoint_writes "
                "WHERE thread_id='stable' AND checkpoint_ns=%s AND channel='__interrupt__' "
                "ORDER BY checkpoint_id DESC LIMIT 1", (namespace,)).fetchone()
            identity, writer, index, kind, payload = (row[key] for key in ("checkpoint_id", "task_id", "idx", "type", "blob"))
            key = (namespace, identity, writer, index)
            if mutation == "parent-writer":
                connection.execute("UPDATE checkpoint_writes SET task_id='foreign-parent' WHERE thread_id='stable' "
                    "AND checkpoint_ns=%s AND checkpoint_id=%s AND task_id=%s AND idx=%s", key)
            else:
                pauses = serde.loads_typed((kind, bytes(payload)))
                pause = pauses[0]
                changed = Interrupt(value={"conflicting": mutation} if mutation.endswith("value") else pause.value,
                                    id="0" * 32 if mutation.endswith("id") else pause.id)
                kind, payload = serde.dumps_typed(type(pauses)([changed]))
                connection.execute("UPDATE checkpoint_writes SET type=%s, blob=%s WHERE thread_id='stable' "
                    "AND checkpoint_ns=%s AND checkpoint_id=%s AND task_id=%s AND idx=%s", (kind, payload, *key))
        return
    with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
        if namespace is None:
            namespace, = connection.execute("SELECT checkpoint_ns FROM writes WHERE thread_id='stable' "
                "AND checkpoint_ns != '' AND channel='__interrupt__' LIMIT 1").fetchone()
        row = connection.execute("SELECT checkpoint_id, task_id, idx, type, value FROM writes "
            "WHERE thread_id='stable' AND checkpoint_ns=? AND channel='__interrupt__' "
            "ORDER BY checkpoint_id DESC LIMIT 1", (namespace,)).fetchone()
        identity, writer, index, kind, payload = row
        with connection:
            if mutation == "parent-writer":
                connection.execute("UPDATE writes SET task_id='foreign-parent' WHERE thread_id='stable' "
                    "AND checkpoint_ns=? AND checkpoint_id=? AND task_id=? AND idx=?",
                    (namespace, identity, writer, index))
            else:
                pauses = serde.loads_typed((kind, payload))
                pause = pauses[0]
                changed = Interrupt(value={"conflicting": mutation} if mutation.endswith("value") else pause.value,
                                    id="0" * 32 if mutation.endswith("id") else pause.id)
                kind, payload = serde.dumps_typed(type(pauses)([changed]))
                connection.execute("UPDATE writes SET type=?, value=? WHERE thread_id='stable' "
                    "AND checkpoint_ns=? AND checkpoint_id=? AND task_id=? AND idx=?",
                    (kind, payload, namespace, identity, writer, index))


def unrelated_history(root):
    """Small synthetic history growth: many unrelated runtime-looking namespaces."""
    if P.is_pg():
        with pg_conn(root) as connection:
            row = connection.execute("SELECT checkpoint_ns, checkpoint_id FROM checkpoints WHERE thread_id='stable' "
                "AND checkpoint_ns != '' ORDER BY checkpoint_id DESC LIMIT 1").fetchone()
            namespace, identity = row["checkpoint_ns"], row["checkpoint_id"]
            for index in range(256):
                unrelated = (f"unrelated-{index}:foreign-task|leaf:foreign-task" if index % 2 else
                             namespace + f"-unrelated-{index}:foreign-task")
                connection.execute("INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, parent_checkpoint_id, "
                    "type, checkpoint, metadata) SELECT thread_id, %s, checkpoint_id, parent_checkpoint_id, type, "
                    "checkpoint, metadata FROM checkpoints WHERE thread_id='stable' AND checkpoint_ns=%s "
                    "AND checkpoint_id=%s", (unrelated, namespace, identity))
        return
    with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
        namespace, identity = connection.execute("SELECT checkpoint_ns, checkpoint_id FROM checkpoints "
            "WHERE thread_id='stable' AND checkpoint_ns != '' ORDER BY checkpoint_id DESC LIMIT 1").fetchone()
        with connection:
            for index in range(256):
                unrelated = (f"unrelated-{index}:foreign-task|leaf:foreign-task" if index % 2 else
                             namespace + f"-unrelated-{index}:foreign-task")
                connection.execute("INSERT INTO checkpoints SELECT thread_id, ?, checkpoint_id, "
                    "parent_checkpoint_id, type, checkpoint, metadata FROM checkpoints "
                    "WHERE thread_id='stable' AND checkpoint_ns=? AND checkpoint_id=?",
                    (unrelated, namespace, identity))


def reduced(text):
    """Parallel branches both write the state: give its keys reducers so the NATIVE run can complete."""
    return text.replace("from typing import TypedDict", "from typing import Annotated, TypedDict\nfrom operator import add\n"
                        "def newest(left, right):\n    return right", 1).replace(
        "    total: int\n    steps: list\n", "    total: Annotated[int, newest]\n    steps: Annotated[list, add]\n", 1).replace(
        "    call: int\n", "    call: Annotated[int, newest]\n", 1)


def exec_graph(text, root):
    """The project source executed as plain SDK code (no adapter): an independent oracle graph."""
    module = {"__file__": str(root / "oracle-counter.py"), "__name__": "oracle"}
    exec(compile(text, "oracle-source", "exec", dont_inherit=True), module)
    return module["agent"]


def active_pauses(snapshot):
    pauses = [pause for task in snapshot.tasks if task.interrupts and getattr(task, "result", None) is None
              for pause in task.interrupts]
    return sorted(pauses, key=lambda pause: json.dumps(pause.value, sort_keys=True))


def flow_terminal(snapshot):
    pending = active_pauses(snapshot)
    if not pending:
        return {"kind": "final", "output": snapshot.values}
    values = [pause.value for pause in pending]
    return {"kind": "interrupt", "value": values[0] if len(values) == 1 else values}


def resolved(fields, pauses):
    fields = dict(fields)
    if fields.get("resume_map") == "ALL":
        fields["resume_map"] = {pause.id: ANSWER for pause in pauses}
    return fields


async def native_flow(text, root, turns):
    """Native LangGraph on its own sqlite: start / command / edit turns, graph and saver rebuilt every turn."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    config, rows = {"configurable": {"thread_id": "native-flow"}}, []
    for kind, fields in turns:
        async with AsyncSqliteSaver.from_conn_string(str(root / "flow.sqlite3")) as saver:
            agent = exec_graph(text, root)
            graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
            pauses = active_pauses(await graph.aget_state(config, subgraphs=True))
            terminal = None
            if kind == "start":
                await graph.ainvoke(S.INPUT, config, durability="sync")
            elif kind == "command":
                fields = resolved(fields, pauses)
                resume = fields.pop("resume_map", None) or fields.pop("resume", None)
                await graph.ainvoke(Command(**({"resume": resume} if resume is not None else {}), **fields),
                                    config, durability="sync")
            else:
                edited = await graph.aupdate_state(config, fields["update"], as_node=fields.get("as_node"))
                terminal = {"kind": "final", "output": (await graph.aget_state(edited)).values}
            snapshot = await graph.aget_state(config, subgraphs=True)
            rows.append({"terminal": terminal or flow_terminal(snapshot), "values": snapshot.values,
                         "next": list(snapshot.next), "pending": len(active_pauses(snapshot))})
    return rows


def cases():
    class Checks(S.Assertions):
        def turn(self, runtime, answer=None, kind="interrupt", *, durability=None):
            if durability is None:
                status, frames = S.request(runtime, "chosen", resume=answer)
            else:
                status, frames = runtime.request("POST", "runs", {
                    "runId": "runtime-chain-" + secrets.token_hex(12), "entryId": "chosen", "threadId": "stable",
                    "input": S.INPUT, "previous": None, "history": [], "resume": answer,
                    "traceparent": "", "contentLane": True, "durability": durability})
            self.assertEqual(status, 200)
            terminal = self.terminal(frames, kind)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return terminal

        def pg_discovery_checks(self, root, snapshot, queries):
            """Postgres twin of the SQLite discovery assertions: same bounded set, and the range is index-bounded."""
            discovery = [(query, params) for query, params in queries if query.startswith("SELECT DISTINCT checkpoint_ns")]
            self.assertTrue(discovery)
            host = next(task for task in snapshot.tasks if task.name == "host")
            task_namespace = f"host:{host.id}"
            prefix = task_namespace + "|"
            with pg_conn(root) as connection:
                legacy = {row["checkpoint_ns"] for row in connection.execute(
                    "SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id=%s AND "
                    "(checkpoint_ns=%s OR (substr(checkpoint_ns,1,%s)=%s AND substr(checkpoint_ns,%s) ~ '^[0-9]+$')) LIMIT 65",
                    ("stable", task_namespace, len(prefix), prefix, len(prefix) + 1))}
                bounded = {row["checkpoint_ns"] for row in connection.execute(
                    "SELECT checkpoint_ns FROM checkpoints WHERE thread_id=%s AND checkpoint_ns=%s LIMIT 1",
                    ("stable", task_namespace))}
                # The adapter's recorded discovery query already carries the entry-scoped thread id: run it on the raw connection.
                bounded.update(row["checkpoint_ns"] for row in connection._raw.execute(*discovery[0])
                               if row["checkpoint_ns"][len(prefix):].isascii()
                               and row["checkpoint_ns"][len(prefix):].isdecimal())
                self.assertEqual(bounded, legacy, "indexed_discovery_changed_FIX3_invocation_ordinals")
                for query, params in discovery:
                    plan = " ".join(row["QUERY PLAN"] for row in connection._raw.execute("EXPLAIN " + query, params))
                    self.assertIn("Index", plan)
                    self.assertRegex(plan, r"checkpoint_ns.*>=")
                    self.assertRegex(plan, r"checkpoint_ns.*<")

        def native_id(self, root, *, verify_runtime=True):
            before, before_counts = persisted(root), counts(root)
            if verify_runtime:
                snapshot, saved, admitted = asyncio.run(native_product_snapshot(root, prove=True))
                self.assertEqual(len(admitted), 1)
                self.assertEqual(admitted[0].interrupts, next(task.interrupts for task in snapshot.tasks if task.interrupts))
            else:
                snapshot, saved = asyncio.run(native_product_snapshot(root))
            self.assertEqual(persisted(root), before, "origin_verification_mutated_checkpoints")
            self.assertEqual(counts(root), before_counts, "origin_verification_executed_a_node")
            tasks = [task for task in snapshot.tasks if task.interrupts]
            self.assertEqual(len(tasks), 1)
            self.assertEqual(len(tasks[0].interrupts), 1)
            pause = tasks[0].interrupts[0]
            self.assertIn((tasks[0].id, "__interrupt__", tasks[0].interrupts),
                          [(task, channel, tuple(value)) for task, channel, value in saved.pending_writes
                           if channel == "__interrupt__"])
            self.assertRegex(pause.id, r"^[0-9a-f]{32}$")
            return pause.id

        def supported(self, *, restart=False, mapped=False, answer=ANSWER, durability="sync", **options):
            with S.project(source(**options), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", mapped=mapped,
                                                   answer=answer, durability=durability, **options))
                with contextlib.ExitStack() as stack:
                    runtime = stack.enter_context(S.child(root))
                    self.ready(runtime, ["chosen"])
                    pause_id = None
                    for index, row in enumerate(oracle):
                        if index and restart:
                            previous = runtime.process
                            stack.close()
                            self.assertIsNotNone(previous.poll())
                            runtime = stack.enter_context(S.child(root))
                            self.assertNotEqual(runtime.process.pid, previous.pid)
                            self.ready(runtime, ["chosen"])
                        resume = None if index == 0 else (
                            {"__omega_command__": {"resume_map": {pause_id: answer}}} if mapped else answer)
                        terminal = self.turn(runtime, resume, row["terminal"]["kind"], durability=durability)
                        self.assertEqual(terminal, row["terminal"])
                        self.assertEqual(counts(root), row["counts"])
                        self.assertFalse((scope(root) / "interrupt-refused.json").exists())
                        if terminal["kind"] == "interrupt":
                            pause_id = self.native_id(root, verify_runtime=not options.get("root_only", False))
                return oracle

        def flow(self, text, turns, *, drain=True):
            """Bridge child vs native on the same project text; compares terminals, values, next, pending."""
            with S.project(text, GRAPHS) as root:
                turns = list(turns)
                native = asyncio.run(native_flow(text, root, turns))
                drained = []
                while drain and native[-1]["pending"] and len(native) + len(drained) < 10:
                    drained.append(("command", {"resume_map": "ALL"}))
                    native = asyncio.run(native_flow(text, root, turns + drained))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for (kind, fields), row in zip(turns + drained, native):
                        snapshot = None if kind == "start" else asyncio.run(native_product_snapshot(root))[0]
                        pauses = active_pauses(snapshot) if snapshot is not None else []
                        if kind == "start":
                            resume = None
                        else:
                            fields = resolved(fields, pauses)
                            resume = {"__omega_command__": fields}
                        terminal = self.turn(runtime, resume, row["terminal"]["kind"])
                        if terminal["kind"] == "interrupt" and isinstance(terminal["value"], list) and row["pending"] > 1:
                            terminal = {**terminal, "value": sorted([item["value"] for item in terminal["value"]],
                                                                     key=lambda value: json.dumps(value, sort_keys=True))}
                        self.assertEqual(terminal, row["terminal"])
                        snapshot = asyncio.run(native_product_snapshot(root))[0]
                        self.assertEqual((snapshot.values, list(snapshot.next), len(active_pauses(snapshot))),
                                         (row["values"], row["next"], row["pending"]))
                        self.assertFalse((scope(root) / "interrupt-refused.json").exists())
                return native

        def refusal(self, root, mutation=None, *, seed=True):
            # This helper is intentionally not used for positive runtime cases.
            if seed:
                asyncio.run(native_seed(root))
            if mutation is not None:
                corrupt(root, mutation)
            before, before_counts = persisted(root), counts(root)
            with S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime, ANSWER, "error")["code"], "unsupported_interrupt")
                self.assertEqual(persisted(root), before)
                self.assertEqual(counts(root), before_counts)
            with S.child(root) as restarted:
                self.assertEqual(self.turn(restarted, ANSWER, "error")["code"], "unsupported_interrupt")
                self.assertEqual(persisted(root), before)
                self.assertEqual(counts(root), before_counts)

        def conflicting_copy(self, mutation):
            with S.project(source(root_only=True, declared=True), GRAPHS) as root:
                asyncio.run(native_seed(root))
                conflicting_declared_pause(root, mutation)
                before, before_counts = persisted(root), counts(root)
                target = root / "copy-refused"
                target.mkdir(mode=0o700)
                graph = importlib.import_module("selected").agent
                use(root)
                with self.assertRaises(ValueError):
                    S.ADAPTER.copy_thread(graph, entry_id="chosen", source_thread_id="stable", target_thread_id="copy-refused",
                        source_data_dir=str(scope(root)), target_data_dir=str(target))
                self.assertEqual(tuple(target.iterdir()), (), "refused_copy_published_target_state")
                self.assertEqual(persisted(root), before)
                self.assertEqual(counts(root), before_counts)

    class RuntimeChildInterrupts(Checks):
        def test_resumed_root_sibling_stale_interrupt_does_not_block_runtime_pause(self):
            # Lens #2502 P2: both root tasks pause directly; one ID-map resume completes `fast` (its old
            # interrupt write stays beside its completion writes in the same superstep) while `host` calls a
            # runtime child that pauses. The single active runtime pause must publish, as native.
            with S.project(RESUMED_SIBLINGS_SOURCE, GRAPHS) as root:
                native = asyncio.run(resumed_siblings_oracle(root / "oracle.sqlite3"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    first = self.turn(runtime, None, "interrupt")
                    # Interrupt IDs embed run-specific task IDs: compare values with native, route by our IDs.
                    self.assertEqual(sorted((item["value"] for item in first["value"]), key=lambda value: value["at"]),
                                     native["first"])
                    ids = {item["value"]["at"]: item["id"] for item in first["value"]}
                    second = self.turn(runtime, {"__omega_command__": {"resume_map": {
                        ids["fast"]: ANSWER, ids["host-direct"]: ANSWER}}}, "interrupt")
                    self.assertEqual(second["value"], native["second"])
                    self.assertFalse((scope(root) / "interrupt-refused.json").exists())
                    self.assertEqual(self.turn(runtime, ANSWER, "final")["output"], native["final"])

        def test_completed_root_sibling_runtime_pause_restart_matches_native(self):
            oracle = self.supported(completed_sibling=True, restart=True)
            self.assertEqual(oracle[0]["counts"]["fast"], 1)
            self.assertEqual(oracle[-1]["counts"]["fast"], 1)

        def test_runtime_child_pause_listed_with_native_interrupt_id(self):
            self.supported()

        def test_runtime_child_root_resume_completes_like_native(self):
            self.supported(sync=True)

        def test_runtime_child_resume_survives_bridge_child_restart(self):
            self.supported(restart=True)

        def test_runtime_to_runtime_depth_two_matches_native(self):
            self.supported(depth=2, restart=True)

        def test_repeated_child_calls_in_one_node_match_native(self):
            self.supported(repeat=True, restart=True)

        def test_repeated_child_calls_with_successive_pauses_match_native(self):
            self.supported(repeat=True, pauses=2, mapped=True, restart=True)

        def test_completed_child_head_ignores_resume_watermark_not_real_triggers(self):
            with S.project(source(repeat=True), GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", repeat=True))
                self.assertEqual(self.turn(runtime), oracle[0]["terminal"])
                self.assertEqual(self.turn(runtime, ANSWER), oracle[1]["terminal"])
                saved = asyncio.run(earlier_child(root))
                self.assertEqual(saved.metadata["source"], "loop")
                self.assertEqual(saved.metadata["step"], 1)
                self.assertFalse(saved.pending_writes)
                if P.is_pg():
                    with pg_conn(root) as connection:
                        head = connection.execute("SELECT checkpoint_id FROM checkpoints WHERE thread_id='stable' "
                            "AND checkpoint_ns=%s ORDER BY checkpoint_id DESC LIMIT 1",
                            (saved.config["configurable"]["checkpoint_ns"],)).fetchone()["checkpoint_id"]
                else:
                  with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
                    head, = connection.execute("SELECT checkpoint_id FROM checkpoints WHERE thread_id='stable' "
                        "AND checkpoint_ns=? ORDER BY checkpoint_id DESC LIMIT 1",
                        (saved.config["configurable"]["checkpoint_ns"],)).fetchone()
                self.assertEqual(saved.config["configurable"]["checkpoint_id"], head)
                checkpoint = saved.checkpoint
                watermark = checkpoint["versions_seen"]["__interrupt__"]
                state_channels = set(checkpoint["channel_values"]).intersection(watermark, {"total", "steps", "call"})
                self.assertTrue(state_channels)
                self.assertEqual(S.ADAPTER._persisted_pull_nodes(saved), ())
                # Only the SDK's two bookkeeping owners are exempt. A real
                # subscription to even a plain state-named channel still refuses.
                channel = sorted(state_channels)[0]
                seen = {**checkpoint["versions_seen"], "foreign-scheduler": {channel: watermark[channel]}}
                self.assertIsNone(S.ADAPTER._persisted_pull_nodes(
                    saved._replace(checkpoint={**checkpoint, "versions_seen": seen})))
                self.assertEqual(self.turn(runtime, ANSWER, "final"), oracle[2]["terminal"])

        def test_runtime_child_id_map_resume_matches_native(self):
            self.supported(mapped=True, restart=True)

        def test_runtime_child_inside_declared_subgraph_matches_native(self):
            self.supported(declared=True, restart=True)

        def test_successive_leaf_interrupts_keep_leaf_local_resume_count(self):
            self.supported(pauses=2, mapped=True, restart=True)

        def test_runtime_child_opaque_json_answers_match_native(self):
            for answer in (False, 0, ["list", {"answer": 1}], {"update": {"total": 99}, "goto": "host"}):
                self.supported(answer=answer, restart=True)

        def test_runtime_child_async_and_exit_durability_settle_before_pause(self):
            for durability in ("async", "exit"):
                self.supported(durability=durability, restart=True)

        def test_command_at_runtime_pause_works_like_native_and_never_poisons(self):
            # FLIPPED from "refused": update/goto at a runtime-child pause are answered exactly like native.
            for fields in ({"update": {"total": 99}}, {"goto": "host"}, {"resume": ANSWER, "update": {"total": 99}},
                           {"resume": ANSWER, "goto": "host"}, {"resume_map": "ALL", "goto": "host"}):
                self.flow(source(), [("start", None), ("command", fields)])

        def test_replay_of_runtime_paused_thread_works_like_native(self):
            # FLIPPED from "refused": replay from the earliest root checkpoint forks and re-pauses like native.
            with S.project(source(), GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
                self.assertEqual(self.turn(runtime), oracle[0]["terminal"])
                async def replay():
                    frames = []
                    stream = S.ADAPTER.replay(importlib.import_module("selected").agent, None,
                        {"dataDir": str(scope(root)), "entryId": "chosen", "threadId": "stable",
                         "runId": "runtime-replay", "resume": None, "contentLane": True},
                        checkpoint_id=earliest_root(root))
                    try:
                        async for frame in stream:
                            frames.append(frame)
                    finally:
                        await stream.aclose()
                    return frames
                use(root)
                frames = asyncio.run(replay())
                self.assertEqual(frames[-1], oracle[0]["terminal"])
                self.assertFalse((scope(root) / "interrupt-refused.json").exists())
                self.assertEqual(self.turn(runtime, ANSWER, "final"), oracle[-1]["terminal"])

        def test_copy_of_runtime_paused_thread_works_like_native(self):
            # FLIPPED from "refused": the copy is an exact, answerable clone; the source is untouched.
            with S.project(source(), GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
                self.assertEqual(self.turn(runtime), oracle[0]["terminal"])
                before, before_counts = persisted(root), counts(root)
                import http.client
                connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
                connection.request("POST", "/omega-bridge/v1/threads/stable/copy",
                                   json.dumps({"entryId": "chosen", "targetThreadId": "copied"}).encode(),
                                   {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
                self.assertEqual(connection.getresponse().status, 200)
                connection.close()
                self.assertEqual(persisted(root), before)
                self.assertEqual(counts(root), before_counts)
                self.assertFalse((scope(root) / "interrupt-refused.json").exists())
                status, frames = S.request(runtime, "chosen", thread="copied", resume=ANSWER)
                self.assertEqual(self.terminal(frames, "final"), oracle[-1]["terminal"])
                self.assertEqual(self.turn(runtime, ANSWER, "final"), oracle[-1]["terminal"])

    class RuntimeChildOriginControls(Checks):
        def test_resume_write_does_not_complete_an_earlier_interrupted_invocation(self):
            # Explicitly synthetic: an extra ordinal plus an answered old pause
            # is not the native step-1 completed head produced by a real resume.
            with S.project(source(), GRAPHS) as root:
                asyncio.run(native_seed(root))
                corrupt(root, "extra-invocation")
                async def answer():
                    saved = await earlier_child(root)
                    writer, _, pauses = next(row for row in saved.pending_writes if row[1] == "__interrupt__")
                    async with saver_for(root) as saver:
                        await saver.aput_writes(saved.config, [("__resume__", [ANSWER])], writer)
                        answered = await saver.aget_tuple(saved.config)
                        self.assertIn((writer, "__interrupt__", pauses), answered.pending_writes)
                        self.assertIn((writer, "__resume__", [ANSWER]), answered.pending_writes)
                asyncio.run(answer())
                _, _, admitted = asyncio.run(native_product_snapshot(root, prove=True))
                self.assertEqual(admitted, (), "resume_write_was_adopted_as_completed_invocation")
                self.refusal(root, seed=False)

        def test_earlier_static_join_invocation_is_not_completed(self):
            with S.project(source(earlier_static_join=True), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", earlier_static_join=True))
                self.assertEqual(oracle[0]["terminal"]["kind"], "interrupt")
                self.assertEqual(oracle[0]["counts"]["join-before"], 0)
                asyncio.run(native_seed(root))
                prior = asyncio.run(earlier_child(root))
                self.assertIsNotNone(prior)
                self.assertFalse(prior.pending_writes)
                values = prior.checkpoint["channel_values"]
                self.assertTrue(any(channel.startswith("join:") for channel in values))
                self.assertFalse(any(channel.startswith("branch:to:") for channel in values))
                _, _, admitted = asyncio.run(native_product_snapshot(root, prove=True))
                self.assertEqual(admitted, (), "earlier_ready_barrier_was_adopted_as_completed")
                self.refusal(root, seed=False)

        def test_earlier_unknown_control_channel_is_not_completed(self):
            with S.project(source(earlier_static_join=True), GRAPHS) as root:
                asyncio.run(native_seed(root))
                replace_earlier_control_channel(root)
                _, _, admitted = asyncio.run(native_product_snapshot(root, prove=True))
                self.assertEqual(admitted, (), "unknown_control_channel_was_adopted_as_completed")
                self.refusal(root, seed=False)

        def test_completed_sibling_requires_bound_completion_writes(self):
            for mutation in ("path", "writer"):
                with S.project(source(completed_sibling=True), GRAPHS) as root:
                    asyncio.run(native_seed(root))
                    snapshot, _ = asyncio.run(native_product_snapshot(root))
                    fast = next(task for task in snapshot.tasks if task.name == "fast")
                    column, value = (("task_path", "~__pregel_pull, foreign") if mutation == "path" else
                                     ("task_id", "foreign-completed-task"))
                    if P.is_pg():
                        with pg_conn(root) as connection:
                            changed = connection.execute(f"UPDATE checkpoint_writes SET {column}=%s WHERE thread_id='stable' "
                                "AND checkpoint_ns='' AND checkpoint_id=%s AND task_id=%s "
                                "AND channel NOT IN ('__error__', '__interrupt__', '__resume__')",
                                (value, snapshot.config["configurable"]["checkpoint_id"], fast.id)).rowcount
                        self.assertGreater(changed, 0)
                    else:
                      with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
                        with connection:
                            changed = connection.execute(f"UPDATE writes SET {column}=? WHERE thread_id='stable' "
                                "AND checkpoint_ns='' AND checkpoint_id=? AND task_id=? "
                                "AND channel NOT IN ('__error__', '__interrupt__', '__resume__')",
                                (value, snapshot.config["configurable"]["checkpoint_id"], fast.id)).rowcount
                            self.assertGreater(changed, 0)
                    self.refusal(root, seed=False)

        def test_declared_copy_conflicting_parent_pause_value_refused(self):
            self.conflicting_copy("parent-value")

        def test_declared_copy_conflicting_parent_pause_id_refused(self):
            self.conflicting_copy("parent-id")

        def test_declared_copy_conflicting_child_pause_value_refused(self):
            self.conflicting_copy("child-value")

        def test_declared_copy_foreign_parent_interrupt_writer_refused(self):
            self.conflicting_copy("parent-writer")

        def test_invocation_namespace_ranges_ignore_unrelated_history(self):
            # Correctness + index-plan coverage, deliberately not a timing claim.
            with S.project(source(repeat=True), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", repeat=True))
                with S.child(root) as runtime:
                    self.assertEqual(self.turn(runtime), oracle[0]["terminal"])
                unrelated_history(root)
                for index in (1, 2):
                    before, before_counts, queries = persisted(root), counts(root), []
                    snapshot, _, admitted = asyncio.run(native_product_snapshot(root, prove=True, queries=queries))
                    self.assertEqual(len(admitted), 1)
                    if P.is_pg():
                        self.pg_discovery_checks(root, snapshot, queries)
                    else:
                        discovery = [query for query in queries if query.startswith("SELECT DISTINCT checkpoint_ns")]
                        self.assertTrue(discovery)
                        with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
                            host = next(task for task in snapshot.tasks if task.name == "host")
                            task_namespace = f"host:{host.id}"
                            prefix = task_namespace + "|"
                            legacy = {row[0] for row in connection.execute(
                                "SELECT DISTINCT checkpoint_ns FROM checkpoints WHERE thread_id=? AND "
                                "(checkpoint_ns=? OR (substr(checkpoint_ns,1,?)=? "
                                "AND substr(checkpoint_ns,?) GLOB '[0-9]*' "
                                "AND substr(checkpoint_ns,?) NOT GLOB '*[^0-9]*')) LIMIT 65",
                                ("stable", task_namespace, len(prefix), prefix, len(prefix) + 1, len(prefix) + 1))}
                            bounded = {row[0] for row in connection.execute(
                                "SELECT checkpoint_ns FROM checkpoints WHERE thread_id=? AND checkpoint_ns=? LIMIT 1",
                                ("stable", task_namespace))}
                            bounded.update(row[0] for row in connection.execute(discovery[0])
                                           if row[0][len(prefix):].isascii()
                                           and row[0][len(prefix):].isdecimal())
                            self.assertEqual(bounded, legacy, "indexed_discovery_changed_FIX3_invocation_ordinals")
                            for query in discovery:
                                plan = " ".join(row[3] for row in connection.execute("EXPLAIN QUERY PLAN " + query))
                                self.assertIn("checkpoint_ns>?", plan)
                                self.assertIn("checkpoint_ns<?", plan)
                    self.assertEqual(persisted(root), before)
                    self.assertEqual(counts(root), before_counts)
                    with S.child(root) as restarted:
                        self.assertEqual(self.turn(restarted, ANSWER, oracle[index]["terminal"]["kind"]),
                                         oracle[index]["terminal"])
                        self.assertFalse((scope(root) / "interrupt-refused.json").exists())
                self.assertEqual(counts(root), oracle[-1]["counts"])

        def test_two_simultaneous_runtime_pauses_match_native(self):
            # FLIPPED from "refused atomically": every native id is published together and answered like native.
            self.flow(reduced(source(parallel=True)), [("start", None), ("command", {"resume_map": "ALL"})])

        def test_runtime_pause_mixed_with_root_pause_matches_native(self):
            self.flow(reduced(source(mixed=True)), [("start", None), ("command", {"resume_map": "ALL"})])

        def test_runtime_pause_mixed_with_declared_pause_matches_native(self):
            text = reduced(source(mixed=True)).replace('builder.add_node("right", leaf if True else host)',
                                                       'builder.add_node("right", make_leaf())')
            self.flow(text, [("start", None), ("command", {"resume_map": "ALL"})])

        def test_runtime_state_edits_match_native(self):
            # FLIPPED from "refused without mutation": update_state at a runtime-child pause is native update_state.
            for fields in ({"update": {"total": 99}, "as_node": "host"}, {"update": {"steps": ["edited"]}, "as_node": "host"}):
                self.flow(source(), [("start", None), ("edit", fields)])
            self.flow(source(), [("start", None), ("command", {"resume": ANSWER, "goto": "host"})])

        def test_foreign_interrupt_writer_not_adopted(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root,"writer")

        def test_additional_interrupt_writer_refused_atomically(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root, "extra-writer")

        def test_additional_invocation_head_not_hidden_by_matching_leaf(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root, "extra-invocation")

        def test_foreign_namespace_with_matching_interrupt_not_adopted(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root,"namespace")

        def test_conflicting_cross_namespace_parent_not_adopted(self):
            with S.project(source(depth=2), GRAPHS) as root:
                self.refusal(root, "parents")

        def test_interrupt_writer_path_must_match_scheduled_node(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root,"path")

        def test_propagated_interrupt_without_leaf_write_not_adopted(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root,"leaf")

        def test_interrupt_row_without_scheduled_leaf_is_not_origin(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root,"schedule")

        def test_B89_runtime_origin_requires_an_ordinary_pull_trigger(self):
            from langgraph.types import Send

            async def check(root):
                agent = importlib.import_module("selected").agent
                async with saver_for(root) as saver:
                    graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
                    snapshot = await graph.aget_state({"configurable": {"thread_id": "stable"}}, subgraphs=True)
                    task, = snapshot.tasks
                    pause, = task.interrupts
                    namespace = f"{task.name}:{task.id}"
                    get_tuple = saver.aget_tuple
                    admitted = await S.ADAPTER._interrupt_tasks(graph, snapshot, saver, allow_runtime=True)
                    self.assertEqual([item.id for t in admitted for item in t.interrupts], [pause.id])

                    for schedule in ("opaque Send", "absent PULL"):
                        async def with_schedule(config):
                            saved = await get_tuple(config)
                            if config["configurable"].get("checkpoint_ns") != namespace or saved is None:
                                return saved
                            # Preserve the real identity, writer and interrupt. Only the in-memory schedule changes.
                            channels = dict(saved.checkpoint["channel_values"])
                            self.assertIn("branch:to:leaf", channels)
                            if schedule == "opaque Send":
                                channels["__pregel_tasks"] = [Send("leaf", {"total": 0})]
                            else:
                                del channels["branch:to:leaf"]
                            return saved._replace(checkpoint={**saved.checkpoint, "channel_values": channels})

                        with self.subTest(schedule=schedule), mock.patch.object(saver, "aget_tuple", with_schedule):
                            self.assertFalse(await S.ADAPTER._interrupt_tasks(graph, snapshot, saver, allow_runtime=True))

            with S.project(source(), GRAPHS) as root:
                asyncio.run(native_seed(root))
                asyncio.run(check(root))

        def test_old_matching_child_checkpoint_does_not_replace_selected_head(self):
            with S.project(source(), GRAPHS) as root:
                self.refusal(root,"head")

        def test_preexisting_checkpoint_refusal_stays_sticky(self):
            with S.project(source(), GRAPHS) as root:
                asyncio.run(native_seed(root))
                snapshot, _ = asyncio.run(native_product_snapshot(root))
                marker = scope(root) / "interrupt-refused.json"
                marker.write_text(json.dumps(["stable", snapshot.config["configurable"]["checkpoint_id"]]))
                before, before_counts = persisted(root), counts(root)
                with S.child(root) as runtime:
                    self.assertEqual(self.turn(runtime, ANSWER, "error")["code"], "unsupported_interrupt")
                self.assertEqual(persisted(root), before)
                self.assertEqual(counts(root), before_counts)

        def test_runtime_namespace_history_equals_native_history(self):
            # FLIPPED from "refused": a persisted runtime namespace of THIS thread reads like aget_state_history.
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

            with S.project(source(), GRAPHS) as root:
                asyncio.run(native_seed(root))
                if P.is_pg():
                    with pg_conn(root) as connection:
                        namespace = connection.execute("SELECT checkpoint_ns FROM checkpoints "
                                                       "WHERE checkpoint_ns != '' LIMIT 1").fetchone()["checkpoint_ns"]
                else:
                  with contextlib.closing(sqlite3.connect(scope(root) / "checkpoints.sqlite3")) as connection:
                    namespace, = connection.execute("SELECT checkpoint_ns FROM checkpoints WHERE checkpoint_ns != '' LIMIT 1").fetchone()
                graph = importlib.import_module("selected").agent
                state = {"dataDir": str(scope(root)), "entryId": "chosen", "threadId": "stable", "runId": "history-control",
                         "resume": None, "checkpoint_ns": namespace}
                before = persisted(root)
                use(root)
                got = asyncio.run(S.ADAPTER.native_history(graph, state, limit=10))
                async def native():
                    async with P.checkpoint_saver(scope(root) / "checkpoints.sqlite3") as saver:
                        native_graph = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
                        config = {"configurable": {"thread_id": "stable", "checkpoint_ns": namespace}}
                        return [S.ADAPTER._native_snapshot(item, namespace)
                                async for item in native_graph.aget_state_history(config, limit=10)]
                self.assertEqual(got, asyncio.run(native()))
                self.assertTrue(got)
                self.assertEqual(persisted(root), before)
                bad = {**state, "checkpoint_ns": "host:not-a-task"}
                with self.assertRaises(ValueError):
                    asyncio.run(S.ADAPTER.native_history(graph, bad, limit=10))

        def test_root_and_declared_subgraph_pauses_unchanged(self):
            for declared in (False, True):
                self.supported(root_only=True, declared=declared, restart=True, mapped=True)

        def test_root_and_declared_pause_copy_and_immediate_recopy_unchanged(self):
            for declared in (False, True):
                with S.project(source(root_only=True, declared=declared), GRAPHS) as root:
                    expected = asyncio.run(native_oracle(root / "oracle.sqlite3", root_only=True, declared=declared))
                    asyncio.run(native_seed(root))
                    before = persisted(root)
                    graph = importlib.import_module("selected").agent
                    first, second = root / "copy-one", root / "copy-two"
                    first.mkdir(mode=0o700)
                    second.mkdir(mode=0o700)
                    use(root)
                    S.ADAPTER.copy_thread(graph, entry_id="chosen", source_thread_id="stable", target_thread_id="copy-one",
                        source_data_dir=str(scope(root)), target_data_dir=str(first))
                    # The raw copy publishes DELETE-mode SQLite. Admission must
                    # not try to switch this read-only inspection back to WAL.
                    S.ADAPTER.copy_thread(graph, entry_id="chosen", source_thread_id="copy-one", target_thread_id="copy-two",
                        source_data_dir=str(first), target_data_dir=str(second))
                    state = {**S.HARNESS.thread_state(second), "entryId": "chosen", "threadId": "copy-two", "resume": ANSWER}
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                    self.assertEqual(self.terminal(frames), expected[-1]["terminal"])
                    self.assertEqual(persisted(root), before)

    return RuntimeChildInterrupts, RuntimeChildOriginControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_runtime_child_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                native_oracle_rows = asyncio.run(native_oracle(root / "native-preflight.sqlite3"))
            if native_oracle_rows[0]["terminal"] != {"kind": "interrupt", "value": {"at": "leaf", "call": 0, "index": 1}}:
                raise RuntimeError("native_runtime_oracle_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-runtime-child-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child and independent pinned SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR runtime_child_fixture", flush=True)
        raise SystemExit(2)
