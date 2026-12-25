"""Cloud-only LangGraph update_state/time-travel edits with the pinned real SDK.

The existing resume envelope gains update-only edits on idle threads, optionally
with as_node/checkpoint_id. Editing executes no nodes. Identity requests emit a
checkpoint frame before a final updated-state frame; other requests emit only the
final. The next plain run continues the edit instead of injecting its input again.
A durable bridge intent binds markerless recovery to the edited base; unrelated
native SDK updates must retain plain input, including across restart/thread copy.
Selector-free update-only envelopes at a dynamic interrupt retain Command(update)
semantics. Real SQLite and the existing loopback child; no model/external network.
Not built TypeScript, Studio activation, concurrent execution, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import http.client
import json
import os
from pathlib import Path
import secrets
import sys
import _pg_reads as P
from unittest.mock import patch

SELECTION_SHA256 = "efb8f99bb162be5926405800934874cb4516f26d53148760e8c5c422e0db51ba"
IDENTITY_TRANSPORT_SHA256 = "2ba0552923ae501e25b7ba781c87739dc60b6e81725c7cc9d46035ba05c5291a"
S = IDENTITY_TRANSPORT = None
GRAPHS = {"chosen": "./selected.py:agent"}
NODES = ("first", "middle", "last")
UPDATE = {"total": 7, "steps": ["human-edit"], "note": "edited"}
PROMPT = {"question": "Approve?"}
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]
    note: str

def count(name):
    with Path(__file__).with_name(name + "-calls").open("a") as counter:
        counter.write("x")

def first(state):
    count("first")
    return {"total": 1, "steps": ["first"]}

def middle(state):
    count("middle")
    return {"total": 10, "steps": ["middle:" + state.get("note", "original")]}

def last(state):
    count("last")
    return {"total": 100, "steps": ["last:" + state.get("note", "original")]}

builder = StateGraph(State)
for name, node in (("first", first), ("middle", middle), ("last", last)):
    builder.add_node(name, node)
builder.add_edge(START, "first")
builder.add_edge("first", "middle")
builder.add_edge("middle", "last")
builder.add_edge("last", END)
agent = builder.compile()
'''
INTERRUPT_SOURCE = SOURCE[:SOURCE.index("builder = StateGraph(State)")] + '''
from langgraph.types import interrupt

def ask(state):
    answer = interrupt({"question": "Approve?"})
    count("ask")
    return {"total": 1, "steps": [answer]}

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''

REFUSED_SOURCE = SOURCE[:SOURCE.index("builder = StateGraph(State)")] + '''
from langgraph.types import interrupt

def ask1(state):
    count("ask1-before")
    answer = interrupt({"question": "First?"})
    count("ask1-after")
    return {"total": 1, "steps": [answer]}

def ask2(state):
    count("ask2-before")
    answer = interrupt({"question": "Second?"})
    count("ask2-after")
    return {"total": 1, "steps": [answer]}

builder = StateGraph(State)
for name, node in (("ask1", ask1), ("ask2", ask2), ("first", first)):
    builder.add_node(name, node)
    builder.add_edge(name, END)
builder.add_conditional_edges(START, lambda state: ["ask1", "ask2"] if state["total"] == 2 else "first")
agent = builder.compile()
'''
HIDDEN_SOURCE = REFUSED_SOURCE + '''
inner = StateGraph(State)
inner.add_node("ask1", ask1)
inner.add_edge(START, "ask1")
inner.add_edge("ask1", END)

def hidden(state):
    count("hidden")
    # Compiled inside the node: answering the persisted pause does not admit edits.
    return inner.compile().invoke(state)

outer = StateGraph(State)
outer.add_node("hidden", hidden)
outer.add_node("first", first)
outer.add_conditional_edges(START, lambda state: "hidden" if state["total"] == 2 else "first")
outer.add_edge("hidden", END)
outer.add_edge("first", END)
agent = outer.compile()
'''
REFUSED_COUNTS = (*NODES, "ask1-before", "ask1-after", "ask2-before", "ask2-after", "hidden")
PREFIX = SOURCE[:SOURCE.index("builder = StateGraph(State)")]
MULTI_COUNTS = ("left-before", "left-after", "right-before", "right-after")
# Two parallel root nodes pause together; neither is a subgraph, so every origin is proven by its own namespace.
MULTI_SOURCE = PREFIX + '''
from langgraph.types import interrupt

def left(state):
    count("left-before")
    answer = interrupt({"question": "Left?"})
    count("left-after")
    return {"total": 1, "steps": ["left:" + str(answer)]}

def right(state):
    count("right-before")
    answer = interrupt({"question": "Right?"})
    count("right-after")
    return {"total": 1, "steps": ["right:" + str(answer)]}

builder = StateGraph(State)
builder.add_node("left", left)
builder.add_node("right", right)
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
# A root pause beside a runtime-created child that holds two pauses itself: the child's origin is not provable.
UNPROVEN_SET_SOURCE = PREFIX + '''
from langgraph.types import interrupt

def right(state):
    answer = interrupt({"question": "Right?"})
    return {"total": 1, "steps": ["right:" + str(answer)]}

def one(state):
    return {"steps": ["one:" + str(interrupt({"question": "One?"}))]}

def two(state):
    return {"steps": ["two:" + str(interrupt({"question": "Two?"}))]}

inner = StateGraph(State)
inner.add_node("one", one)
inner.add_node("two", two)
inner.add_edge(START, "one")
inner.add_edge(START, "two")
inner.add_edge("one", END)
inner.add_edge("two", END)

def hidden(state):
    # Compiled inside the node: the runtime, not the graph, creates this child.
    return inner.compile().invoke(state)

builder = StateGraph(State)
builder.add_node("hidden", hidden)
builder.add_node("right", right)
builder.add_edge(START, "hidden")
builder.add_edge(START, "right")
builder.add_edge("hidden", END)
builder.add_edge("right", END)
agent = builder.compile()
'''


# The unproven set only appears while total == 2; any other total routes to `first`, so a later plain run ends idle
# and the OLD checkpoint keeps the set no head proof looks at.
UNPROVEN_COND_SOURCE = UNPROVEN_SET_SOURCE.replace(
    'builder.add_edge(START, "hidden")\nbuilder.add_edge(START, "right")\n',
    'builder.add_node("first", first)\nbuilder.add_edge("first", END)\n'
    'builder.add_conditional_edges(START, lambda state: ["hidden", "right"] if state["total"] == 2 else "first")\n')
assert UNPROVEN_COND_SOURCE != UNPROVEN_SET_SOURCE
# Declared subgraph holding two pauses of its own, beside nothing else.
SUBGRAPH_MULTI_SOURCE = PREFIX + '''
from langgraph.types import interrupt

def left(state):
    count("left-before")
    answer = interrupt({"question": "Left?"})
    count("left-after")
    return {"total": 1, "steps": ["left:" + str(answer)]}

def right(state):
    count("right-before")
    answer = interrupt({"question": "Right?"})
    count("right-after")
    return {"total": 1, "steps": ["right:" + str(answer)]}

inner = StateGraph(State)
inner.add_node("left", left)
inner.add_node("right", right)
inner.add_edge(START, "left")
inner.add_edge(START, "right")
inner.add_edge("left", END)
inner.add_edge("right", END)

builder = StateGraph(State)
builder.add_node("both", inner.compile())
builder.add_edge(START, "both")
builder.add_edge("both", END)
agent = builder.compile()
'''
# A root pause beside a declared subgraph pause.
MIXED_MULTI_SOURCE = SUBGRAPH_MULTI_SOURCE.replace(
    'builder.add_node("both", inner.compile())\nbuilder.add_edge(START, "both")\nbuilder.add_edge("both", END)\n',
    'def sub_left(state):\n    return {"steps": ["sub:" + str(interrupt({"question": "Left?"}))]}\n\n'
    'inner = StateGraph(State)\ninner.add_node("sub_left", sub_left)\ninner.add_edge(START, "sub_left")\ninner.add_edge("sub_left", END)\n'
    'builder.add_node("both", inner.compile())\nbuilder.add_node("right", right)\n'
    'builder.add_edge(START, "both")\nbuilder.add_edge(START, "right")\nbuilder.add_edge("both", END)\nbuilder.add_edge("right", END)\n')
assert MIXED_MULTI_SOURCE != SUBGRAPH_MULTI_SOURCE

def envelope(**fields):
    return {"__omega_command__": fields}


GO_ON = {}  # After an edit that leaves no next step an input is the thread's next one; an empty one ends the edit.


def request(runtime, *, resume=None, identity=False, thread="stable", given=None):
    body = {"runId": "state-edit-" + secrets.token_hex(12), "entryId": "chosen",
            "threadId": thread, "input": S.INPUT if given is None else given, "previous": None, "history": [],
            "resume": resume, "traceparent": "", "contentLane": True}
    if identity:
        body["checkpointIdentity"] = True
        # The frozen RuntimeChild reader predates checkpoint SSE events.
        status, frames = IDENTITY_TRANSPORT.run(runtime, body)
        for frame in frames:
            S.REGISTRY.validate_frame(frame)
        return status, frames
    return runtime.request("POST", "runs", body)


def counts(root, names=NODES):
    return {name: len((root / (name + "-calls")).read_text())
            if (root / (name + "-calls")).is_file() else 0 for name in names}


def scope(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread}))


async def persisted(root, thread="stable"):
    """All SDK checkpoints/pending writes plus exact adapter continuation markers."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    directory = scope(root, thread)
    async with (P.saver(directory / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(directory / "checkpoints.sqlite3"))) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": thread}})]
    markers = {name: (directory / name).read_bytes() if (directory / name).is_file() else None
               for name in ("state-edit.json", "state-edit-intent.json", "static-interrupt.json", "interrupt-refused.json")}
    return rows, markers


