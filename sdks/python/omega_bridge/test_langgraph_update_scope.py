"""update_state scope for Python LangGraph bridge entries, against a native oracle.

Covers an edit on a subgraph checkpoint namespace (envelope field checkpoint_ns, as_node inside the
subgraph), a root edit on a graph compiled with interrupt_before, and the update on a graph that
brings its own checkpointer (replaced by the bridge store). Every success case compares with native LangGraph on an independent graph.
Real SQLite and the existing loopback child; no model/external network.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import _pg_reads as P

SELECTION_SHA256 = "c1895894372b4f77b87caddfea5024e961a4592430e6d3c22fe5593cb30a2424"
IDENTITY_TRANSPORT_SHA256 = "2ba0552923ae501e25b7ba781c87739dc60b6e81725c7cc9d46035ba05c5291a"
S = IDENTITY_TRANSPORT = None
GRAPHS = {"chosen": "./selected.py:agent"}
HEAD = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]
    note: str

def sa(state):
    return {"steps": ["sa"]}

def sb(state):
    answer = interrupt({"question": "Inner?"})
    return {"steps": ["sb:" + str(answer) + ":" + state.get("note", "none")]}

def last(state):
    return {"steps": ["last"]}

inner = StateGraph(State)
inner.add_node("sa", sa)
inner.add_node("sb", sb)
inner.add_edge(START, "sa")
inner.add_edge("sa", "sb")
inner.add_edge("sb", END)
'''
SUBGRAPH_SOURCE = HEAD + '''
outer = StateGraph(State)
outer.add_node("sub", inner.compile())
outer.add_node("last", last)
outer.add_edge(START, "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
FLAT = '''
def first(state):
    return {"total": 1, "steps": ["first"]}

def middle(state):
    return {"total": 10, "steps": ["middle:" + state.get("note", "original")]}

flat = StateGraph(State)
flat.add_node("first", first)
flat.add_node("middle", middle)
flat.add_edge(START, "first")
flat.add_edge("first", "middle")
flat.add_edge("middle", END)
'''
BREAKPOINT_SOURCE = HEAD + FLAT + "agent = flat.compile(interrupt_before=['middle'])\n"
OWN_SAVER_SOURCE = HEAD + FLAT + '''
from langgraph.checkpoint.memory import InMemorySaver
agent = flat.compile(checkpointer=InMemorySaver())
'''
NESTED_SOURCE = HEAD + '''
middle_graph = StateGraph(State)
middle_graph.add_node("mid", inner.compile())
middle_graph.add_edge(START, "mid")
middle_graph.add_edge("mid", END)
outer = StateGraph(State)
outer.add_node("sub", middle_graph.compile())
outer.add_node("last", last)
outer.add_edge(START, "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
SIBLING_SOURCE = HEAD + '''
def other_pause(state):
    answer = interrupt({"question": "Sibling?"})
    return {"steps": ["other:" + str(answer)]}

# The sibling pauses inside a graph the node invokes through a dict, which the SDK cannot discover as a
# subgraph: a runtime-created child, so the bridge cannot prove its origin beside another pause.
hidden = StateGraph(State)
hidden.add_node("other_pause", other_pause)
hidden.add_edge(START, "other_pause")
hidden.add_edge("other_pause", END)
hidden_graphs = {"graph": hidden.compile()}

async def other(state):
    return await hidden_graphs["graph"].ainvoke(state)

outer = StateGraph(State)
outer.add_node("sub", inner.compile())
outer.add_node("other", other)
outer.add_node("last", last)
outer.add_edge(START, "sub")
outer.add_edge(START, "other")
outer.add_edge("sub", "last")
outer.add_edge("other", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
# A node that interrupts twice: a resume from an edited head pauses again with that head as its newest checkpoint.
TWICE_SOURCE = SUBGRAPH_SOURCE.replace('''    answer = interrupt({"question": "Inner?"})
    return {"steps": ["sb:" + str(answer) + ":" + state.get("note", "none")]}''', '''    first = interrupt({"question": "Inner1?"})
    second = interrupt({"question": "Inner2?"})
    return {"steps": ["sb:" + str(first) + ":" + str(second) + ":" + state.get("note", "none")]}''')
assert TWICE_SOURCE != SUBGRAPH_SOURCE
ASKING = HEAD.split("inner = StateGraph")[0]
WRAPPED = '''
outer = StateGraph(State)
outer.add_node("sub", inner.compile())
outer.add_edge(START, "sub")
outer.add_edge("sub", END)
agent = outer.compile()
'''
# The edited value sends the subgraph to another node, which asks something else.
ROUTED_SOURCE = ASKING + '''
def ask_close(state):
    return {"steps": ["closed:" + str(interrupt({"question": "Close the account?"}))]}

inner = StateGraph(State)
inner.add_node("sa", sa)
inner.add_node("sb", sb)
inner.add_node("ask_close", ask_close)
inner.add_edge(START, "sa")
inner.add_conditional_edges("sa", lambda state: "ask_close" if state.get("note") == "edited" else "sb", ["sb", "ask_close"])
inner.add_edge("sb", END)
inner.add_edge("ask_close", END)
''' + WRAPPED
# The same question in the same node, once per round.
ROUNDS_SOURCE = ASKING + '''
inner = StateGraph(State)
inner.add_node("sa", sa)
inner.add_node("sb", sb)
inner.add_edge(START, "sa")
inner.add_edge("sa", "sb")
inner.add_conditional_edges("sb", lambda state: "sb" if sum(step.startswith("sb:") for step in state["steps"]) < 2 else END, ["sb", END])
''' + WRAPPED
PRIVATE_SOURCE = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]
    note: str

class Inner(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]
    note: str
    secret: str

def sa(state):
    return {"steps": ["sa"]}

def sb(state):
    answer = interrupt({"question": "Inner?"})
    return {"steps": ["sb:" + str(answer) + ":" + state.get("secret", "none")]}

def last(state):
    return {"steps": ["last"]}

inner = StateGraph(Inner)
inner.add_node("sa", sa)
inner.add_node("sb", sb)
inner.add_edge(START, "sa")
inner.add_edge("sa", "sb")
inner.add_edge("sb", END)
outer = StateGraph(State)
outer.add_node("sub", inner.compile())
outer.add_node("last", last)
outer.add_edge(START, "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
AFTER_SOURCE = HEAD + FLAT + "agent = flat.compile(interrupt_after=['first'])\n"
INPUT = {"total": 2, "steps": ["input"]}
EDIT = {"steps": ["human"], "note": "edited"}


def history_source(own):
    """Outer graph with a declared subgraph `inner` (draft -> review); review pauses. `own` compiles it with checkpointer=True (bare namespace)."""
    return '''import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    notes: Annotated[list, operator.add]

def draft(state):
    return {"notes": ["draft"]}

def review(state):
    return {"notes": ["review:" + str(interrupt({"question": "Review?"}))]}

inner = StateGraph(State)
inner.add_node("draft", draft)
inner.add_node("review", review)
inner.add_edge(START, "draft")
inner.add_edge("draft", "review")
inner.add_edge("review", END)
outer = StateGraph(State)
outer.add_node("inner", inner.compile(CHECKPOINTER))
outer.add_edge(START, "inner")
outer.add_edge("inner", END)
agent = outer.compile()
'''.replace("CHECKPOINTER", "checkpointer=True" if own else "")


HISTORY_INPUT = {"notes": []}
HISTORICAL_EDIT = {"notes": ["edited"]}


async def namespace_history(saver_cm, source, thread, which=0):
    """(namespace, its history oldest first as (checkpoint id, parent id, values, next)) of the `which`-th persisted subgraph namespace (outermost first)."""
    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    agent = holder.__dict__["agent"]
    async with saver_cm as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        rows = [row async for row in saver.alist({"configurable": {"thread_id": thread}})]
        namespaces = sorted({row.config["configurable"]["checkpoint_ns"] for row in rows} - {""})
        if not namespaces:
            return "", [], []
        namespace = namespaces[which]
        history = [state async for state in graph.aget_state_history({"configurable": {"thread_id": thread, "checkpoint_ns": namespace}})]
        entries = [(state.config["configurable"]["checkpoint_id"],
                    (state.parent_config or {}).get("configurable", {}).get("checkpoint_id"), state.values, list(state.next))
                   for state in reversed(history)]
        roots = [row.config["configurable"]["checkpoint_id"] for row in reversed(rows) if not row.config["configurable"]["checkpoint_ns"]]
        return namespace, entries, roots


def shape_of(entries, selected_index):
    """The comparable shape of a namespace history: (values, next) per entry, and which entry the newest one descends from."""
    ids = [entry[0] for entry in entries]
    parent = entries[-1][1]
    return {"states": [[entry[2], entry[3]] for entry in entries],
            "newest_parent_index": ids.index(parent) if parent in ids else None, "selected_index": selected_index}


async def native_historical(database, source, thread, *, mode, edit, as_node="draft", index=0):
    """Plain LangGraph: edit the namespace's own checkpoint `index` (oldest first) while the root is idle or paused, then resume."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    agent = holder.__dict__["agent"]
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        config = {"configurable": {"thread_id": thread}}
        await graph.ainvoke(HISTORY_INPUT, config, durability="sync")
        if mode == "idle":
            await graph.ainvoke(Command(resume="ok"), config, durability="sync")
    entries = (await namespace_history(AsyncSqliteSaver.from_conn_string(str(database)), source, thread))
    namespace, history, _roots = entries
    selected = history[index][0]
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        config = {"configurable": {"thread_id": thread}}
        target = {"configurable": {"thread_id": thread, "checkpoint_ns": namespace, "checkpoint_id": selected}}
        state = await graph.aget_state(await graph.aupdate_state(target, edit, as_node=as_node))
        out = {"values": state.values, "next": list(state.next)}
    out["shape"] = shape_of((await namespace_history(AsyncSqliteSaver.from_conn_string(str(database)), source, thread))[1], index)
    if mode == "pause":
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
            out["final"] = await graph.ainvoke(Command(resume="ok"), {"configurable": {"thread_id": thread}}, durability="sync")
    return out