@contextlib.contextmanager
def as_deployment(root):
    """Postgres mode: run in-process adapter calls against the bridge child's deployment schema exactly as the child
    process configures it (persistence.configure on the child's own URI file); SQLite mode: no-op."""
    if not P.is_pg():
        yield
        return
    data = root.joinpath(".data").resolve()
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    uri_file = P._uri_file(data) or Path(S.HARNESS._postgres_uri_path(data))
    persistence = S.ADAPTER.persistence
    saved = dict(persistence._ACTIVE)
    persistence.configure({"OMEGA_BRIDGE_SERDE_RESTRICTED": "0", "OMEGA_BRIDGE_POSTGRES_URI_PATH": str(uri_file)}, data)
    try:
        yield
    finally:
        persistence._ACTIVE.update(saved)


async def history(root, thread="stable"):
    if not scope(root, thread).is_dir():
        return []  # Match the child's history endpoint for a pristine thread.
    graph = importlib.import_module("selected").agent
    with as_deployment(root):
        return await S.ADAPTER.native_history(graph, {"dataDir": str(scope(root, thread)),
            "entryId": "chosen", "threadId": thread, "runId": "history", "resume": None}, limit=100)


async def replay(root, checkpoint_id, *, resume=None):
    with as_deployment(root):
        events = S.ADAPTER.replay(importlib.import_module("selected").agent, S.INPUT,
            {"dataDir": str(scope(root)), "entryId": "chosen", "threadId": "stable",
             "runId": "state-edit-replay", "resume": resume, "contentLane": True},
            checkpoint_id=checkpoint_id)
        try:
            return [frame async for frame in events]
        finally:
            await events.aclose()


async def native_pending(root):
    """A native interrupted checkpoint without an adapter refusal marker."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    directory = scope(root)
    directory.mkdir(mode=0o700, parents=True)
    agent = importlib.import_module("selected").agent
    if P.is_pg():
        with as_deployment(root):  # provisions the deployment before any child exists
            async with S.ADAPTER._checkpointer(directory / "checkpoints.sqlite3", {"entryId": "chosen", "threadId": "stable", "runId": None}) as saver:
                graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
                output = await graph.ainvoke(S.INPUT, {"configurable": {"thread_id": "stable"}}, durability="sync")
        if not output.get("__interrupt__"):
            raise AssertionError("native_unsupported_interrupt_missing")
        return
    async with (P.saver(directory / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(directory / "checkpoints.sqlite3"))) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        output = await graph.ainvoke(S.INPUT, {"configurable": {"thread_id": "stable"}}, durability="sync")
        if not output.get("__interrupt__"):
            raise AssertionError("native_unsupported_interrupt_missing")


async def native_external_edit(root, *, inferred):
    """Edit the bridge's scoped SQLite via the native SDK, without adapter edits."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    agent = importlib.import_module("selected").agent
    async with (P.saver(scope(root) / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(scope(root) / "checkpoints.sqlite3"))) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        await graph.aupdate_state({"configurable": {"thread_id": "stable"}}, UPDATE,
                                 as_node=None if inferred else "first")


def native_graph(saver, calls, *, paused=False):
    """Independent graph: never imports the project graph or adapter."""
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt

    class State(S.OracleState):
        note: str

    builder = StateGraph(State)
    if paused:
        def ask(state):
            answer = interrupt(PROMPT)
            calls.append("ask")
            return {"total": 1, "steps": [answer]}
        builder.add_node("ask", ask)
        builder.add_edge(START, "ask")
        builder.add_edge("ask", END)
    else:
        def first(state):
            calls.append("first")
            return {"total": 1, "steps": ["first"]}

        def middle(state):
            calls.append("middle")
            return {"total": 10, "steps": ["middle:" + state.get("note", "original")]}

        def last(state):
            calls.append("last")
            return {"total": 100, "steps": ["last:" + state.get("note", "original")]}

        for name, node in (("first", first), ("middle", middle), ("last", last)):
            builder.add_node(name, node)
        builder.add_edge(START, "first")
        builder.add_edge("first", "middle")
        builder.add_edge("middle", "last")
        builder.add_edge("last", END)
    return builder.compile(checkpointer=saver)


def history_shape(rows):
    """Compare full checkpoint ancestry/values without equating independent SDK UUIDs."""
    identities = {row["checkpoint_id"]: index for index, row in enumerate(rows)}
    return [{**row, "checkpoint_id": identities[row["checkpoint_id"]],
             "parent_checkpoint_id": (identities[row["parent_checkpoint_id"]]
                                      if row["parent_checkpoint_id"] is not None else None)}
            for row in rows]


async def native_oracle(database, *, fork=False, inferred=False, fresh=False, replay_end=False, ordinary_input=False):
    """Use native updates/continuations, optionally replaying the historical END first."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    config = {"configurable": {"thread_id": "native-edit"}}
    calls, rows = [], []
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = native_graph(saver, calls)
        if not fresh:
            await graph.ainvoke(S.INPUT, config, durability="sync")
        initial = await graph.aget_state(config)
        snapshots = [snapshot async for snapshot in graph.aget_state_history(config)]
        selected = next(snapshot for snapshot in snapshots if snapshot.next == ("middle",)) if fork else initial
        base = selected.config if fork else config
        parent_id = selected.config["configurable"].get("checkpoint_id")
        rows.append({"values": initial.values, "next": list(initial.next),
                     "counts": {name: calls.count(name) for name in NODES}})
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = native_graph(saver, calls)
        edited_config = await graph.aupdate_state(base, UPDATE, as_node=None if inferred or fork else "first")
        edited = await graph.aget_state(edited_config)
        actual_parent = (edited.parent_config or {}).get("configurable", {}).get("checkpoint_id")
        if actual_parent != parent_id:
            raise RuntimeError("native_edit_parent_mismatch")
        rows.append({"values": edited.values, "next": list(edited.next),
                     "counts": {name: calls.count(name) for name in NODES}})
    continue_edit = True
    if replay_end:
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = native_graph(saver, calls)
            before = [snapshot async for snapshot in graph.aget_state_history(config)]
            output = await graph.ainvoke(None, initial.config, durability="sync")
            snapshots = [snapshot async for snapshot in graph.aget_state_history(config)]
            continue_edit = (snapshots[0].config["configurable"]["checkpoint_id"]
                             == edited.config["configurable"]["checkpoint_id"])
            rows.append({"values": output, "next": list(snapshots[0].next),
                         "counts": {name: calls.count(name) for name in NODES},
                         "head_is_edit": continue_edit, "history_added": len(snapshots) - len(before),
                         "history": [{"checkpoint_id": snapshot.config["configurable"]["checkpoint_id"],
                                      "parent_checkpoint_id": ((snapshot.parent_config or {})
                                          .get("configurable", {}).get("checkpoint_id")),
                                      "checkpoint_ns": snapshot.config["configurable"]["checkpoint_ns"],
                                      "next": list(snapshot.next), "values": snapshot.values}
                                     for snapshot in snapshots]})
    for value in (None if continue_edit and not ordinary_input else S.INPUT, S.INPUT):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = native_graph(saver, calls)
            await graph.ainvoke(value, config, durability="sync")
            snapshot = await graph.aget_state(config)
            rows.append({"values": snapshot.values, "next": list(snapshot.next),
                         "counts": {name: calls.count(name) for name in NODES}})
    return rows


async def native_resume_oracle(database, commands):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    rows, calls = [], []
    for value in (S.INPUT, *(Command(**fields) for fields in commands)):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = native_graph(saver, calls, paused=True)
            config = {"configurable": {"thread_id": "native-resume"}}
            await graph.ainvoke(value, config, durability="sync")
            snapshot = await graph.aget_state(config)
            pauses = [pause for task in snapshot.tasks for pause in task.interrupts]
            terminal = ({"kind": "interrupt", "value": pauses[0].value} if pauses else
                        {"kind": "final", "output": snapshot.values})
            rows.append({"terminal": terminal, "calls": len(calls)})
    return rows


async def native_multi_oracle(database, *, historical, as_node="left", source=MULTI_SOURCE):
    """Native update_state at several pauses, then the next plain continuation (no bridge, no adapter).

    The graph is the same synthetic source text the project runs, executed here with its own counter directory.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    directory = Path(database).parent / "native-multi-src"
    directory.mkdir(exist_ok=True)
    import types

    module = types.ModuleType("native_multi_src")  # a real module: LangGraph resolves the state's type hints through it
    module.__file__ = str(directory / "selected.py")
    sys.modules["native_multi_src"] = module
    try:
        exec(compile(source, "native_multi_src", "exec"), module.__dict__)
    finally:
        sys.modules.pop("native_multi_src", None)
    agent = module.agent

    def tally():
        return {name: len((directory / (name + "-calls")).read_text())
                if (directory / (name + "-calls")).is_file() else 0 for name in MULTI_COUNTS}

    def shape(rows):
        index = {row.config["configurable"]["checkpoint_id"]: place for place, row in enumerate(rows)}
        return [{"values": row.values, "next": list(row.next),
                 "parent": index.get((row.parent_config or {}).get("configurable", {}).get("checkpoint_id"))}
                for row in rows]

    config = {"configurable": {"thread_id": "native-multi"}}
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        await graph.ainvoke(S.INPUT, config, durability="sync")
        selected = await graph.aget_state(config)
        if historical:
            await graph.ainvoke(S.INPUT, config, durability="sync")
        await graph.aupdate_state(selected.config if historical else config, UPDATE, as_node=as_node)
        edited = await graph.aget_state(config)
        edit = {"values": edited.values, "next": list(edited.next), "counts": tally(),
                "history": shape([row async for row in graph.aget_state_history(config)])}
        await graph.ainvoke(None, config, durability="sync")
        final = await graph.aget_state(config)
        pauses = sorted((pause.value["question"] for task in final.tasks for pause in task.interrupts))
        terminal = ({"kind": "interrupt", "questions": pauses} if pauses else
                    {"kind": "final", "output": final.values})
        return [edit, {"terminal": terminal, "counts": tally()}]