def bridge_saver(root, thread):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    path = scope(root, thread) / "checkpoints.sqlite3"
    return P.saver(path) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(path))


async def native_edit(root, thread, namespace, edit, as_node):
    """update_state on a subgraph namespace of a thread the bridge persisted, through the SDK alone."""
    agent = importlib.import_module("selected").agent
    async with bridge_saver(root, thread) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        target = {"configurable": {"thread_id": thread, "checkpoint_ns": namespace}}
        await graph.aupdate_state(target, edit, as_node=as_node)


async def bridge_root_ids(root, thread="stable"):
    async with bridge_saver(root, thread) as saver:
        return [row.config["configurable"]["checkpoint_id"] async for row in saver.alist({"configurable": {"thread_id": thread}})
                if not row.config["configurable"]["checkpoint_ns"]]


def envelope(**fields):
    return {"__omega_command__": fields}


def request(runtime, *, resume=None, identity=False, thread="stable"):
    body = {"runId": "scope-" + secrets.token_hex(12), "entryId": "chosen", "threadId": thread,
            "input": INPUT, "previous": None, "history": [], "resume": resume, "traceparent": "", "contentLane": True}
    if identity:
        body["checkpointIdentity"] = True
        status, frames = IDENTITY_TRANSPORT.run(runtime, body)
        for frame in frames:
            S.REGISTRY.validate_frame(frame)
        return status, frames
    return runtime.request("POST", "runs", body)


def scope(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread}))


async def persisted(root, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    directory = scope(root, thread)
    async with (P.saver(directory / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(directory / "checkpoints.sqlite3"))) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": thread}})]
    markers = {name: (directory / name).read_bytes() if (directory / name).is_file() else None
               for name in ("state-edit.json", "state-edit-intent.json", "static-interrupt.json", "interrupt-refused.json")}
    return rows, markers


async def native_state(database, source, thread, *, ns=None, edit=None, resume=None, as_node=None, builder=None):
    """Independent native run of the same graph source, optionally editing a namespace then resuming."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder  # typing resolves annotations through sys.modules
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    module = holder.__dict__
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = module["agent"].copy(update={"checkpointer": saver, "channels": dict(module["agent"].channels)})
        config = {"configurable": {"thread_id": thread}}
        await graph.ainvoke(INPUT, config, durability="sync")
        snapshot = await graph.aget_state(config, subgraphs=True)
        target = config
        if ns == "discover":
            target = {"configurable": {"thread_id": thread, "checkpoint_ns": snapshot.tasks[0].state.config["configurable"]["checkpoint_ns"]}}
        out = {"namespace": target["configurable"].get("checkpoint_ns", "")}
        if edit is not None:
            edited = await graph.aupdate_state(target, edit, as_node=as_node)
            state = await graph.aget_state(edited)
            out["values"], out["next"] = state.values, list(state.next)
            out["root_head_moved"] = (await graph.aget_state(config)).config["configurable"]["checkpoint_id"] \
                != snapshot.config["configurable"]["checkpoint_id"]
        if resume is not None:
            out["final"] = await graph.ainvoke(Command(resume=resume) if resume != "none" else None, config, durability="sync")
        return out


async def native_twice(database, source, thread, edits):
    """Native oracle for a node that interrupts twice: edit the subgraph at each pause and resume R1, R2, ... afterwards."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    module = holder.__dict__

    def outcome(result):
        return ["interrupt", result["__interrupt__"][0].value] if "__interrupt__" in result else ["final", result]

    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = module["agent"].copy(update={"checkpointer": saver, "channels": dict(module["agent"].channels)})
        config = {"configurable": {"thread_id": thread}}
        outcomes = [outcome(await graph.ainvoke(INPUT, config, durability="sync"))]
        for index, edit in enumerate(edits):
            snapshot = await graph.aget_state(config, subgraphs=True)
            target = {"configurable": {"thread_id": thread, "checkpoint_ns": snapshot.tasks[0].state.config["configurable"]["checkpoint_ns"]}}
            state = await graph.aget_state(await graph.aupdate_state(target, edit, as_node="sa"))
            outcomes.append(["edited", state.values, list(state.next)])
            outcomes.append(outcome(await graph.ainvoke(Command(resume="R%d" % (index + 1)), config, durability="sync")))
        for index in range(len(edits) + 1, len(edits) + 4):
            if outcomes[-1][0] == "final":
                break
            outcomes.append(outcome(await graph.ainvoke(Command(resume="R%d" % index), config, durability="sync")))
        return outcomes


async def bridge_namespace(root, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    agent = importlib.import_module("selected").agent
    async with (P.saver(scope(root, thread) / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(scope(root, thread) / "checkpoints.sqlite3"))) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state({"configurable": {"thread_id": thread}}, subgraphs=True)
        return snapshot.tasks[0].state.config["configurable"]["checkpoint_ns"], snapshot.config["configurable"]["checkpoint_id"]


async def bridge_namespaces(root, thread="stable"):
    """Every persisted subgraph namespace under the root head, outermost first."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    agent = importlib.import_module("selected").agent
    async with (P.saver(scope(root, thread) / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(scope(root, thread) / "checkpoints.sqlite3"))) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state({"configurable": {"thread_id": thread}}, subgraphs=True)
        found = []
        while True:
            nested = next((task.state for task in snapshot.tasks if task.state is not None and hasattr(task.state, "tasks")), None)
            if nested is None:
                return found
            snapshot = nested
            found.append(snapshot.config["configurable"]["checkpoint_ns"])


async def native_edit_plan(database, source, thread, plan, resume="R"):
    """Native oracle: apply each (level, update, as_node) edit at one pause, then resume. Level 0 is the outermost subgraph."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    module = holder.__dict__
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = module["agent"].copy(update={"checkpointer": saver, "channels": dict(module["agent"].channels)})
        config = {"configurable": {"thread_id": thread}}
        await graph.ainvoke(INPUT, config, durability="sync")
        out = {"edits": []}
        for level, update, as_node in plan:
            snapshot = await graph.aget_state(config, subgraphs=True)
            namespaces = []
            while True:
                nested = next((task.state for task in snapshot.tasks if task.state is not None and hasattr(task.state, "tasks")), None)
                if nested is None:
                    break
                snapshot = nested
                namespaces.append(snapshot.config["configurable"]["checkpoint_ns"])
            target = {"configurable": {"thread_id": thread, "checkpoint_ns": namespaces[level]}}
            state = await graph.aget_state(await graph.aupdate_state(target, update, as_node=as_node))
            out["edits"].append([state.values, list(state.next)])
        out["final"] = await graph.ainvoke(Command(resume=resume), config, durability="sync")
        return out


async def heads(root, thread="stable"):
    """The newest checkpoint id of the root and of every persisted subgraph namespace."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    result = {}
    async with (P.saver(scope(root, thread) / "checkpoints.sqlite3") if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(scope(root, thread) / "checkpoints.sqlite3"))) as saver:
        for namespace in ["", *await bridge_namespaces(root, thread)]:
            saved = await saver.aget_tuple({"configurable": {"thread_id": thread, "checkpoint_ns": namespace}})
            result[namespace] = saved.config["configurable"]["checkpoint_id"] if saved is not None else None
    return result


def ask_source(own):
    """Outer graph with a declared subgraph `inner` (draft -> ask_a -> ask_b); ask_a and ask_b each pause."""
    return '''import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    notes: Annotated[list, operator.add]

def draft(state):
    return {"notes": ["draft"]}

def ask_a(state):
    return {"notes": ["a:" + str(interrupt({"question": "A?"}))]}

def ask_b(state):
    return {"notes": ["b:" + str(interrupt({"question": "B?"}))]}

inner = StateGraph(State)
inner.add_node("draft", draft)
inner.add_node("ask_a", ask_a)
inner.add_node("ask_b", ask_b)
inner.add_edge(START, "draft")
inner.add_edge("draft", "ask_a")
inner.add_edge("ask_a", "ask_b")
inner.add_edge("ask_b", END)
outer = StateGraph(State)
outer.add_node("inner", inner.compile(CHECKPOINTER))
outer.add_edge(START, "inner")
outer.add_edge("inner", END)
agent = outer.compile()
'''.replace("CHECKPOINTER", "checkpointer=True" if own else "")


def nested_ask_source():
    """Outer graph -> declared subgraph `a` -> declared subgraph `b` (draft -> ask_a -> ask_b); ask_a and ask_b each pause. Namespaces `a:x` and `a:x|b:y`."""
    return ask_source(False).split("outer = StateGraph(State)")[0] + '''middle = StateGraph(State)
middle.add_node("b", inner.compile())
middle.add_edge(START, "b")
middle.add_edge("b", END)
outer = StateGraph(State)
outer.add_node("a", middle.compile())
outer.add_edge(START, "a")
outer.add_edge("a", END)
agent = outer.compile()
'''


async def root_checkpoint_before(root, node, thread="stable"):
    """The id of the root checkpoint whose next node is `node`."""
    agent = importlib.import_module("selected").agent
    async with bridge_saver(root, thread) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        rows = [state.config["configurable"]["checkpoint_id"] async for state in graph.aget_state_history({"configurable": {"thread_id": thread}})
                if state.next == (node,)]
    return rows[0]


async def timed_resume_proof(root, step, budget, thread="stable"):
    """Prove the root pause as a resume does, on a clock that moves `step` seconds per reading, with the chain-walk budget `budget`.

    Returns (the proof admitted the pause, the proof ran out of time)."""
    from unittest.mock import patch

    agent = importlib.import_module("selected").agent
    readings = iter(range(0, 10_000_000, step))
    async with bridge_saver(root, thread) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        head = await graph.aget_state({"configurable": {"thread_id": thread}}, subgraphs=True)
        with patch.object(S.ADAPTER, "monotonic", lambda: next(readings)), \
                patch.dict(os.environ, {"LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": str(budget)}):
            S.ADAPTER._PROOF_UNDECIDED.set(False)
            tasks = await S.ADAPTER._interrupt_tasks(graph, head, saver, allow_runtime=True)
            return bool(tasks), S.ADAPTER._PROOF_UNDECIDED.get()


async def timed_root_edit(root, step, budget, thread="stable"):
    """Run the checks a root edit meets, in the order the request handler runs them, on a clock that moves `step` seconds per reading.

    First the resume-style pause proof of the head, then the edit's own second proof (`_edit_state`), with the chain-walk budget `budget`.
    Returns "undecided" when the edit raised the retryable undecided error, "none" when it answered unsupported (None), "edited" when it wrote."""
    from unittest.mock import patch

    agent = importlib.import_module("selected").agent
    readings = iter(range(0, 10_000_000, step))
    async with bridge_saver(root, thread) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        config = {"configurable": {"thread_id": thread}}
        head = await graph.aget_state(config, subgraphs=True)
        with patch.object(S.ADAPTER, "monotonic", lambda: next(readings)), \
                patch.dict(os.environ, {"LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": str(budget)}):
            S.ADAPTER._PROOF_UNDECIDED.set(False)
            if not await S.ADAPTER._interrupt_tasks(graph, head, saver, allow_runtime=True):
                return "first proof refused"
            S.ADAPTER._PROOF_UNDECIDED.set(False)
            try:
                edited = await S.ADAPTER._edit_state(agent, graph, saver, config, envelope(update={"total": 5}, as_node="sub"), None,
                                                     scope(root, thread) / "state-edit-intent.json")
            except S.ADAPTER._PauseProofUndecided:
                return "undecided"
            return "none" if edited is None else "edited"


@contextlib.contextmanager
def as_deployment(root):
    """Postgres mode: in-process adapter calls use the bridge child's deployment schema, configured as the child configures it
    (persistence.configure on the child's own URI file); SQLite mode: no-op."""
    if not P.is_pg():
        yield
        return
    data = root.joinpath(".data").resolve()
    data.mkdir(mode=0o700, parents=True, exist_ok=True)
    uri_file = P._uri_file(data) or Path(S.HARNESS._postgres_uri_path(data))
    persistence = S.ADAPTER.persistence
    saved = dict(persistence._ACTIVE)
    persistence.configure({"OMEGA_BRIDGE_POSTGRES_URI_PATH": str(uri_file)}, data)
    try:
        yield
    finally:
        persistence._ACTIVE.update(saved)


async def timed_run(root, step, budget, resume, thread="stable"):
    """One request through the adapter's own run(), as the child serves it, on a clock that moves `step` seconds per reading,
    with the chain-walk budget `budget`. Returns its frames and the request's proof deadline once the stream is exhausted, read in the
    task that drained it (a deadline left set would be the next request's pre-run budget)."""
    from unittest.mock import patch

    agent = importlib.import_module("selected").agent
    readings = iter(range(0, 10_000_000, step))
    state = {"runId": "timed-" + secrets.token_hex(8), "entryId": "chosen", "threadId": thread, "previous": None, "history": [],
             "resume": resume, "traceparent": "", "contentLane": True, "dataDir": str(scope(root, thread).resolve())}
    with as_deployment(root), patch.object(S.ADAPTER, "monotonic", lambda: next(readings)), \
            patch.dict(os.environ, {"LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": str(budget)}):
        stream = S.ADAPTER.run(agent, INPUT, state)
        try:
            frames = [frame async for frame in stream]
            return frames, S.ADAPTER._PROOF_DEADLINE.get()
        finally:
            await stream.aclose()


async def timed_replay(root, step, budget, checkpoint_id, thread="stable"):
    """One replay through the adapter's own replay(), on the same moving clock and chain-walk budget as timed_run. Returns its frames,
    the deadline each pre-run proof saw once it had made its walk, and the request's deadline once the stream is exhausted."""
    from unittest.mock import patch

    agent = importlib.import_module("selected").agent
    readings = iter(range(0, 10_000_000, step))
    state = {"runId": "timed-replay-" + secrets.token_hex(8), "entryId": "chosen", "threadId": thread, "previous": None, "history": [],
             "resume": None, "traceparent": "", "contentLane": True, "dataDir": str(scope(root, thread).resolve())}
    proofs = S.ADAPTER._interrupt_tasks
    walked = []

    async def watched(*args, **kwargs):
        found = await proofs(*args, **kwargs)
        walked.append(S.ADAPTER._PROOF_DEADLINE.get())
        return found

    with as_deployment(root), patch.object(S.ADAPTER, "monotonic", lambda: next(readings)), \
            patch.object(S.ADAPTER, "_interrupt_tasks", watched), \
            patch.dict(os.environ, {"LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": str(budget)}):
        stream = S.ADAPTER.replay(agent, None, state, checkpoint_id=checkpoint_id)
        try:
            frames = [frame async for frame in stream]
            return frames, walked, S.ADAPTER._PROOF_DEADLINE.get()
        finally:
            await stream.aclose()


async def native_script(database, source, steps):
    """Plain LangGraph, same graph source: run the steps in order and return the outcome of each.

    ("edit", level, update, as_node, history_index): update_state on the `level`-th subgraph namespace (outermost first); history_index
    selects that namespace's own checkpoint (oldest first) instead of its head. ("resume", value): resume the root."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    agent = holder.__dict__["agent"]

    def outcome(result):
        return ["interrupt", result["__interrupt__"][0].value] if "__interrupt__" in result else ["final", result]

    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        config = {"configurable": {"thread_id": "native"}}
        outcomes = [outcome(await graph.ainvoke(INPUT, config, durability="sync"))]
        for step in steps:
            if step[0] == "resume":
                outcomes.append(outcome(await graph.ainvoke(Command(resume=step[1]), config, durability="sync")))
                continue
            _kind, level, update, as_node, index = step
            snapshot = await graph.aget_state(config, subgraphs=True)
            namespaces = []
            while True:
                nested = next((task.state for task in snapshot.tasks if task.state is not None and hasattr(task.state, "tasks")), None)
                if nested is None:
                    break
                snapshot = nested
                namespaces.append(snapshot.config["configurable"]["checkpoint_ns"])
            target = {"configurable": {"thread_id": "native", "checkpoint_ns": namespaces[level]}}
            if index is not None:
                history = [state async for state in graph.aget_state_history(target)]
                target = history[len(history) - 1 - index].config
            state = await graph.aget_state(await graph.aupdate_state(target, update, as_node=as_node))
            outcomes.append(["edited", state.values, list(state.next)])
        return outcomes


def twin_source():
    """Two declared subgraphs side by side (bare, stable namespaces); both finish, so the root is idle."""
    return '''import operator
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    notes: Annotated[list, operator.add]

def make(label):
    def one(state):
        return {"notes": [label + "1"]}

    def two(state):
        return {"notes": [label + "2"]}

    graph = StateGraph(State)
    graph.add_node("one", one)
    graph.add_node("two", two)
    graph.add_edge(START, "one")
    graph.add_edge("one", "two")
    graph.add_edge("two", END)
    return graph.compile(checkpointer=True)

outer = StateGraph(State)
outer.add_node("left", make("l"))
outer.add_node("right", make("r"))
outer.add_edge(START, "left")
outer.add_edge(START, "right")
agent = outer.compile()
'''


async def native_ask_final(database, source, thread):
    """Plain LangGraph: edit the namespace's oldest checkpoint at the first pause, answer it, then answer the second pause."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    import types

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    agent = holder.__dict__["agent"]
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        config = {"configurable": {"thread_id": thread}}
        await graph.ainvoke(HISTORY_INPUT, config, durability="sync")
    namespace, history, _roots = await namespace_history(AsyncSqliteSaver.from_conn_string(str(database)), source, thread)
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        target = {"configurable": {"thread_id": thread, "checkpoint_ns": namespace, "checkpoint_id": history[0][0]}}
        await graph.aupdate_state(target, HISTORICAL_EDIT, as_node="draft")
        await graph.ainvoke(Command(resume="A"), config, durability="sync")
        return await graph.ainvoke(Command(resume="B"), config, durability="sync")


async def namespace_checkpoint_ids(root, namespace, thread="stable"):
    """The ids of every checkpoint stored under one namespace, oldest first."""
    async with bridge_saver(root, thread) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": thread, "checkpoint_ns": namespace}})]
    return [row.config["configurable"]["checkpoint_id"] for row in reversed(rows)]


async def persisted_namespaces(root, thread="stable"):
    async with bridge_saver(root, thread) as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": thread}})]
    return sorted({row.config["configurable"]["checkpoint_ns"] for row in rows} - {""})


async def root_pause_id(root, thread="stable"):
    """The ID of the one interrupt the root checkpoint holds as pending."""
    async with bridge_saver(root, thread) as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": thread, "checkpoint_ns": ""}})
    return next(pauses[0].id for _task, channel, pauses in saved.pending_writes if channel == "__interrupt__")


def cases():
    class ScopeCases(S.Assertions):
        def test_subgraph_namespace_update_matches_native_and_resume_continues(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", SUBGRAPH_SOURCE, "native", ns="discover",
                                                  edit=EDIT, as_node="sa", resume="R"))
                self.assertFalse(oracle["root_head_moved"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Inner?"})
                    namespace, head = asyncio.run(bridge_namespace(root))
                    self.assertEqual(namespace.split(":")[0], "sub")
                    status, frames = request(runtime, identity=True, resume=envelope(
                        update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual(status, 200)
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                    self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                    self.assertEqual(asyncio.run(bridge_namespace(root))[1], head)  # Root head did not advance.
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_an_answer_by_id_after_a_subgraph_edit_is_taken_at_once(self):
            for source, level in ((SUBGRAPH_SOURCE, 0), (NESTED_SOURCE, -1)):
                with S.project(source, GRAPHS) as root:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        request(runtime)
                        namespace = sorted(asyncio.run(persisted_namespaces(root)), key=len)[level]
                        _status, frames = request(runtime, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                        self.terminal(frames)
                        pause = asyncio.run(root_pause_id(root))
                        # The ID stays the root's pending one, and an unknown one is still refused.
                        _status, frames = request(runtime, resume=envelope(resume_map={"0" * 32: "R"}))
                        self.assertEqual(self.terminal(frames, "error")["code"], "invalid_resume_command")
                        _status, frames = request(runtime, resume=envelope(resume_map={pause: "R"}))
                        output = self.terminal(frames)["output"]
                        self.assertEqual([step for step in output["steps"] if step.startswith("sb:")], ["sb:R:" + EDIT["note"]])

        def edited_then_answered(self, runtime, root, answers):
            """Answer each value in turn, edit the subgraph before the last one; return its terminal frame."""
            for index, answer in enumerate(answers):
                if index == len(answers) - 1:
                    namespace = min(asyncio.run(persisted_namespaces(root)), key=len)
                    _status, frames = request(runtime, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.terminal(frames)
                _status, frames = request(runtime, resume=envelope(resume_map={asyncio.run(root_pause_id(root)): answer}))
            return frames[-1]

        def test_an_answer_after_a_subgraph_edit_is_not_given_to_another_question(self):
            same_words = TWICE_SOURCE.replace("Inner1?", "Go on?").replace("Inner2?", "Go on?")
            reworded = SUBGRAPH_SOURCE.replace('{"question": "Inner?"}', '{"question": "Inner " + state.get("note", "none") + "?"}')
            for source, answers, question, rest, answered in (
                    (ROUTED_SOURCE, ["YES"], "Close the account?", ["later"], ["closed:later"]),
                    (TWICE_SOURCE, ["NO", "YES"], "Inner1?", ["no", "yes"], ["sb:no:yes:edited"]),
                    (same_words, ["NO", "YES"], "Go on?", ["no", "yes"], ["sb:no:yes:edited"]),
                    (reworded, ["YES"], "Inner edited?", ["later"], ["sb:later:edited"])):
                with S.project(source, GRAPHS) as root:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        request(runtime)
                        frame = self.edited_then_answered(runtime, root, answers)
                        self.assertEqual((frame["kind"], frame.get("value")), ("interrupt", {"question": question}))
                        for answer in rest:  # The question that was reached takes an answer of its own.
                            _status, frames = request(runtime, resume=envelope(resume_map={asyncio.run(root_pause_id(root)): answer}))
                        steps = self.terminal(frames)["output"]["steps"]
                        self.assertEqual([step for step in steps if step.startswith(("sb:", "closed:"))], answered)

        def test_one_answer_after_a_subgraph_edit_answers_one_round(self):
            with S.project(ROUNDS_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    frame = self.edited_then_answered(runtime, root, ["one"])
                    self.assertEqual((frame["kind"], frame.get("value")), ("interrupt", {"question": "Inner?"}))
                    _status, frames = request(runtime, resume=envelope(resume_map={asyncio.run(root_pause_id(root)): "two"}))
                    steps = self.terminal(frames)["output"]["steps"]
                    self.assertEqual([step for step in steps if step.startswith("sb:")], ["sb:one:edited", "sb:two:edited"])

        def test_unknown_subgraph_namespace_is_refused_atomically(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    before = asyncio.run(persisted(root))
                    for namespace in ("nope", "sub:00000000-0000-0000-0000-000000000000"):
                        status, frames = request(runtime, identity=True, resume=envelope(
                            update=EDIT, as_node="sa", checkpoint_ns=namespace))
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update")
                        self.assertEqual(asyncio.run(persisted(root)), before)

        def test_interrupt_before_graph_update_matches_native(self):
            with S.project(BREAKPOINT_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", BREAKPOINT_SOURCE, "native",
                                                  edit={"total": 5, "note": "edited"}, as_node="first", resume="none"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"breakpoint": "before", "node": "middle"})
                    status, frames = request(runtime, identity=True, resume=envelope(
                        update={"total": 5, "note": "edited"}, as_node="first"))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                    self.assertEqual(frames[0]["next"], oracle["next"])
                    status, frames = request(runtime, resume=None)
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_namespace_edit_commit_is_recoverable_from_its_namespace_history_then_root_answer_matches_native(self):
            """What Studio's Continue relies on: the edit's identity frame names a checkpoint that the namespace's own
            history (read-only) holds, the root history does not, and the original waiting pause still answers natively."""
            import http.client
            from urllib.parse import quote

            def history(runtime, namespace):
                body = {"entryId": "chosen", "limit": 100, **({"checkpoint_ns": namespace} if namespace else {})}
                connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=15)
                try:
                    connection.request("POST", "/omega-bridge/v1/threads/" + quote("stable", safe="") + "/history",
                                       json.dumps(body).encode(), {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
                    response = connection.getresponse()
                    return response.status, json.loads(response.read())
                finally:
                    connection.close()

            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", SUBGRAPH_SOURCE, "native", ns="discover",
                                                  edit=EDIT, as_node="sa", resume="R"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace, head = asyncio.run(bridge_namespace(root))
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                    committed = frames[0]["checkpointId"]
                    status, body = history(runtime, namespace)
                    self.assertEqual(status, 200)
                    row = next((item for item in body["checkpoints"] if item["checkpoint_id"] == committed), None)
                    self.assertIsNotNone(row, "the committed namespace checkpoint is not in its own history")
                    self.assertEqual((row["checkpoint_ns"], row["values"]), (namespace, oracle["values"]))
                    status, root_body = history(runtime, "")
                    self.assertEqual(status, 200)
                    self.assertNotIn(committed, [item["checkpoint_id"] for item in root_body["checkpoints"]])
                    self.assertEqual(root_body["checkpoints"][0]["checkpoint_id"], head)  # The root head did not advance.
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def refused_edit(self, runtime, root, namespace, codes=("invalid_state_update",), **fields):
            """An edit the bridge must refuse before any write: an error frame and a byte-identical store."""
            before = asyncio.run(persisted(root))
            status, frames = request(runtime, identity=True, resume=envelope(checkpoint_ns=namespace, **fields))
            self.assertEqual(status, 200)
            self.assertIn(self.terminal(frames, "error")["code"], codes, frames)
            self.assertEqual(asyncio.run(persisted(root)), before)

        def plan_run(self, source, plan, *, check_heads=True):
            """Run the plan on the bridge and on the SDK alone: each edit's values and next, then the plain resume."""
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_edit_plan(root / "oracle.sqlite3", source, "native", plan))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    seen = []
                    for level, update, as_node in plan:
                        namespaces = asyncio.run(bridge_namespaces(root))
                        before = asyncio.run(heads(root))
                        fields = {"update": update, "checkpoint_ns": namespaces[level], **({} if as_node is None else {"as_node": as_node})}
                        status, frames = request(runtime, identity=True, resume=envelope(**fields))
                        self.assertEqual(status, 200)
                        self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                        seen.append([self.terminal(frames)["output"], frames[0]["next"]])
                        after = asyncio.run(heads(root))
                        if check_heads:
                            self.assertEqual(after[""], before[""])  # The root head never advances.
                            for namespace in before:
                                # An outer edit makes the nested namespace a new task, so it may not exist afterwards.
                                if namespace != namespaces[level] and namespace in after and not namespace.startswith(namespaces[level] + "|"):
                                    self.assertEqual(after[namespace], before[namespace], namespace)
                            self.assertNotEqual(after[namespaces[level]], before[namespaces[level]])
                    self.assertEqual(seen, oracle["edits"])
                    self.assertEqual(asyncio.run(persisted(root))[1]["state-edit.json"], None)
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_nested_namespace_edit_matches_native(self):
            self.plan_run(NESTED_SOURCE, [(1, EDIT, "sa")])

        def test_same_level_edited_twice_at_one_pause_matches_native(self):
            self.plan_run(SUBGRAPH_SOURCE, [(0, EDIT, "sa"), (0, {"steps": ["again"], "note": "e2"}, "sa")])

        def test_same_level_edited_three_times_at_one_pause_matches_native(self):
            self.plan_run(SUBGRAPH_SOURCE, [(0, EDIT, "sa"), (0, {"steps": ["again"]}, "sa"), (0, {"note": "e3"}, "sa")])

        def test_nested_level_edited_twice_matches_native(self):
            self.plan_run(NESTED_SOURCE, [(1, EDIT, "sa"), (1, {"steps": ["again"]}, "sa")])

        def test_outer_edit_then_the_nested_namespace_it_restarted_is_refused_with_nothing_written(self):
            # Natively the outer edit (inferred node) re-schedules the middle graph, so the old nested pause is gone and its
            # namespace is a fresh, unstarted task: an edit there would be a brand-new orphan checkpoint. The bridge keeps
            # refusing it (kept refusal: no persisted head to prove), leaves the thread answerable, and resume equals native.
            plan = [(0, {"steps": ["outer"]}, None)]
            with S.project(NESTED_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_edit_plan(root / "oracle.sqlite3", NESTED_SOURCE, "native", plan))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespaces = asyncio.run(bridge_namespaces(root))
                    status, frames = request(runtime, identity=True, resume=envelope(update={"steps": ["outer"]}, checkpoint_ns=namespaces[0]))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                    self.assertEqual([[self.terminal(frames)["output"], frames[0]["next"]]], oracle["edits"])
                    fresh = asyncio.run(bridge_namespaces(root))
                    self.assertEqual(len(fresh), 2)
                    self.refused_edit(runtime, root, fresh[1], update={"note": "inner"}, as_node="sa")
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_nested_then_outer_edit_at_one_pause_matches_native(self):
            self.plan_run(NESTED_SOURCE, [(1, {"note": "inner"}, "sa"), (0, {"steps": ["outer"]}, None)])

        def test_nested_edit_refusals_write_nothing_and_the_thread_stays_answerable(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", NESTED_SOURCE, "native", resume="R"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespaces = asyncio.run(bridge_namespaces(root))
                    deepest = namespaces[-1]
                    first = deepest.split("|")[0]
                    self.refused_edit(runtime, root, deepest, update=EDIT, as_node="last")  # A root node, not the subgraph's.
                    self.refused_edit(runtime, root, deepest, update=EDIT, as_node="mid")  # The outer level's node.
                    self.refused_edit(runtime, root, deepest, update={"nope": 1}, as_node="sa")  # Not a channel of the target.
                    self.refused_edit(runtime, root, first + "|inner:00000000-0000-0000-0000-000000000000", update=EDIT, as_node="sa")
                    self.refused_edit(runtime, root, deepest, update=EDIT, as_node="sa", checkpoint_id="not-the-root-head")
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def same_level_chain(self, count):
            # Natively there is no cap on edits at one pause; the bridge used to refuse the 64th. Each length runs against the
            # SDK's own update_state oracle: every edit's values and next, then the resume.
            self.plan_run(SUBGRAPH_SOURCE, [(0, {"steps": ["e%d" % index]}, "sa") for index in range(count)], check_heads=False)

        def test_same_level_edited_64_times_matches_native(self):
            self.same_level_chain(64)

        def test_same_level_edited_65_times_matches_native(self):
            self.same_level_chain(65)

        def test_same_level_edited_200_times_matches_native(self):
            self.same_level_chain(200)

        def test_nested_level_edited_65_times_matches_native(self):
            self.plan_run(NESTED_SOURCE, [(1, {"steps": ["n%d" % index]}, "sa") for index in range(65)], check_heads=False)

        def test_long_edit_chain_history_matches_native_and_the_thread_answers(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    for index in range(80):
                        status, frames = request(runtime, identity=True, resume=envelope(
                            update={"steps": ["e%d" % index]}, as_node="sa", checkpoint_ns=namespace))
                        self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], (index, frames))
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(status, 200)
                    self.assertIn(frames[-1]["kind"], ("final", "interrupt"))

        def test_edit_chain_proof_is_bounded_by_its_time_budget_not_by_a_count(self):
            # The pause proof walks the chain under a wall-clock budget (the Studio client's 30 s timeout bounds the request).
            # An edit whose proof runs out of time is undecided, with the store untouched, and the same thread edits and
            # resumes once the proof is decided.
            from unittest.mock import patch
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_edit_plan(root / "oracle.sqlite3", SUBGRAPH_SOURCE, "native", [(0, EDIT, "sa")]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                child_env = S.HARNESS.child_env

                def starved_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": "0"}

                before = asyncio.run(persisted(root))
                with patch.object(S.HARNESS, "child_env", side_effect=starved_env), S.child(root) as starved:
                    self.ready(starved, ["chosen"])
                    status, frames = request(starved, identity=True, resume=envelope(update={"steps": ["late"]}, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual(self.terminal(frames, "error")["code"], "pause_proof_timeout", frames)
                self.assertEqual(asyncio.run(persisted(root)), before)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_edit_committed_at_the_66th_link_before_a_crash_applies_once_after_restart(self):
            import http.client
            from unittest.mock import patch
            plan = [(0, {"steps": ["e%d" % index]}, "sa") for index in range(66)]
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_edit_plan(root / "oracle.sqlite3", SUBGRAPH_SOURCE, "native", plan))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    for level, update, as_node in plan[:65]:
                        status, frames = request(runtime, identity=True, resume=envelope(update=update, as_node=as_node, checkpoint_ns=namespace))
                        self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                child_env = S.HARNESS.child_env

                def crash_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_CRASH_AFTER_STATE_EDIT_COMMIT": "1"}

                with patch.object(S.HARNESS, "child_env", side_effect=crash_env), S.child(root) as crashing:
                    self.ready(crashing, ["chosen"])
                    try:
                        request(crashing, identity=True, resume=envelope(update=plan[65][1], as_node="sa", checkpoint_ns=namespace))
                    except (OSError, http.client.HTTPException):
                        pass
                    self.assertEqual(crashing.process.wait(timeout=5), 97)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])  # Every edit, the 66th included, applied once.

        def test_nested_edit_committed_before_a_crash_applies_once_after_restart(self):
            import http.client
            from unittest.mock import patch
            with S.project(NESTED_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_edit_plan(root / "oracle.sqlite3", NESTED_SOURCE, "native", [(1, EDIT, "sa")]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[1]
                child_env = S.HARNESS.child_env

                def crash_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_CRASH_AFTER_STATE_EDIT_COMMIT": "1"}

                with patch.object(S.HARNESS, "child_env", side_effect=crash_env), S.child(root) as crashing:
                    self.ready(crashing, ["chosen"])
                    try:
                        request(crashing, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    except (OSError, http.client.HTTPException):
                        pass
                    self.assertEqual(crashing.process.wait(timeout=5), 97)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])  # The edit applied exactly once.

        def test_node_that_interrupts_twice_takes_an_edit_at_each_pause_like_native(self):
            edits = [{"steps": ["human1"], "note": "e1"}, {"steps": ["human2"], "note": "e2"}]
            with S.project(TWICE_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_twice(root / "oracle.sqlite3", TWICE_SOURCE, "native", edits))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])

                    def outcome(frames):
                        if frames[-1].get("kind") == "interrupt":
                            return ["interrupt", self.terminal(frames, "interrupt")["value"]]
                        return ["final", self.terminal(frames)["output"]]

                    status, frames = request(runtime)
                    seen = [outcome(frames)]
                    for index, edit in enumerate(edits):
                        namespace = asyncio.run(bridge_namespace(root))[0]
                        status, frames = request(runtime, identity=True, resume=envelope(update=edit, as_node="sa", checkpoint_ns=namespace))
                        self.assertEqual(status, 200)
                        self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                        seen.append(["edited", self.terminal(frames)["output"], frames[0]["next"]])
                        status, frames = request(runtime, resume="R%d" % (index + 1))
                        seen.append(outcome(frames))
                    for index in range(len(edits) + 1, len(edits) + 4):
                        if seen[-1][0] == "final":
                            break
                        status, frames = request(runtime, resume="R%d" % index)
                        seen.append(outcome(frames))
                    self.assertEqual(seen, oracle)
                    self.assertEqual(seen[-1][0], "final")

        def test_edit_beside_a_proven_sibling_pause_works_like_native(self):
            # FLIPPED from "refused as unproven": a declared-subgraph pause beside a root pause is proven one
            # by one now, so the subgraph edit is native update_state and the sibling pause is untouched.
            with S.project(SIBLING_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", SIBLING_SOURCE, "native", ns="discover",
                                                  edit=EDIT, as_node="sa"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespaces = asyncio.run(bridge_namespaces(root))
                    self.assertEqual(len(namespaces), 1)
                    status, frames = request(runtime, identity=True,
                                             resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespaces[0]))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                    self.assertFalse(oracle["root_head_moved"])

        def test_edit_naming_another_root_head_or_a_foreign_node_is_refused(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespace(root))[0]
                    self.refused_edit(runtime, root, namespace, update=EDIT, as_node="sa", checkpoint_id="not-the-root-head")
                    self.refused_edit(runtime, root, namespace, update=EDIT, as_node="last")  # A root node, not the subgraph's.
                    self.refused_edit(runtime, root, namespace, update=EDIT, as_node=7)

        def test_subgraph_private_channel_is_validated_against_the_subgraph(self):
            with S.project(PRIVATE_SOURCE, GRAPHS) as root:
                edit = {"secret": "s3"}
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", PRIVATE_SOURCE, "native", ns="discover",
                                                  edit=edit, as_node="sa", resume="R"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespace(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=edit, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                    status, frames = request(runtime, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_namespace_edit_writes_no_marker_or_intent_file(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespace(root))[0]
                    before = asyncio.run(persisted(root))[1]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual(self.terminal(frames)["kind"], "final")
                    self.assertEqual(asyncio.run(persisted(root))[1], before)

        def test_interrupt_after_graph_update_matches_native(self):
            with S.project(AFTER_SOURCE, GRAPHS) as root:
                edit = {"total": 5, "note": "edited"}
                oracle = asyncio.run(native_state(root / "oracle.sqlite3", AFTER_SOURCE, "native", edit=edit,
                                                  as_node="first", resume="none"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"]["breakpoint"], "after")
                    status, frames = request(runtime, identity=True, resume=envelope(update=edit, as_node="first"))
                    self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                    self.assertEqual(frames[0]["next"], oracle["next"])
                    status, frames = request(runtime, resume=None)
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_checkpoint_identity_on_every_run_of_a_breakpoint_graph(self):
            edit = {"total": 5, "note": "edited"}
            for source, breakpoint in ((BREAKPOINT_SOURCE, "before"), (AFTER_SOURCE, "after")):
                with S.project(source, GRAPHS) as root:
                    oracle = asyncio.run(native_state(root / "oracle.sqlite3", source, "native", edit=edit,
                                                      as_node="first", resume="none"))
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = request(runtime, identity=True)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, "interrupt")["value"]["breakpoint"], breakpoint)
                        self.assertTrue(any(frame["kind"] == "checkpoint" for frame in frames), frames)
                        status, frames = request(runtime, identity=True, resume=envelope(update=edit, as_node="first"))
                        self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                        self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                        status, frames = request(runtime, identity=True, resume=None)
                        self.assertEqual(status, 200)
                        self.assertTrue(any(frame["kind"] == "checkpoint" for frame in frames), frames)
                        self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_capability_for_compile_time_interrupts_and_own_checkpointers(self):
            for source, advertised in ((BREAKPOINT_SOURCE, True), (SUBGRAPH_SOURCE, True), (OWN_SAVER_SOURCE, True)):
                with S.project(source, GRAPHS) as root:
                    with S.child(root) as runtime:
                        entry = self.ready(runtime, ["chosen"])[0]
                        self.assertEqual(entry.get("stateEdit"), "native-update-only-v1")

        def test_own_checkpointer_update_works_on_the_bridge_store(self):
            with S.project(OWN_SAVER_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.assertEqual(self.ready(runtime, ["chosen"])[0].get("stateEdit"), "native-update-only-v1")
                    status, frames = request(runtime, identity=True)
                    self.assertEqual(status, 200)
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="first"))
                    self.assertEqual(status, 200)
                    self.assertEqual(frames[-1]["kind"], "final", frames)
                    if P.is_pg():
                        self.assertTrue(P.thread_checkpoint_rows(scope(root) / "checkpoints.sqlite3", "stable"))
                    else:
                        self.assertTrue(scope(root).joinpath("checkpoints.sqlite3").exists())

        def historical(self, own, mode, restart=False):
            """Edit the subgraph namespace's OLDEST checkpoint through the bridge and compare with plain LangGraph."""
            source = history_source(own)
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_historical(root / "oracle.sqlite3", source, "native", mode=mode, edit=HISTORICAL_EDIT))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Review?"})
                    if mode == "idle":
                        status, frames = request(runtime, resume="ok")
                        self.assertEqual(self.terminal(frames)["output"], {"notes": ["draft", "review:ok"]})
                    namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                    self.assertEqual(namespace.split(":")[0], "inner")
                    roots_before = asyncio.run(bridge_root_ids(root))
                    markers = asyncio.run(persisted(root))[1]
                    status, frames = request(runtime, identity=True, resume=envelope(
                        update=HISTORICAL_EDIT, as_node="draft", checkpoint_ns=namespace, checkpoint_id=history[0][0]))
                    self.assertEqual(status, 200)
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                    self.assertEqual(self.terminal(frames)["output"], oracle["values"])
                    self.assertEqual(frames[0]["next"], oracle["next"])
                    self.assertEqual(asyncio.run(bridge_root_ids(root)), roots_before)  # The root history and head did not move.
                    self.assertEqual(asyncio.run(persisted(root))[1], markers)  # No root marker or intent.
                if restart:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        shape = shape_of(asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))[1], 0)
                        self.assertEqual(shape, oracle["shape"])
                        if mode == "pause":
                            status, frames = request(runtime, resume="ok")
                            self.assertEqual(self.terminal(frames)["output"], oracle["final"])
                    return
                shape = shape_of(asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))[1], 0)
                self.assertEqual(shape, oracle["shape"])
                if mode == "pause":
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = request(runtime, resume="ok")
                        self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_subgraph_historical_edit_idle_root_matches_native(self):
            """SUBGRAPH-HISTORICAL-EDIT-IDLE-ROOT-MATCHES-NATIVE"""
            for own in (True, False):
                self.historical(own, "idle")

        def test_subgraph_historical_edit_at_pause_then_resume_matches_native(self):
            """SUBGRAPH-HISTORICAL-EDIT-AT-PAUSE-THEN-RESUME-MATCHES-NATIVE"""
            for own in (True, False):
                self.historical(own, "pause")

        def test_subgraph_historical_edit_across_restart(self):
            """SUBGRAPH-HISTORICAL-EDIT-ACROSS-RESTART"""
            for own in (True, False):
                self.historical(own, "pause", restart=True)

        def test_foreign_namespace_id_or_root_id_or_unknown_id_is_refused_with_nothing_written(self):
            """FOREIGN-ID-REFUSED-NOTHING-WRITTEN"""
            source = history_source(True)
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    request(runtime, resume="ok")
                    namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                    root_ids = asyncio.run(bridge_root_ids(root))
                    for selected in (root_ids[0], root_ids[-1], "not-the-root-head", "1f000000-0000-6000-8000-000000000000", 7, ""):
                        self.refused_edit(runtime, root, namespace, update=HISTORICAL_EDIT, as_node="draft", checkpoint_id=selected)

        def test_continue_with_a_namespace_stays_refused(self):
            """CONTINUE-WITH-NS-STAYS-REFUSED"""
            source = history_source(True)
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                    self.refused_edit(runtime, root, namespace, update=HISTORICAL_EDIT, as_node="draft", checkpoint_id=history[0][0], **{"continue": True})


        def paused_after_oldest_edit(self, own, runtime, root, source):
            """Pause at ask_a, edit the namespace's oldest checkpoint, answer ask_a: the thread now waits at ask_b.

            Returns (namespace, id of the checkpoint ask_a paused at before the edit), which is now on an abandoned branch."""
            request(runtime)
            namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
            abandoned = [entry[0] for entry in history if entry[3] == ["ask_a"]][0]
            status, frames = request(runtime, identity=True, resume=envelope(
                update=HISTORICAL_EDIT, as_node="draft", checkpoint_ns=namespace, checkpoint_id=history[0][0]))
            self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
            status, frames = request(runtime, resume="A")
            self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "B?"})
            return namespace, abandoned

        def test_subgraph_abandoned_fork_edit_is_refused(self):
            """SUBGRAPH-ABANDONED-FORK-EDIT-REFUSED"""
            for own in (True, False):
                source = ask_source(own)
                with S.project(source, GRAPHS) as root:
                    oracle = asyncio.run(native_ask_final(root / "oracle.sqlite3", source, "native"))
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        namespace, abandoned = self.paused_after_oldest_edit(own, runtime, root, source)
                        # The checkpoint ask_a paused at belongs to a branch the resume left behind: an edit there could not be resumed.
                        self.refused_edit(runtime, root, namespace, update=HISTORICAL_EDIT, as_node="draft", checkpoint_id=abandoned)
                        status, frames = request(runtime, resume="B")
                        self.assertEqual(self.terminal(frames)["output"], oracle)
                        self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])

        def nested_paused_at_ask_b(self, runtime, root, source):
            """Pause at ask_a of the inner graph, edit its oldest checkpoint, answer ask_a: waiting at ask_b.

            Returns (outer namespace, inner namespace, id of the inner checkpoint ask_a paused at, now on an abandoned branch)."""
            request(runtime)
            outer, inner = asyncio.run(bridge_namespaces(root))
            _ns, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable", which=1))
            self.assertEqual(_ns, inner)
            abandoned = [entry[0] for entry in history if entry[3] == ["ask_a"]][0]
            status, frames = request(runtime, identity=True, resume=envelope(
                update=HISTORICAL_EDIT, as_node="draft", checkpoint_ns=inner, checkpoint_id=history[0][0]))
            self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
            status, frames = request(runtime, resume="A")
            self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "B?"})
            return outer, inner, abandoned

        def test_subgraph_nested_abandoned_fork_edit_is_refused(self):
            """SUBGRAPH-NESTED-ABANDONED-FORK-REFUSED"""
            source = nested_ask_source()
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_script(root / "oracle.sqlite3", source, [
                    ("edit", 1, HISTORICAL_EDIT, "draft", 0), ("resume", "A"), ("edit", 0, {"notes": ["outer"]}, None, None), ("resume", "B")]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    outer, inner, abandoned = self.nested_paused_at_ask_b(runtime, root, source)
                    # An update at the outer namespace's head: its pause is now proven through the chain of update heads.
                    status, frames = request(runtime, identity=True, resume=envelope(update={"notes": ["outer"]}, checkpoint_ns=outer))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                    # The checkpoint ask_a paused at belongs to a branch the resume left behind: an edit there could not be resumed.
                    self.refused_edit(runtime, root, inner, update=HISTORICAL_EDIT, as_node="draft", checkpoint_id=abandoned)
                    status, frames = request(runtime, resume="B")
                    # Natively the outer edit re-schedules the inner graph, which asks again: the same pause, not a final answer.
                    self.assertEqual(oracle[-1][0], "interrupt")
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], oracle[-1][1])
                    self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])

        def test_subgraph_edit_under_a_replay_marker_is_refused(self):
            """SUBGRAPH-EDIT-UNDER-REPLAY-REFUSED"""
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                # The pause is inside the namespace the edit names: `sb` in `sub` asks, and the answer finishes the run and leaves an
                # idle head. The replay anchor then names the root checkpoint whose pending task is that namespace's paused child.
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Inner?"})
                    status, frames = request(runtime, resume="answer")
                    self.assertEqual(self.terminal(frames, "final")["output"]["steps"][-1], "last")
                    checkpoint = asyncio.run(root_checkpoint_before(root, "sub"))
                    head = asyncio.run(bridge_root_ids(root))[0]
                    marker = scope(root) / "replay-interrupt.json"
                    marker.write_text(json.dumps(["stable", checkpoint, head]))
                    namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), SUBGRAPH_SOURCE, "stable"))
                    self.assertTrue(namespace.startswith("sub:"), namespace)
                    before = marker.read_bytes()
                    # The resume would prove the replayed pause in this namespace, while the edit would be proven against the idle head:
                    # refused before any write, because the two proofs would not be about the same pause.
                    persisted_before = asyncio.run(persisted(root))
                    status, frames = request(runtime, identity=True, resume=envelope(checkpoint_ns=namespace, update=EDIT, as_node="sa",
                                                                                    checkpoint_id=history[0][0]))
                    error = self.terminal(frames, "error")
                    self.assertEqual(error["code"], "invalid_state_update", frames)
                    self.assertEqual(error["message"], "A subgraph checkpoint cannot be edited while a replayed pause is waiting", frames)
                    self.assertEqual(asyncio.run(persisted(root)), persisted_before)
                    self.assertEqual(marker.read_bytes(), before)
                    self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])

        def test_subgraph_fork_budget_is_undecided_not_refused(self):
            """SUBGRAPH-FORK-BUDGET-UNDECIDED"""
            from unittest.mock import patch
            source = ask_source(True)
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_ask_final(root / "oracle.sqlite3", source, "native"))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                    status, frames = request(runtime, identity=True, resume=envelope(
                        update=HISTORICAL_EDIT, as_node="draft", checkpoint_ns=namespace, checkpoint_id=history[0][0]))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                child_env = S.HARNESS.child_env

                def starved_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_FORK_WALK_SECONDS": "0"}

                before = asyncio.run(persisted(root))
                with patch.object(S.HARNESS, "child_env", side_effect=starved_env), S.child(root) as starved:
                    self.ready(starved, ["chosen"])
                    status, frames = request(starved, resume="A")
                    # Running out of time inside the fork proof decides nothing: a retryable error, and no refusal marker.
                    error = self.terminal(frames, "error")
                    self.assertEqual(error["code"], "pause_proof_timeout", frames)
                self.assertEqual(asyncio.run(persisted(root)), before)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, resume="A")
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "B?"})
                    status, frames = request(restarted, resume="B")
                    self.assertEqual(self.terminal(frames)["output"], oracle)

        def test_subgraph_edit_with_bad_keys_answers_its_own_code_when_the_proof_has_no_time(self):
            """SUBGRAPH-FLAG-NOT-STALE"""
            from unittest.mock import patch
            source = ask_source(True)
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace, history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                child_env = S.HARNESS.child_env

                def starved_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_FORK_WALK_SECONDS": "0"}

                with patch.object(S.HARNESS, "child_env", side_effect=starved_env), S.child(root) as starved:
                    self.ready(starved, ["chosen"])
                    # A key the subgraph does not have is invalid whatever the proof's budget: its own code, nothing written.
                    self.refused_edit(starved, root, namespace, update={"nope": 1}, as_node="draft", checkpoint_id=history[0][0])
                    # A valid edit with no time to prove its pause is undecided, not refused.
                    self.refused_edit(starved, root, namespace, codes=("pause_proof_timeout",),
                                      update=HISTORICAL_EDIT, as_node="draft", checkpoint_id=history[0][0])

        def test_subgraph_resume_undecided_through_the_edit_chain_walk_is_retryable(self):
            """SUBGRAPH-CHAIN-RESUME-UNDECIDED (guard)"""
            from unittest.mock import patch
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_edit_plan(root / "oracle.sqlite3", SUBGRAPH_SOURCE, "native", [(0, EDIT, "sa")]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                child_env = S.HARNESS.child_env

                def starved_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": "0"}

                before = asyncio.run(persisted(root))
                with patch.object(S.HARNESS, "child_env", side_effect=starved_env), S.child(root) as starved:
                    self.ready(starved, ["chosen"])
                    status, frames = request(starved, resume="R")
                    self.assertEqual(self.terminal(frames, "error")["code"], "pause_proof_timeout", frames)
                self.assertEqual(asyncio.run(persisted(root)), before)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, resume="R")
                    self.assertEqual(self.terminal(frames)["output"], oracle["final"])

        def test_root_edit_at_a_pause_whose_chain_walk_has_no_time_is_undecided(self):
            """ROOT-EDIT-CHAIN-WALK-UNDECIDED"""
            from unittest.mock import patch
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                child_env = S.HARNESS.child_env

                def starved_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": "0"}

                before = asyncio.run(persisted(root))
                # C73: root pause proof runs before edit validation, even for an undeclared key.
                invalid = envelope(update={"nope": 1}, as_node="sub")
                with patch.object(S.HARNESS, "child_env", side_effect=starved_env), S.child(root) as starved:
                    self.ready(starved, ["chosen"])
                    # The pause is proven through the namespace's edit chain: with no time left it is undecided, not unsupported.
                    for edit in (envelope(update={"total": 5}, as_node="sub"), invalid):
                        status, frames = request(starved, identity=True, resume=edit)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, "error")["code"], "pause_proof_timeout", frames)
                        self.assertEqual(asyncio.run(persisted(root)), before)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, identity=True, resume=invalid)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "invalid_state_update", frames)
                    self.assertEqual(asyncio.run(persisted(root)), before)

        def test_subgraph_bare_name_with_the_root_head_id_is_refused(self):
            """SUBGRAPH-BARE-NAME-ROOT-HEAD-ID-REFUSED (guard)"""
            source = ask_source(True)
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace, _history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                    self.assertNotIn(":", namespace)  # A checkpointer=True child is named by its bare name.
                    head = asyncio.run(bridge_root_ids(root))[0]
                    self.refused_edit(runtime, root, namespace, update=HISTORICAL_EDIT, as_node="draft", checkpoint_id=head)

        def test_root_edit_proofs_share_one_budget_and_run_out_undecided(self):
            """ROOT-EDIT-ONE-BUDGET-UNDECIDED"""
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                # A root edit at a pause proven through the namespace's edit chain proves it twice: as a resume would, then on the
                # edit's own selection. On a clock that moves 1 s per reading, a 2 s budget covers the first proof and not the second.
                # One budget for the request leaves the second proof undecided; a fresh budget for it would let the edit write.
                # Both runs use the one project: its checkpoints sit in the deployment's Postgres schema in that mode, which a copy of the
                # project's files does not carry. The undecided run writes nothing, so the run with the whole budget finds the same head.
                before = asyncio.run(persisted(root))
                self.assertEqual(asyncio.run(timed_root_edit(root, 1, 2)), "undecided")
                self.assertEqual(asyncio.run(persisted(root)), before)
                # With the whole budget the same edit is admitted.
                self.assertEqual(asyncio.run(timed_root_edit(root, 1, 1000)), "edited")

        def test_post_run_proof_has_its_own_budget_after_the_pre_run_proof_spent_it(self):
            """POST-RUN-PROOF-OWN-BUDGET (guard)"""
            with S.project(TWICE_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Inner1?"})
                    namespace = asyncio.run(bridge_namespace(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                # The resume proves its pause through the namespace's edit chain. On a clock that moves 1 s per reading, a 2 s budget covers
                # that one proof and leaves nothing. The node then pauses again, and the post-run decision on the new pause is made as
                # before: the pause is reported, and no refusal is recorded.
                frames, deadline = asyncio.run(timed_run(root, 1, 2, "R1"))
                self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Inner2?"}, frames)
                # The pre-run proof's budget ended before the graph ran: a spent deadline left set would be read by the next request.
                self.assertIsNone(deadline, frames)
                self.assertIsNone(asyncio.run(persisted(root))[1]["interrupt-refused.json"])
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = request(restarted, resume="R2")
                    self.assertEqual(self.terminal(frames)["output"]["steps"][-1], "last", frames)

        def test_replay_pre_run_proof_budget_ends_before_the_replayed_graph_runs(self):
            """REPLAY-PROOF-BUDGET-ENDS-BEFORE-RUN"""
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                # The head is the namespace-edited pause, so replaying an earlier root checkpoint proves that pause through the edit chain
                # first, which starts the request's deadline. The replayed graph then runs and pauses again; the deadline is gone by then.
                earlier = asyncio.run(bridge_root_ids(root))[-1]
                frames, walked, deadline = asyncio.run(timed_replay(root, 1, 1000, earlier))
                self.assertEqual(len(walked), 1, "the head's pause is proven once before the replay")
                self.assertIsNotNone(walked[0], "the pre-run proof started the request's deadline")
                self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Inner?"}, frames)
                self.assertIsNone(deadline, frames)

        def test_kept_stateless_pause_survives_a_pre_run_pause_proof_timeout(self):
            """KEPT-PAUSE-SURVIVES-PROOF-TIMEOUT"""
            from unittest.mock import patch
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime, thread=None)
                    paused = self.terminal(frames, "interrupt")
                    self.assertEqual(paused["kept"], "paused", frames)
                    kept = paused["threadId"]
                    namespace = asyncio.run(bridge_namespaces(root, kept))[0]
                # No bridge route edits a kept thread and leaves it kept (an edit that completes ends the thread), so the edit chain
                # is written with the SDK's own update_state on the kept thread's saver, as the oracle helpers do.
                asyncio.run(native_edit(root, kept, namespace, EDIT, "sa"))
                self.assertTrue(list(root.rglob("kept-pause.json")), "the kept pause record is on the thread")
                child_env = S.HARNESS.child_env

                def starved_env(*args):
                    return {**child_env(*args), "LANGGRAPH_BRIDGE_TEST_EDIT_CHAIN_WALK_SECONDS": "0"}

                before = asyncio.run(persisted(root, kept))
                with patch.object(S.HARNESS, "child_env", side_effect=starved_env), S.child(root) as starved:
                    self.ready(starved, ["chosen"])
                    status, frames = request(starved, identity=True, thread=kept, resume="R1")
                    self.assertEqual(self.terminal(frames, "error")["code"], "pause_proof_timeout", frames)
                self.assertEqual(asyncio.run(persisted(root, kept)), before)
                self.assertTrue(list(root.rglob("kept-pause.json")), "the kept pause record stays")
                # The same request, with the time it needs, answers the pause.
                with S.child(root) as again:
                    self.ready(again, ["chosen"])
                    status, frames = request(again, thread=kept, resume="R1")
                    self.assertEqual(self.terminal(frames)["output"]["steps"][-1], "last", frames)

        def test_root_edit_through_run_shares_one_budget_and_answers_pause_proof_timeout(self):
            """ROOT-EDIT-RUN-ONE-BUDGET (guard)"""
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    status, frames = request(runtime, identity=True, resume=envelope(update=EDIT, as_node="sa", checkpoint_ns=namespace))
                    self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                # The whole request through run(): a 2 s budget on a 1 s clock covers the first of the root edit's two proofs, not the second.
                before = asyncio.run(persisted(root))
                frames, _deadline = asyncio.run(timed_run(root, 1, 2, envelope(update={"total": 5}, as_node="sub")))
                error = self.terminal(frames, "error")
                self.assertEqual(error["code"], "pause_proof_timeout", frames)
                self.assertEqual(error["message"], S.ADAPTER._PAUSE_PROOF_TIMEOUT_MESSAGE, frames)
                self.assertEqual(asyncio.run(persisted(root)), before)

        def test_subgraph_nested_proofs_share_one_deadline(self):
            """SUBGRAPH-NESTED-ONE-DEADLINE"""
            source = nested_ask_source()
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    outer, inner = asyncio.run(bridge_namespaces(root))
                    for namespace in (inner, outer):
                        status, frames = request(runtime, identity=True, resume=envelope(update={"notes": [namespace]}, checkpoint_ns=namespace))
                        self.assertEqual([frame["kind"] for frame in frames], ["checkpoint", "final"], frames)
                # Both levels hold edit chains. With a 5 s budget on a clock that moves 3 s per reading, the walk of the outer level
                # leaves less than one more reading for the level inside it: one deadline covers both, so the proof is undecided.
                # Given a fresh budget at each level, the inner walk would have ended by itself with an answer.
                self.assertEqual(asyncio.run(timed_resume_proof(root, 3, 5)), (False, True))
                # With the walk's whole budget the same pause is admitted.
                self.assertEqual(asyncio.run(timed_resume_proof(root, 1, 1000)), (True, False))

        def test_subgraph_edit_with_several_root_pauses_is_refused(self):
            """SUBGRAPH-EDIT-SEVERAL-ROOT-PAUSES-REFUSED"""
            with S.project(SIBLING_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    namespace = asyncio.run(bridge_namespaces(root))[0]
                    oldest = asyncio.run(namespace_checkpoint_ids(root, namespace))[0]
                    # Two root pauses are pending (the subgraph's and its sibling's): an edit at an earlier checkpoint is not provable.
                    self.refused_edit(runtime, root, namespace, update=EDIT, as_node="sa", checkpoint_id=oldest)

        def test_subgraph_edit_naming_the_other_namespaces_id_is_refused(self):
            """SUBGRAPH-OTHER-NAMESPACE-ID-REFUSED"""
            source = twin_source()
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    left, right = asyncio.run(persisted_namespaces(root))
                    self.assertEqual({left, right}, {"left", "right"})
                    foreign = asyncio.run(namespace_checkpoint_ids(root, right))[0]
                    own = asyncio.run(namespace_checkpoint_ids(root, left))[0]
                    self.assertNotEqual(foreign, own)
                    self.refused_edit(runtime, root, left, update=HISTORICAL_EDIT, as_node="one", checkpoint_id=foreign)
                    self.refused_edit(runtime, root, right, update=HISTORICAL_EDIT, as_node="one", checkpoint_id=own)

        def test_subgraph_edit_with_an_unknown_id_says_so(self):
            """SUBGRAPH-UNKNOWN-ID-MESSAGE"""
            source = history_source(True)
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    request(runtime)
                    request(runtime, resume="ok")
                    namespace, _history, _roots = asyncio.run(namespace_history(bridge_saver(root, "stable"), source, "stable"))
                    before = asyncio.run(persisted(root))
                    status, frames = request(runtime, identity=True, resume=envelope(
                        update=HISTORICAL_EDIT, as_node="draft", checkpoint_ns=namespace,
                        checkpoint_id="1f000000-0000-6000-8000-000000000000"))
                    error = self.terminal(frames, "error")
                    self.assertEqual(error["code"], "invalid_state_update", frames)
                    self.assertIn("unknown", error["message"].lower())
                    self.assertNotIn("root head moved", error["message"])
                    self.assertEqual(asyncio.run(persisted(root)), before)


    return (ScopeCases,)


def main():
    global S, IDENTITY_TRANSPORT
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all",), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_update_scope_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            identity_transport = Path(args.fixture) / "tests/test_checkpoint_identity_transport.py"
            if S.digest(identity_transport) != IDENTITY_TRANSPORT_SHA256:
                raise RuntimeError("checkpoint_transport_helper_binding_failed")
            identity_spec = importlib.util.spec_from_file_location("_update_scope_identity_transport", identity_transport)
            IDENTITY_TRANSPORT = importlib.util.module_from_spec(identity_spec)
            identity_spec.loader.exec_module(IDENTITY_TRANSPORT)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-update-scope-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__),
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
        print("SETUP_ERROR update_scope_fixture", flush=True)
        raise SystemExit(2)