def cases():
    class Checks(S.Assertions):
        def turn(self, runtime, root, expected, **options):
            status, frames = request(runtime, **options)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected["values"]})
            self.assertEqual(counts(root), expected["counts"])
            return frames

        def edit(self, runtime, root, fields, expected, *, identity=True, parent=None):
            before = asyncio.run(history(root))
            frames = self.turn(runtime, root, expected, resume=envelope(**fields), identity=identity)
            self.assertEqual([frame["kind"] for frame in frames],
                             ["checkpoint", "final"] if identity else ["final"])
            after = asyncio.run(history(root))
            self.assertEqual(len(after), len(before) + 1)
            self.assertEqual(after[0]["values"], expected["values"])
            self.assertEqual(after[0]["next"], expected["next"])
            self.assertEqual(after[0]["parent_checkpoint_id"], parent)
            self.assertEqual(after[1:], before)
            if identity:
                self.assertEqual(frames[0], {"kind": "checkpoint", "checkpointId": after[0]["checkpoint_id"],
                                             "next": expected["next"]})
            return after[0]

        def refused(self, runtime, root, value):
            before, before_counts = asyncio.run(persisted(root)), counts(root)
            status, frames = request(runtime, resume=value, identity=True)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
            self.assertEqual(len(frames), 1)
            self.assertEqual(asyncio.run(persisted(root)), before)
            self.assertEqual(counts(root), before_counts)

        def refused_interrupt_edit(self, runtime, root, value, names=REFUSED_COUNTS):
            before, before_counts = asyncio.run(persisted(root)), counts(root, names)
            status, frames = request(runtime, resume=value, identity=True)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
            self.assertEqual([frame["kind"] for frame in frames], ["error"])
            self.assertEqual(asyncio.run(persisted(root)), before)
            self.assertEqual(counts(root, names), before_counts)

        def multi_flow(self, *, historical=False, pinned=False, mode="same-child", as_node="left", source=None):
            """Edit at the two-pause checkpoint (the head, or an older one after fresh input), then one plain run."""
            source = MULTI_SOURCE if source is None else source
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_multi_oracle(root / "native.sqlite3", historical=historical,
                                                         as_node=as_node, source=source))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
                    selected = asyncio.run(history(root))[0]["checkpoint_id"]
                    if historical:
                        status, frames = request(runtime)
                        self.assertEqual(status, 200)
                        self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
                    fields = {"update": UPDATE} if as_node is None else {"update": UPDATE, "as_node": as_node}
                    if historical or pinned:
                        fields["checkpoint_id"] = selected
                    before = asyncio.run(history(root))
                    status, frames = request(runtime, resume=envelope(**fields), identity=True)
                    self.assertEqual(status, 200)
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                    self.assertEqual(frames[-1]["output"], oracle[0]["values"])
                    after = asyncio.run(history(root))
                    self.assertEqual(len(after), len(before) + 1)
                    self.assertEqual(after[0]["values"], oracle[0]["values"])
                    self.assertEqual(after[0]["next"], oracle[0]["next"])
                    self.assertEqual(frames[0], {"kind": "checkpoint", "checkpointId": after[0]["checkpoint_id"],
                                                 "next": oracle[0]["next"]})
                    ranks = {row["checkpoint_id"]: place for place, row in enumerate(after)}
                    self.assertEqual([{"values": row["values"], "next": list(row["next"]),
                                       "parent": ranks.get(row["parent_checkpoint_id"])} for row in after],
                                     oracle[0]["history"])
                    self.assertEqual(after[0]["parent_checkpoint_id"], selected)
                    self.assertEqual(after[1:], before)
                    self.assertEqual(counts(root, MULTI_COUNTS), oracle[0]["counts"])
                    if mode == "same-child":
                        self.multi_plain(runtime, root, oracle[1], left=oracle[0]["next"])
                if mode in ("same-child", "edit-only"):
                    return
                thread = "stable"
                if mode == "copy":
                    target = scope(root, "copy")
                    target.mkdir(mode=0o700, parents=True)
                    with as_deployment(root):
                        S.ADAPTER.copy_thread(importlib.import_module("selected").agent, entry_id="chosen",
                            source_thread_id="stable", target_thread_id="copy",
                            source_data_dir=str(scope(root)), target_data_dir=str(target))
                    thread = "copy"
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.multi_plain(restarted, root, oracle[1], thread=thread, left=oracle[0]["next"])

        def multi_plain(self, runtime, root, expected, thread="stable", left=()):
            status, frames = request(runtime, thread=thread, given=None if left else GO_ON)
            self.assertEqual(status, 200)
            terminal = self.terminal(frames, expected["terminal"]["kind"])
            if expected["terminal"]["kind"] == "final":
                self.assertEqual(terminal, expected["terminal"])
            else:
                self.assertEqual(sorted(item["value"]["question"] for item in terminal["value"]),
                                 expected["terminal"]["questions"])
            self.assertEqual(counts(root, MULTI_COUNTS), expected["counts"])

    class StateEdit(Checks):
        def test_c05_ambiguous_root_edit_requires_explicit_attribution(self):
            source = PREFIX + '''
builder = StateGraph(State)
for node in (first, middle):
    builder.add_node(node.__name__, node)
    builder.add_edge(START, node.__name__)
    builder.add_edge(node.__name__, END)
agent = builder.compile()
'''
            from langgraph.errors import InvalidUpdateError

            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime)
                self.assertEqual(status, 200)
                values = self.terminal(frames)["output"]
                self.assertEqual(counts(root), {"first": 1, "middle": 1, "last": 0})
                before = asyncio.run(history(root))[0]
                self.assertEqual(before["next"], [])
                update = {"note": "edited"}

                async def native_ambiguous_edit():
                    agent = importlib.import_module("selected").agent
                    async with P.checkpoint_saver(scope(root) / "checkpoints.sqlite3") as saver:
                        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
                        await graph.aupdate_state({"configurable": {"thread_id": "stable"}}, update)

                initial = asyncio.run(persisted(root))
                with self.assertRaisesRegex(InvalidUpdateError, "Ambiguous update"):
                    asyncio.run(native_ambiguous_edit())
                self.assertEqual(asyncio.run(persisted(root)), initial)
                self.refused(runtime, root, envelope(update=update))
                self.edit(runtime, root, {"update": update, "as_node": "first"},
                          {"values": {**values, **update}, "next": [], "counts": counts(root)},
                          parent=before["checkpoint_id"])

        def test_multi_edit_head_as_node_matches_native(self):
            # MULTI-EDIT-HEAD-AS-NODE-MATCHES-NATIVE: with and without checkpoint_id.
            for pinned in (False, True):
                self.multi_flow(pinned=pinned, mode="edit-only")

        def test_multi_edit_historical_matches_native(self):
            # MULTI-EDIT-HISTORICAL-MATCHES-NATIVE
            self.multi_flow(historical=True, mode="edit-only")

        def test_multi_edit_then_plain_run_matches_native(self):
            # MULTI-EDIT-THEN-PLAIN-RUN-MATCHES-NATIVE
            for historical in (False, True):
                self.multi_flow(historical=historical)

        def test_multi_edit_across_restart_and_copy(self):
            # MULTI-EDIT-ACROSS-RESTART-AND-COPY
            for mode in ("restart", "copy"):
                self.multi_flow(mode=mode)

        def test_multi_edit_pinned_no_as_node_matches_native(self):
            # MULTI-EDIT-PINNED-NO-AS-NODE-MATCHES-NATIVE: checkpoint_id alone selects the edit; both pauses stay
            # pending (next unchanged) and the next plain run asks them again, as native does.
            self.multi_flow(pinned=True, as_node=None)
            self.multi_flow(pinned=True, as_node=None, mode="restart")
            self.multi_flow(pinned=True, as_node=None, historical=True)

        def test_multi_edit_old_checkpoint_with_unproven_set_refused(self):
            # MULTI-EDIT-OLD-UNPROVEN-REFUSED: the head is idle; only the OLD checkpoint holds the set with an
            # unproven pause, so this reaches the selected-checkpoint proof in _edit_state, not the run path's head check.
            with S.project(UNPROVEN_COND_SOURCE, GRAPHS) as root:
                asyncio.run(native_pending(root))
                old = asyncio.run(history(root))[0]["checkpoint_id"]
                self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.terminal(frames)  # a plain run ends idle: the head is not the unproven set
                    self.assertNotEqual(asyncio.run(history(root))[0]["checkpoint_id"], old)
                    self.assertEqual(asyncio.run(history(root))[0]["next"], [])
                    for fields in ({"as_node": "right"}, {}, {"as_node": "right", "checkpoint_id": old},
                                   {"checkpoint_id": old}):
                        if "checkpoint_id" not in fields:
                            fields = {**fields, "checkpoint_id": old}
                        self.refused_interrupt_edit(runtime, root, envelope(update=UPDATE, **fields), ())

        def test_multi_edit_stale_interrupt_id_refused(self):
            # MULTI-EDIT-STALE-ID-REFUSED: native silently ignores an old interrupt id after the edit; the bridge
            # refuses, writes nothing and keeps the edit marker for the next plain run.
            with S.project(MULTI_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                oracle = asyncio.run(native_multi_oracle(root / "native.sqlite3", historical=False))
                status, frames = request(runtime)
                ids = [item["id"] for item in self.terminal(frames, "interrupt")["value"]]
                head = asyncio.run(history(root))[0]["checkpoint_id"]
                status, frames = request(runtime, resume=envelope(update=UPDATE, as_node="left", checkpoint_id=head),
                                         identity=True)
                self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                for value, code in (({"__omega_command__": {"resume_map": {ids[0]: "late"}}}, "invalid_resume_command"),
                                    ("late", "unsupported_resume")):
                    before, before_counts = asyncio.run(persisted(root)), counts(root, MULTI_COUNTS)
                    status, frames = request(runtime, resume=value)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], code)
                    self.assertEqual(asyncio.run(persisted(root)), before)
                    self.assertEqual(counts(root, MULTI_COUNTS), before_counts)
                    self.assertIsNotNone(before[1]["state-edit.json"])
                # The kept marker still gives the one plain continuation.
                self.multi_plain(runtime, root, oracle[1], left=oracle[0]["next"])

        def test_multi_edit_at_declared_subgraph_pauses_matches_native(self):
            # A declared subgraph holding two pauses of its own: every origin is proven, the edit is native update_state.
            self.multi_flow(source=SUBGRAPH_MULTI_SOURCE, as_node="both")

        def test_multi_edit_at_mixed_root_and_subgraph_pauses_matches_native(self):
            # A root pause beside a declared subgraph pause.
            self.multi_flow(source=MIXED_MULTI_SOURCE, as_node="right")

        def test_multi_continue_stays_refused(self):
            # CONTINUE-AT-MULTI-PAUSE-STAYS-REFUSED (guard)
            with S.project(MULTI_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime)
                self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
                head = asyncio.run(history(root))[0]["checkpoint_id"]
                self.refused_interrupt_edit(runtime, root, envelope(
                    update={"total": 7}, as_node="left", checkpoint_id=head, **{"continue": True}), MULTI_COUNTS)

        def test_multi_selector_free_update_stays_command(self):
            # SELECTOR-FREE-UPDATE-STAYS-COMMAND (guard): both pauses are kept, as native Command(update) does.
            with S.project(MULTI_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime)
                self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
                status, frames = request(runtime, resume=envelope(update=UPDATE))
                self.assertEqual(status, 200)
                self.assertEqual(sorted(item["value"]["question"] for item in self.terminal(frames, "interrupt")["value"]),
                                 ["Left?", "Right?"])

        def test_multi_refused_checkpoint_marker_stays_refused(self):
            # UNPROVEN-OR-REFUSED-SET-STAYS-REFUSED (guard), the interrupt-refused.json half.
            with S.project(MULTI_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime)
                self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
                head = asyncio.run(history(root))[0]["checkpoint_id"]
                (scope(root) / "interrupt-refused.json").write_text(json.dumps(["stable", head]))
                for fields in ({"as_node": "left"}, {"as_node": "left", "checkpoint_id": head}):
                    self.refused_interrupt_edit(runtime, root, envelope(update=UPDATE, **fields), MULTI_COUNTS)

        def test_set_with_one_unproven_pause_stays_refused(self):
            # UNPROVEN-OR-REFUSED-SET-STAYS-REFUSED (guard), the unproven-origin half: a runtime child holding
            # two pauses cannot be proven, so the whole set, root pause included, is refused and nothing is written.
            with S.project(UNPROVEN_SET_SOURCE, GRAPHS) as root:
                asyncio.run(native_pending(root))
                self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])
                head = asyncio.run(history(root))[0]["checkpoint_id"]
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for fields in ({"as_node": "right"}, {"as_node": "right", "checkpoint_id": head}):
                        self.refused_interrupt_edit(runtime, root, envelope(update=UPDATE, **fields), ())

        def test_single_pause_edit_with_as_node_unchanged(self):
            # SINGLE-PAUSE-EDIT-UNCHANGED (guard): one origin-proven pause is edited like native.
            with S.project(INTERRUPT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime)
                self.assertEqual(self.terminal(frames, "interrupt")["value"], PROMPT)
                before = asyncio.run(history(root))
                status, frames = request(runtime, resume=envelope(update=UPDATE, as_node="ask"), identity=True)
                self.assertEqual(status, 200)
                self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                after = asyncio.run(history(root))
                self.assertEqual(len(after), len(before) + 1)
                self.assertEqual(after[0]["parent_checkpoint_id"], before[0]["checkpoint_id"])
                self.assertEqual(after[0]["next"], [])

        def accepted_multi_edit(self, runtime, root, checkpoint_id, node):
            before = asyncio.run(history(root))
            status, frames = request(runtime, resume=envelope(update=UPDATE, as_node=node, checkpoint_id=checkpoint_id),
                                     identity=True)
            self.assertEqual(status, 200)
            self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
            after = asyncio.run(history(root))
            self.assertEqual(len(after), len(before) + 1)
            self.assertEqual(after[0]["parent_checkpoint_id"], checkpoint_id)
            self.assertEqual(after[1:], before)

        def test_edit_at_two_proven_root_pauses_is_accepted_across_restart(self):
            # Formerly test_refused_root_edits_are_atomic_across_restart.
            # FLIPPED (multi-interrupt state edit): was "an edit at two origin-proven root pauses is refused with
            # unsupported_interrupt"; both pauses are proven, as listing them requires, so the edit is the native
            # update_state. Atomic refusals that remain: test_multi_continue_stays_refused,
            # test_multi_refused_checkpoint_marker_stays_refused, test_set_with_one_unproven_pause_stays_refused.
            with S.project(REFUSED_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
                    checkpoint_id = asyncio.run(history(root))[0]["checkpoint_id"]
                    self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])
                    self.accepted_multi_edit(runtime, root, checkpoint_id, "ask1")
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted)  # One plain run continues the edited head.
                    self.assertEqual(status, 200)
                    self.terminal(frames)

        def test_hidden_subgraph_pause_takes_edits_instead_of_refusing(self):
            # FLIPPED (compose-3 slice 3): a runtime-created child pause is proven, so an edit at it is the
            # native update_state, not an unsupported_interrupt refusal. Oracle equality: test_langgraph_runtime_child_native R2.
            with S.project(HIDDEN_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "First?"})
                    checkpoint_id = asyncio.run(history(root))[0]["checkpoint_id"]
                    status, frames = request(runtime, identity=True,
                                             resume=envelope(update=UPDATE, as_node="hidden", checkpoint_id=checkpoint_id))
                    self.assertEqual(status, 200)
                    self.assertNotEqual(frames[-1].get("code"), "unsupported_interrupt", frames)

        def test_native_two_pause_checkpoint_without_marker_takes_the_edit(self):
            # Formerly test_unsupported_selected_checkpoint_without_marker_is_not_edited.
            # FLIPPED (multi-interrupt state edit): a native pause with no refusal marker and two origin-proven
            # root pauses takes the edit, at the head and, after fresh input, at the older selected checkpoint.
            with S.project(REFUSED_SOURCE, GRAPHS) as root:
                asyncio.run(native_pending(root))
                self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])
                checkpoint_id = asyncio.run(history(root))[0]["checkpoint_id"]
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.accepted_multi_edit(runtime, root, checkpoint_id, "ask1")
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                    self.accepted_multi_edit(runtime, root, checkpoint_id, "ask1")

        def test_edit_latest_then_plain_run_continues_new_head(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.turn(runtime, root, oracle[0])
                parent = asyncio.run(history(root))[0]["checkpoint_id"]
                self.edit(runtime, root, {"update": UPDATE, "as_node": "first"}, oracle[1], parent=parent)
                self.turn(runtime, root, oracle[2])
                self.turn(runtime, root, oracle[3])  # Continuation is consumed once, not a permanent input override.

        def test_native_update_preserves_plain_input_across_restart_and_copy(self):
            for inferred in (False, True):
                for mode in ("same-child", "restart", "copy"):
                    with S.project(SOURCE, GRAPHS) as root:
                        oracle = asyncio.run(native_oracle(root / "native.sqlite3",
                            inferred=inferred, ordinary_input=True))
                        self.assertEqual(oracle[2]["values"]["total"], 233)
                        with S.child(root) as runtime:
                            self.ready(runtime, ["chosen"])
                            self.turn(runtime, root, oracle[0])
                            completed = asyncio.run(history(root))[0]["checkpoint_id"]
                            asyncio.run(native_external_edit(root, inferred=inferred))
                            edited = asyncio.run(history(root))[0]
                            self.assertEqual(edited["parent_checkpoint_id"], completed)
                            self.assertEqual(edited["values"], oracle[1]["values"])
                            self.assertEqual(counts(root), oracle[1]["counts"])
                            saved, markers = asyncio.run(persisted(root))
                            self.assertEqual(saved[0].metadata["source"], "update")
                            self.assertIsNone(markers["state-edit.json"])
                            self.assertIsNone(markers["state-edit-intent.json"])
                            if mode == "same-child":
                                self.turn(runtime, root, oracle[2])
                                self.turn(runtime, root, oracle[3])
                        if mode == "same-child":
                            continue
                        before = asyncio.run(persisted(root))
                        thread = "stable"
                        if mode == "copy":
                            target = scope(root, "copy")
                            target.mkdir(mode=0o700, parents=True)
                            with as_deployment(root):
                                S.ADAPTER.copy_thread(importlib.import_module("selected").agent, entry_id="chosen",
                                    source_thread_id="stable", target_thread_id="copy",
                                    source_data_dir=str(scope(root)), target_data_dir=str(target))
                            self.assertEqual(asyncio.run(persisted(root)), before)
                            self.assertFalse((target / "state-edit-intent.json").exists())
                            thread = "copy"
                        with S.child(root) as restarted:
                            self.ready(restarted, ["chosen"])
                            self.turn(restarted, root, oracle[2], thread=thread)
                            self.turn(restarted, root, oracle[3], thread=thread)
                            if mode == "copy":
                                self.assertEqual(asyncio.run(persisted(root)), before)

        def test_failed_edit_does_not_adopt_a_native_update_on_its_base(self):
            # A native update U already sits on base B; a bridge edit selecting B then fails in
            # the reducer before any commit. Its intent must not make U look bridge-owned.
            for mode in ("same-child", "restart", "copy"):
                with S.project(SOURCE, GRAPHS) as root:
                    oracle = asyncio.run(native_oracle(root / "native.sqlite3", inferred=True, ordinary_input=True))
                    self.assertEqual(oracle[2]["values"]["total"], 233)
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        self.turn(runtime, root, oracle[0])
                        completed = asyncio.run(history(root))[0]["checkpoint_id"]
                        asyncio.run(native_external_edit(root, inferred=True))
                        self.refused(runtime, root, envelope(update={"total": "bad"}, as_node="first",
                                                             checkpoint_id=completed))
                        self.assertIsNone(asyncio.run(persisted(root))[1]["state-edit-intent.json"])
                        if mode == "same-child":
                            self.turn(runtime, root, oracle[2])
                            self.turn(runtime, root, oracle[3])
                    if mode == "same-child":
                        continue
                    thread = "stable"
                    if mode == "copy":
                        target = scope(root, "copy")
                        target.mkdir(mode=0o700, parents=True)
                        with as_deployment(root):
                            S.ADAPTER.copy_thread(importlib.import_module("selected").agent, entry_id="chosen",
                                source_thread_id="stable", target_thread_id="copy",
                                source_data_dir=str(scope(root)), target_data_dir=str(target))
                        self.assertFalse((target / "state-edit-intent.json").exists())
                        thread = "copy"
                    with S.child(root) as restarted:
                        self.ready(restarted, ["chosen"])
                        self.turn(restarted, root, oracle[2], thread=thread)
                        self.turn(restarted, root, oracle[3], thread=thread)

        def test_c127_markerless_recovery_adopts_an_update_on_the_exact_base(self):
            from langgraph.checkpoint.base import CheckpointTuple, empty_checkpoint
            from langgraph.checkpoint.memory import InMemorySaver

            # This shape is indistinguishable from a bridge update even if it came from
            # another writer after a precommit crash. No writer or crash harness is needed.
            def config(checkpoint_id):
                return {"configurable": {"thread_id": "stable", "checkpoint_ns": "", "checkpoint_id": checkpoint_id}}

            saved = CheckpointTuple(config("updated"), empty_checkpoint(), {"source": "update"}, config("base"), [])
            saver = InMemorySaver()

            async def get_tuple(_config):
                return saved

            @contextlib.asynccontextmanager
            async def checkpointer(_database, _thread_state):
                yield saver

            observed_inputs = []

            async def stream(_graph, value, **_options):
                observed_inputs.append(value)
                yield (), "values", {"streamed": True}

            async def run(agent, directory, given):
                events = S.ADAPTER.run(agent, given, {"dataDir": str(directory), "entryId": "chosen",
                    "threadId": "stable", "runId": "markerless-recovery", "contentLane": True, "resume": None})
                try:
                    return [frame async for frame in events]
                finally:
                    await events.aclose()

            with S.project(SOURCE, GRAPHS) as root:
                agent = importlib.import_module("selected").agent
                with patch.object(saver, "aget_tuple", get_tuple), patch.object(S.ADAPTER, "_checkpointer", checkpointer), \
                        patch.object(type(agent), "astream", stream):
                    # The thread has ended: an input is its next one, and only an empty one goes on with the edit.
                    for label, intent_base, given, expected in (("matching", "base", GO_ON, None),
                                                                ("matching, with an input", "base", S.INPUT, S.INPUT),
                                                                ("different base", "earlier-base", S.INPUT, S.INPUT),
                                                                ("no intent", None, S.INPUT, S.INPUT)):
                        directory = root / label
                        directory.mkdir()
                        if intent_base is not None:
                            (directory / "state-edit-intent.json").write_text(json.dumps(["stable", intent_base, "a" * 32]))
                        frames = asyncio.run(run(agent, directory, given))
                        self.assertEqual(frames, [{"kind": "final", "output": {"streamed": True}}])
                        self.assertEqual(observed_inputs, [expected], label)
                        observed_inputs.clear()

        def test_committed_edit_recovers_once_after_child_crash_before_marker(self):
            # Cover both pending nodes (120 -> 230) and native None at END,
            # which may leave the update head unchanged and needs a tombstone.
            for inferred in (False, True):
                with S.project(SOURCE, GRAPHS) as root:
                    oracle = asyncio.run(native_oracle(root / "native.sqlite3", inferred=inferred))
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        self.turn(runtime, root, oracle[0])
                    before = asyncio.run(history(root))
                    child_env = S.HARNESS.child_env

                    def crash_env(*args):
                        return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_CRASH_AFTER_STATE_EDIT_COMMIT": "1"}

                    # The frozen child deliberately filters ambient environment;
                    # inject only this test switch, never alter its product files.
                    with patch.object(S.HARNESS, "child_env", side_effect=crash_env), S.child(root) as crashing:
                        self.ready(crashing, ["chosen"])
                        fields = {"update": UPDATE, **({} if inferred else {"as_node": "first"})}
                        try:
                            status, frames = request(crashing, resume=envelope(**fields))
                        except (OSError, http.client.HTTPException):
                            pass  # The hard exit can precede the SSE headers or truncate its body.
                        else:
                            self.assertEqual(status, 200)
                            self.assertEqual(frames, [])  # No marker or terminal was published.
                        self.assertEqual(crashing.process.wait(timeout=5), 97)
                    after = asyncio.run(history(root))
                    self.assertEqual(after[1:], before)
                    self.assertEqual(after[0]["parent_checkpoint_id"], before[0]["checkpoint_id"])
                    self.assertEqual(after[0]["values"], oracle[1]["values"])
                    self.assertEqual(after[0]["next"], oracle[1]["next"])
                    self.assertEqual(counts(root), oracle[1]["counts"])
                    saved, markers = asyncio.run(persisted(root))
                    self.assertEqual(saved[0].metadata["source"], "update")
                    self.assertIsNone(markers["state-edit.json"])
                    intent = json.loads(markers["state-edit-intent.json"])
                    self.assertEqual(intent[:2], ["stable", before[0]["checkpoint_id"]])
                    self.assertRegex(intent[2], r"^[0-9a-f]{32}$")
                    with S.child(root) as restarted:
                        self.ready(restarted, ["chosen"])
                        self.turn(restarted, root, oracle[2], given=GO_ON if inferred else None)
                        self.assertEqual(oracle[2]["values"]["total"], 120 if inferred else 230)
                    if inferred:
                        # Copy must preserve consumption when None created no new root.
                        consumed = ["stable", after[0]["checkpoint_id"], "consumed"]
                        self.assertEqual(json.loads((scope(root) / "state-edit.json").read_text()), consumed)
                        target = scope(root, "copy")
                        target.mkdir(mode=0o700, parents=True)
                        with as_deployment(root):
                            S.ADAPTER.copy_thread(importlib.import_module("selected").agent, entry_id="chosen",
                                source_thread_id="stable", target_thread_id="copy",
                                source_data_dir=str(scope(root)), target_data_dir=str(target))
                        self.assertEqual(json.loads((target / "state-edit.json").read_text()),
                                         ["copy", *consumed[1:]])
                        self.assertEqual(json.loads((target / "state-edit-intent.json").read_text()),
                                         ["copy", *intent[1:]])
                    with S.child(root) as restarted_again:
                        self.ready(restarted_again, ["chosen"])
                        self.turn(restarted_again, root, oracle[3])  # New input is no longer suppressed.
                        if inferred:
                            shifted = {**oracle[3], "counts": {
                                name: count + 1 for name, count in oracle[3]["counts"].items()}}
                            self.turn(restarted_again, root, shifted, thread="copy")

        def test_edited_thread_copy_preserves_one_plain_continuation(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.turn(runtime, root, oracle[0])
                parent = asyncio.run(history(root))[0]["checkpoint_id"]
                self.edit(runtime, root, {"update": UPDATE, "as_node": "first"}, oracle[1], parent=parent)
                before = asyncio.run(persisted(root))
                target = scope(root, "copy")
                target.mkdir(mode=0o700, parents=True)
                # This fixture owns both idle scopes; no concurrent requests race the native copy hook.
                with as_deployment(root):
                    S.ADAPTER.copy_thread(importlib.import_module("selected").agent, entry_id="chosen",
                        source_thread_id="stable", target_thread_id="copy",
                        source_data_dir=str(scope(root)), target_data_dir=str(target))
                self.assertEqual(asyncio.run(persisted(root)), before)
                self.turn(runtime, root, oracle[2], thread="copy")
                self.assertEqual(asyncio.run(persisted(root)), before)

        def test_edit_replay_copy_consumes_marker_and_accepts_normal_input(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                with S.child(root) as runtime:
                    self.turn(runtime, root, oracle[0])
                    parent = asyncio.run(history(root))[0]["checkpoint_id"]
                    edited = self.edit(runtime, root, {"update": UPDATE, "as_node": "first"},
                                       oracle[1], parent=parent)
                frames = asyncio.run(replay(root, edited["checkpoint_id"]))
                self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle[2]["values"]})
                self.assertEqual(counts(root), oracle[2]["counts"])
                self.assertFalse((scope(root) / "state-edit.json").exists())
                after = asyncio.run(history(root))
                self.assertNotEqual(after[0]["checkpoint_id"], edited["checkpoint_id"])
                self.assertEqual(after[0]["values"], oracle[2]["values"])
                self.assertEqual(after[0]["next"], [])
                before = asyncio.run(persisted(root))
                source_bytes = {path.name: S.digest(path) for path in scope(root).iterdir() if path.is_file()}
                target = scope(root, "copy")
                target.mkdir(mode=0o700, parents=True)
                with as_deployment(root):
                    S.ADAPTER.copy_thread(importlib.import_module("selected").agent, entry_id="chosen",
                        source_thread_id="stable", target_thread_id="copy",
                        source_data_dir=str(scope(root)), target_data_dir=str(target))
                self.assertEqual({path.name: S.digest(path) for path in scope(root).iterdir() if path.is_file()},
                                 source_bytes)
                self.assertEqual(asyncio.run(history(root, "copy")), after)
                self.assertFalse((target / "state-edit.json").exists())
                self.assertEqual(counts(root), oracle[2]["counts"])
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.turn(restarted, root, oracle[3], thread="copy")
                    self.assertEqual(asyncio.run(persisted(root)), before)
                    shifted = {**oracle[3], "counts": {name: count + 1 for name, count in oracle[3]["counts"].items()}}
                    self.turn(restarted, root, shifted)

        def test_historical_end_replay_matches_native_before_next_plain_run(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", replay_end=True))
                with S.child(root) as runtime:
                    self.turn(runtime, root, oracle[0])
                    completed = asyncio.run(history(root))[0]
                    self.assertEqual(completed["next"], [])
                    edited = self.edit(runtime, root, {"update": UPDATE, "as_node": "first"},
                                       oracle[1], parent=completed["checkpoint_id"])
                    self.assertEqual(edited["next"], ["middle"])
                before_history = asyncio.run(history(root))
                before, before_counts = asyncio.run(persisted(root)), counts(root)
                self.assertEqual(json.loads(before[1]["state-edit.json"]), ["stable", edited["checkpoint_id"]])
                frames = asyncio.run(replay(root, completed["checkpoint_id"]))
                self.assertEqual(frames, [{"kind": "final", "output": oracle[0]["values"]}])
                self.assertEqual(frames, [{"kind": "final", "output": oracle[2]["values"]}])
                # Derive END replay's persisted effects from the native oracle, not an assumed no-op.
                after_history = asyncio.run(history(root))
                added = oracle[2]["history_added"]
                self.assertEqual(history_shape(after_history), history_shape(oracle[2]["history"]))
                self.assertEqual(after_history[added:], before_history)
                self.assertEqual(next(row for row in after_history if row["checkpoint_id"] == edited["checkpoint_id"]),
                                 edited)
                after = asyncio.run(persisted(root))
                expected_markers = dict(before[1])
                if not oracle[2]["head_is_edit"]:
                    expected_markers["state-edit.json"] = None
                    expected_markers["state-edit-intent.json"] = None
                self.assertEqual((after[0][added:], after[1]), (before[0], expected_markers))
                self.assertEqual(len(after[0]), len(before[0]) + added)
                self.assertEqual(counts(root), before_counts)
                self.assertEqual(counts(root), oracle[2]["counts"])
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.turn(restarted, root, oracle[3])
                    self.assertFalse((scope(root) / "state-edit.json").exists())
                    self.turn(restarted, root, oracle[4])  # Later input is injected normally.

        def test_rejected_replay_preserves_edit_for_plain_continuation(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.turn(runtime, root, oracle[0])
                parent = asyncio.run(history(root))[0]["checkpoint_id"]
                edited = self.edit(runtime, root, {"update": UPDATE, "as_node": "first"}, oracle[1], parent=parent)
                before, before_counts = asyncio.run(persisted(root)), counts(root)
                with self.assertRaises(ValueError):
                    asyncio.run(replay(root, "not-an-sdk-checkpoint"))
                self.assertEqual(asyncio.run(persisted(root)), before)
                frames = asyncio.run(replay(root, edited["checkpoint_id"], resume="not-a-replay"))
                self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                self.assertEqual(asyncio.run(persisted(root)), before)
                self.assertEqual(counts(root), before_counts)
                self.turn(runtime, root, oracle[2])
                self.turn(runtime, root, oracle[3])

        def test_inferred_latest_edit_returns_values_without_identity(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", inferred=True))
                self.turn(runtime, root, oracle[0])
                parent = asyncio.run(history(root))[0]["checkpoint_id"]
                self.edit(runtime, root, {"update": UPDATE}, oracle[1], identity=False, parent=parent)
                self.assertEqual(oracle[1]["next"], [])
                self.turn(runtime, root, oracle[2], given=GO_ON)
                self.turn(runtime, root, oracle[3])

        def test_fork_middle_checkpoint_preserves_parent_and_continues_after_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", fork=True))
                with S.child(root) as runtime:
                    self.turn(runtime, root, oracle[0])
                    before = asyncio.run(history(root))
                    middle = next(row for row in before if row["next"] == ["middle"])
                    self.assertNotEqual(middle["checkpoint_id"], before[0]["checkpoint_id"])
                    edited = self.edit(runtime, root, {"update": UPDATE, "checkpoint_id": middle["checkpoint_id"]},
                                       oracle[1], parent=middle["checkpoint_id"])
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(asyncio.run(history(root))[0], edited)
                    self.turn(restarted, root, oracle[2])
                    after = asyncio.run(history(root))
                    self.assertTrue(any(row["parent_checkpoint_id"] == edited["checkpoint_id"] for row in after))
                    self.assertTrue(all(row in after for row in before))
                    self.turn(restarted, root, oracle[3])

        def test_fresh_thread_edit_with_as_node_matches_native(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", fresh=True))
                self.edit(runtime, root, {"update": UPDATE, "as_node": "first"}, oracle[1])
                self.turn(runtime, root, oracle[2])

        def test_unknown_keys_nodes_and_malformed_edits_refused_atomically(self):
            bad = [
                envelope(update={**UPDATE, "unknown": 1}),
                *(envelope(update={**UPDATE, key: True}) for key in
                  ("__start__", "__interrupt__", "branch:to:middle", "middle")),
                *(envelope(update=UPDATE, as_node=node) for node in ("__start__", "__end__", "", None, 1, [])),
                *(envelope(update=UPDATE, checkpoint_id=value) for value in ("", None, 1, [])),
                envelope(update=[]), envelope(update=None), envelope(update=UPDATE, unknown=True),
                envelope(update=UPDATE, graph="__parent__"),
                {**envelope(update=UPDATE), "extra": True},
            ]
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.turn(runtime, root, oracle[0])
                for value in bad:
                    self.refused(runtime, root, value)
                parent = asyncio.run(history(root))[0]["checkpoint_id"]
                self.edit(runtime, root, {"update": UPDATE, "as_node": "first"}, oracle[1], parent=parent)
                self.turn(runtime, root, oracle[2])

        def test_foreign_and_missing_checkpoint_ids_preserve_edited_head(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                with S.child(root) as runtime:
                    self.turn(runtime, root, oracle[0])
                    status, frames = request(runtime, thread="other")
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                    foreign = asyncio.run(history(root, "other"))[0]["checkpoint_id"]
                    other_before = asyncio.run(persisted(root, "other"))
                    # Counters are shared by this fixture's two threads; compare the delta explicitly.
                    shifted = [{**row, "counts": {name: count + 1 for name, count in row["counts"].items()}}
                               for row in oracle]
                    parent = asyncio.run(history(root))[0]["checkpoint_id"]
                    self.edit(runtime, root, {"update": UPDATE, "as_node": "first"}, shifted[1], parent=parent)
                    for checkpoint_id in (foreign, "not-an-sdk-checkpoint"):
                        self.refused(runtime, root, envelope(update=UPDATE, as_node="first", checkpoint_id=checkpoint_id))
                        self.assertEqual(asyncio.run(persisted(root, "other")), other_before)
                with S.child(root) as restarted:
                    self.turn(restarted, root, shifted[2])

    class StateEditControls(S.Assertions):
        def exercise(self, commands, *, plain=False):
            with S.project(INTERRUPT_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_resume_oracle(root / "native.sqlite3", commands))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    values = [None] + [fields["resume"] if plain else envelope(**fields) for fields in commands]
                    for value, row in zip(values, oracle, strict=True):
                        status, frames = request(runtime, resume=value)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, row["terminal"]["kind"]), row["terminal"])
                        self.assertEqual(counts(root, ("ask",)), {"ask": row["calls"]})
                return oracle

        def test_resume_update_envelope_unchanged(self):
            rows = self.exercise([{"resume": "approved", "update": UPDATE}])
            self.assertEqual(rows[-1]["terminal"]["output"]["total"], 10)

        def test_pending_update_only_command_unchanged(self):
            rows = self.exercise([{"update": UPDATE}, {"resume": "approved"}])
            self.assertEqual(rows[1]["terminal"], {"kind": "interrupt", "value": PROMPT})
            self.assertEqual(rows[1]["calls"], 0)
            self.assertEqual(rows[-1]["terminal"]["output"]["total"], 10)

        def test_plain_resume_values_unchanged(self):
            for answer in ("approved", False, 0, {"update": {"total": 999}, "as_node": "ordinary-answer"}):
                rows = self.exercise([{"resume": answer}], plain=True)
                self.assertEqual(rows[-1]["terminal"]["output"]["total"], 3)

    return StateEdit, StateEditControls


def main():
    global S, IDENTITY_TRANSPORT
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_state_edit_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            identity_transport = Path(args.fixture) / "tests/test_checkpoint_identity_transport.py"
            if S.digest(identity_transport) != IDENTITY_TRANSPORT_SHA256:
                raise RuntimeError("checkpoint_transport_helper_binding_failed")
            identity_spec = importlib.util.spec_from_file_location("_state_edit_identity_transport", identity_transport)
            IDENTITY_TRANSPORT = importlib.util.module_from_spec(identity_spec)
            identity_spec.loader.exec_module(IDENTITY_TRANSPORT)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                for name, options in (("latest", {}), ("inferred", {"inferred": True}),
                                      ("fork", {"fork": True}), ("fresh", {"fresh": True}),
                                      ("historical_end_replay", {"replay_end": True}),
                                      ("native_update_plain", {"inferred": True, "ordinary_input": True})):
                    native_rows[name] = asyncio.run(native_oracle(root / (name + ".sqlite3"), **options))
                native_rows["resume"] = asyncio.run(native_resume_oracle(
                    root / "resume.sqlite3", [{"update": UPDATE}, {"resume": "approved"}]))
            if (native_rows["latest"][2]["values"]["total"] != 230
                    or native_rows["fork"][2]["values"]["total"] != 120
                    or native_rows["inferred"][2]["values"]["total"] != 120
                    or native_rows["fresh"][2]["values"]["total"] != 117
                    or native_rows["native_update_plain"][2]["values"]["total"] != 233
                    or native_rows["resume"][-1]["terminal"]["output"]["total"] != 10):
                raise RuntimeError("native_state_edit_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-state-edit-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "checkpoint_transport_helper_sha256": IDENTITY_TRANSPORT_SHA256,
              "native_state_edit_oracle": native_rows,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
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
        print("SETUP_ERROR state_edit_fixture", flush=True)
        raise SystemExit(2)
