"""Breakpoints that reach a node of a subgraph; real pinned SDK/SQLite/child.

Every case runs the same graph twice: once on the plain SDK (an SQLite saver, no Omega code, the saver reopened
for each None-input continuation) and once through the bridge child. The two must agree on each stage's pause or
final, on how often every node ran, and on the SDK's own view of the checkpoint they leave behind: the root
snapshot (next, values, tasks), the declared child snapshots, every checkpoint namespace and its checkpoint
count, and the pending interrupt ids (a static breakpoint has none). No model or external network is used; HTTP
is the existing loopback child fixture. This is not Studio activation, built TypeScript, Docker, or deployment
proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import http.client
import itertools
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import _pg_reads as P  # noqa: E402
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
NAMES = ("first", "last", "sub", "a", "inner", "z", "p", "q", "join", "call")
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(name):
    def execute(state):
        with Path(__file__).with_name(name + "-count").open("a") as counter:
            counter.write("x")
        return {"total": 1, "steps": [name]}
    return execute

def sequence(**options):
    builder = StateGraph(State)
    for name in ("a", "inner", "z"):
        builder.add_node(name, step(name))
    builder.add_edge(START, "a")
    builder.add_edge("a", "inner")
    builder.add_edge("inner", "z")
    builder.add_edge("z", END)
    return builder.compile(**options)

def fan(**options):
    builder = StateGraph(State)
    for name in ("p", "q", "join"):
        builder.add_node(name, step(name))
    builder.add_edge(START, "p")
    builder.add_edge(START, "q")
    builder.add_edge(["p", "q"], "join")
    builder.add_edge("join", END)
    return builder.compile(**options)

def middle(inner_node, **options):
    """A child whose own middle node is a subgraph: root -> child -> grandchild."""
    builder = StateGraph(State)
    builder.add_node("a", step("a"))
    builder.add_node("inner", inner_node)
    builder.add_node("z", step("z"))
    builder.add_edge(START, "a")
    builder.add_edge("a", "inner")
    builder.add_edge("inner", "z")
    builder.add_edge("z", END)
    return builder.compile(**options)

def build(shape, parent, child, saver=None):
    options = dict(child)
    if shape == "fan":
        return fan(checkpointer=saver, **parent)
    if shape in ("nested-mid", "nested-deep"):
        # "nested-mid": the options belong to the child, whose "inner" node is a subgraph.
        # "nested-deep": the options belong to the grandchild.
        node = middle(sequence(**options)) if shape == "nested-deep" else middle(sequence(), **options)
        builder = StateGraph(State)
        builder.add_node("first", step("first"))
        builder.add_node("sub", node)
        builder.add_node("last", step("last"))
        builder.add_edge(START, "first")
        builder.add_edge("first", "sub")
        builder.add_edge("sub", "last")
        builder.add_edge("last", END)
        return builder.compile(checkpointer=saver, **parent)
    inner = (fan if shape.endswith("-fan") else sequence)
    if shape == "inline-true":
        # "call" builds a checkpointer=True graph inside its node and runs it to the end, on every turn.
        builder = StateGraph(State)
        builder.add_node("first", step("first"))
        builder.add_node("call", lambda state: (sequence(checkpointer=True).invoke(state), step("call")(state))[1])
        builder.add_node("last", step("last"))
        builder.add_edge(START, "first")
        builder.add_edge("first", "call")
        builder.add_edge("call", "last")
        builder.add_edge("last", END)
        return builder.compile(checkpointer=saver, **parent)
    if shape == "nested-hidden-true":
        # root -> declared child (its options) whose "call" node builds a checkpointer=True graph with a breakpoint.
        def call(state):
            with Path(__file__).with_name("call-count").open("a") as counter:
                counter.write("x")
            sequence(interrupt_before=["inner"], checkpointer=True).invoke(state)
            return {"total": 1, "steps": ["call"]}
        mid = StateGraph(State)
        mid.add_node("a", step("a"))
        mid.add_node("call", call)
        mid.add_node("z", step("z"))
        mid.add_edge(START, "a")
        mid.add_edge("a", "call")
        mid.add_edge("call", "z")
        mid.add_edge("z", END)
        builder = StateGraph(State)
        builder.add_node("first", step("first"))
        builder.add_node("sub", mid.compile(**options))
        builder.add_node("last", step("last"))
        builder.add_edge(START, "first")
        builder.add_edge("first", "sub")
        builder.add_edge("sub", "last")
        builder.add_edge("last", END)
        return builder.compile(checkpointer=saver, **parent)
    if shape == "superstep":
        # "call" builds and runs a graph inline and completes; "sub" is a declared child with its own breakpoint.
        builder = StateGraph(State)
        builder.add_node("first", step("first"))
        builder.add_node("call", lambda state: (sequence().invoke(state), step("call")(state))[1])
        builder.add_node("sub", sequence(**options))
        builder.add_node("last", step("last"))
        builder.add_edge(START, "first")
        builder.add_edge("first", "call")
        builder.add_edge("first", "sub")
        builder.add_edge(["call", "sub"], "last")
        builder.add_edge("last", END)
        return builder.compile(checkpointer=saver, **parent)
    if shape in ("two-children", "static-and-dynamic"):
        def ask(state):
            return {"steps": [interrupt({"question": "Root?"})]}

        builder = StateGraph(State)
        builder.add_node("sub", sequence(**options))
        builder.add_node("other", sequence(**options) if shape == "two-children" else ask)
        for name in ("sub", "other"):
            builder.add_edge(START, name)
            builder.add_edge(name, END)
        return builder.compile(checkpointer=saver, **parent)
    if shape.startswith("runtime"):
        graph = None if shape.startswith("runtime-built") else inner(**options)
        def call(state):
            with Path(__file__).with_name("sub-count").open("a") as counter:
                counter.write("x")
            # "runtime-built": the child exists only while the node runs, so no one can discover it from the parent.
            # "-true" and "-saver": that graph keeps its own checkpoints (checkpointer=True, or an in-memory saver).
            extra = {"checkpointer": True} if shape.endswith("-true") else {"checkpointer": InMemorySaver()} if shape.endswith("-saver") else {}
            (graph or inner(**options, **extra)).invoke(state)
            return {"total": 1, "steps": ["sub"]}
        node = call
    else:
        node = inner(**options)
    builder = StateGraph(State)
    builder.add_node("first", step("first"))
    builder.add_node("sub", node)
    builder.add_node("last", step("last"))
    builder.add_edge(START, "first")
    builder.add_edge("first", "sub")
    builder.add_edge("sub", "last")
    builder.add_edge("last", END)
    return builder.compile(checkpointer=saver, **parent)
'''
OPTION_KEYS = {"interrupt_before": "interruptBefore", "interrupt_after": "interruptAfter", "durability": "durability"}
ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def source(shape, parent, child):
    return SOURCE + "agent = build(%r, %r, %r)\n" % (shape, parent, child)


def counts(root):
    return {name: len((root / (name + "-count")).read_text())
            if (root / (name + "-count")).is_file() else 0 for name in NAMES}


def norm(value):
    return ID.sub("<id>", json.dumps(value, sort_keys=True, default=str))


async def snapshot(graph, saver, thread):
    """The SDK's own view of the thread HEAD and its history, normalised for run-unique ids."""
    config = {"configurable": {"thread_id": thread}}

    def view(state, depth=0):
        return {"next": list(state.next), "values": state.values,
                "tasks": [{"name": task.name, "path": [str(part) for part in task.path],
                           "interrupts": [ID.sub("<id>", item.id) for item in task.interrupts],
                           "child": view(task.state, depth + 1) if task.state is not None and hasattr(task.state, "tasks") else None}
                          for task in state.tasks],
                "ns": ID.sub("<id>", state.config["configurable"].get("checkpoint_ns", ""))}
    state = await graph.aget_state(config, subgraphs=True)
    namespaces = {}
    async for item in saver.alist(config):
        key = ID.sub("<id>", item.config["configurable"].get("checkpoint_ns", ""))
        namespaces[key] = namespaces.get(key, 0) + 1

    def ids(state):
        return [item.id for task in state.tasks for item in task.interrupts] + [
            found for task in state.tasks if task.state is not None and hasattr(task.state, "tasks") for found in ids(task.state)]
    return {"head": view(state), "namespaces": namespaces, "interrupt_ids": [ID.sub("<id>", item) for item in ids(state)]}


async def direct_replay(graph, state, checkpoint):
    stream = S.ADAPTER.replay(graph, None, state, checkpoint_id=checkpoint)
    try:
        return [frame async for frame in stream]
    finally:
        await stream.aclose()


async def head_before(graph, saver, thread, node):
    """The id of the oldest root checkpoint whose next node is `node`: the root state a replay can start from."""
    found = None
    async for state in graph.aget_state_history({"configurable": {"thread_id": thread}}):
        if tuple(state.next) == (node,) and state.config["configurable"].get("checkpoint_ns", "") == "":
            found = state.config["configurable"]["checkpoint_id"]
    return found


async def child_checkpoint(saver, step):
    """(namespace, id) of the declared child's checkpoint at `step`."""
    found = None
    async for item in saver.alist({"configurable": {"thread_id": "stable"}}):
        configurable = item.config["configurable"]
        if configurable["checkpoint_ns"].startswith("sub:") and "|" not in configurable["checkpoint_ns"] and item.metadata.get("step") == step:
            found = (configurable["checkpoint_ns"], configurable["checkpoint_id"])
    return found


async def native_replay(root, shape, parent, child, stages, child_step=None):
    """Run the graph to its end, replay from the root checkpoint before `sub`, then continue; a row per replay stage."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    build = load(root, shape, parent, child)
    rows = []
    async with AsyncSqliteSaver.from_conn_string(str(root / "native.sqlite3")) as saver:
        graph = build(shape, parent, child, saver)
        config = {"configurable": {"thread_id": "stable"}}
        await graph.ainvoke(S.INPUT, config, durability="sync")
        while (await graph.aget_state(config)).next:
            await graph.ainvoke(None, config, durability="sync")
        checkpoint = await head_before(graph, saver, "stable", "sub")
        namespace = ""
        if child_step is not None:
            namespace, checkpoint = await child_checkpoint(saver, child_step)
        counts_before = counts(root)
    for index in range(stages):
        async with AsyncSqliteSaver.from_conn_string(str(root / "native.sqlite3")) as saver:
            graph = build(shape, parent, child, saver)
            at = {"configurable": {"thread_id": "stable", **({"checkpoint_id": checkpoint, "checkpoint_ns": namespace} if index == 0 else {})}}
            await graph.ainvoke(None, at, durability="sync")
            rows.append({"snapshot": await snapshot(graph, saver, "stable"),
                         "counts": {name: count - counts_before[name] for name, count in counts(root).items()}})
    return rows, counts_before


async def bridge_child_checkpoint(root, step):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    async with P.checkpoint_saver(root.joinpath(".data", *parts, "checkpoints.sqlite3")) as saver:
        return await child_checkpoint(saver, step)


async def native_turns(root, shape, parent, child, kinds, options=()):
    """Run the graph on the plain SDK: "new" starts a turn with the input, "continue" resumes; a row per stage."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    build = load(root, shape, parent, child)
    rows = []
    for index, kind in enumerate(kinds):
        async with AsyncSqliteSaver.from_conn_string(str(root / "native.sqlite3")) as saver:
            graph = build(shape, parent, child, saver)
            config = {"configurable": {"thread_id": "stable"}}
            await graph.ainvoke(S.INPUT if kind == "new" else None, config, **{"durability": "sync", **dict(options[index] if options else {})})
            rows.append({"snapshot": await snapshot(graph, saver, "stable"), "counts": counts(root)})
    return rows


async def bridge_checkpoint(root, shape, child, node):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    build = load(root, shape, {}, child)
    async with P.checkpoint_saver(root.joinpath(".data", *parts, "checkpoints.sqlite3")) as saver:
        return await head_before(build(shape, {}, child, saver), saver, "stable", node)


def load(root, shape, parent, child):
    namespace = {"__file__": str(root / "selected.py"), "__name__": "oracle_graph"}
    exec(compile(source(shape, parent, child), str(root / "selected.py"), "exec", dont_inherit=True), namespace)
    return namespace["build"]


async def native_run(root, shape, parent, child, stages, perrun):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    build = load(root, shape, parent, child)
    rows = []
    for index in range(stages):
        async with AsyncSqliteSaver.from_conn_string(str(root / "native.sqlite3")) as saver:
            graph = build(shape, parent, child, saver)
            config = {"configurable": {"thread_id": "stable"}}
            options = perrun if index == 0 else {}
            await graph.ainvoke(S.INPUT if index == 0 else None, config, **{"durability": "sync", **options})
            rows.append({"snapshot": await snapshot(graph, saver, "stable"), "counts": counts(root)})
    return rows


async def bridge_view(root, shape, parent, child, thread="stable"):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if P.is_pg():
        if not P.thread_checkpoint_rows(database, thread):
            return None
    elif not database.is_file():
        return None
    build = load(root, shape, parent, child)
    async with P.checkpoint_saver(database) as saver:
        return await snapshot(build(shape, parent, child, saver), saver, thread)


def run_request(runtime, resume=None, **breakpoints):
    return runtime.request("POST", "runs", {
        "runId": "child-breakpoints-" + secrets.token_hex(12), "entryId": "chosen",
        "threadId": "stable", "input": S.INPUT, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True, **breakpoints})


def pending_ids(runtime):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/pending-interrupts",
                           json.dumps({"entryId": "chosen", "thread_id": "stable"}).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


# (name, shape, compiled parent options, compiled child options, per-run options, expected stage terminals).
# A terminal is the breakpoint the bridge reports, or None for a run that completes. The last stage always completes.
BEFORE_SUB = {"breakpoint": "before", "node": "sub"}
AFTER_SUB = {"breakpoint": "after", "node": "sub"}
BEFORE_INNER = {"breakpoint": "before", "node": "inner"}
AFTER_INNER = {"breakpoint": "after", "node": "inner"}
BEFORE_A = {"breakpoint": "before", "node": "a"}
AFTER_A = {"breakpoint": "after", "node": "a"}
AFTER_Z = {"breakpoint": "after", "node": "z"}
CASES = (
    ("declared_subgraph_node_before", "declared", {"interrupt_before": ["sub"]}, {}, {}, (BEFORE_SUB, None)),
    ("declared_subgraph_node_after", "declared", {"interrupt_after": ["sub"]}, {}, {}, (AFTER_SUB, None)),
    ("child_compiled_before_own_checkpointer_none", "declared", {}, {"interrupt_before": ["inner"]}, {}, (BEFORE_INNER, None)),
    ("child_compiled_after_own_checkpointer_none", "declared", {}, {"interrupt_after": ["inner"]}, {}, (AFTER_INNER, None)),
    ("child_compiled_before_own_checkpointer_true", "declared", {}, {"interrupt_before": ["inner"], "checkpointer": True}, {}, (BEFORE_INNER, None)),
    ("child_compiled_after_own_checkpointer_true", "declared", {}, {"interrupt_after": ["inner"], "checkpointer": True}, {}, (AFTER_INNER, None)),
    ("per_run_before_names_a_subgraph_only_node", "declared", {}, {}, {"interrupt_before": ["inner"]}, (None,)),
    ("per_run_after_names_a_subgraph_only_node", "declared", {}, {"checkpointer": True}, {"interrupt_after": ["inner"]}, (None,)),
    ("per_run_names_a_parent_node_and_a_subgraph_only_node", "declared", {}, {}, {"interrupt_before": ["inner", "sub"]}, (BEFORE_SUB, None)),
    ("multi_node_before_in_one_superstep", "fan", {"interrupt_before": ["p", "q"]}, {}, {}, ({"breakpoint": "before", "node": "p"}, None)),
    ("multi_node_after_in_one_superstep", "fan", {"interrupt_after": ["p", "q"]}, {}, {}, ({"breakpoint": "after", "node": "p"}, None)),
    ("multi_node_before_in_one_superstep_of_a_child", "declared-fan", {}, {"interrupt_before": ["p", "q"]},
     {}, ({"breakpoint": "before", "node": "p"}, None)),
    ("multi_node_after_in_one_superstep_of_a_child", "declared-fan", {}, {"interrupt_after": ["p", "q"]},
     {}, ({"breakpoint": "after", "node": "p"}, None)),
    ("runtime_child_compiled_before", "runtime", {}, {"interrupt_before": ["inner"]}, {}, (BEFORE_INNER, None)),
    ("runtime_child_compiled_after", "runtime", {}, {"interrupt_after": ["inner"]}, {}, (AFTER_INNER, None)),
    ("runtime_child_per_run_before_is_not_applied", "runtime", {}, {}, {"interrupt_before": ["inner"]}, (None,)),
    # A child whose breakpoint node is itself a subgraph, and a breakpoint two subgraphs deep.
    ("child_before_a_node_that_is_a_subgraph", "nested-mid", {}, {"interrupt_before": ["inner"]}, {}, (BEFORE_INNER, None)),
    ("child_after_a_node_that_is_a_subgraph", "nested-mid", {}, {"interrupt_after": ["inner"]}, {}, (AFTER_INNER, None)),
    ("grandchild_before", "nested-deep", {}, {"interrupt_before": ["inner"]}, {}, (BEFORE_INNER, None)),
    ("grandchild_after", "nested-deep", {}, {"interrupt_after": ["inner"]}, {}, (AFTER_INNER, None)),
    ("grandchild_before_every_node", "nested-deep", {}, {"interrupt_before": "*"}, {},
     ({"breakpoint": "before", "node": "a"}, BEFORE_INNER, {"breakpoint": "before", "node": "z"}, None)),
    # An interrupt_after that follows a child's last node leaves it with nothing next.
    ("child_after_its_last_node", "declared", {}, {"interrupt_after": ["z"]}, {}, ({"breakpoint": "after", "node": "z"}, None)),
    ("child_after_every_node", "declared", {}, {"interrupt_after": "*"}, {},
     (AFTER_A, AFTER_INNER, {"breakpoint": "after", "node": "z"}, None)),
    # One checkpoint can be both before and after a node: each pause is labelled from the child's own state.
    ("child_before_and_after_every_node", "declared", {}, {"interrupt_before": "*", "interrupt_after": "*"}, {},
     (BEFORE_A, AFTER_A, AFTER_INNER, {"breakpoint": "after", "node": "z"}, None)),
    # A checkpointer=True child paused after its last node, with and without a root breakpoint before it.
    ("checkpointer_true_child_after_its_last_node", "declared", {}, {"checkpointer": True, "interrupt_after": ["z"]}, {}, (AFTER_Z, None)),
    ("checkpointer_true_child_after_its_last_node_with_a_root_breakpoint_before_it", "declared", {"interrupt_before": ["sub"]},
     {"checkpointer": True, "interrupt_after": ["z"]}, {}, (BEFORE_SUB, AFTER_Z, None)),
    ("checkpointer_true_child_after_its_last_node_with_a_per_run_root_breakpoint_before_it", "declared", {},
     {"checkpointer": True, "interrupt_after": ["z"]}, {"interrupt_before": ["sub"]}, (BEFORE_SUB, AFTER_Z, None)),
    ("checkpointer_true_child_after_its_last_node_with_a_root_breakpoint_before_every_node", "declared", {"interrupt_before": "*"},
     {"checkpointer": True, "interrupt_after": ["z"]}, {}, ({"breakpoint": "before", "node": "first"}, BEFORE_SUB, AFTER_Z, {"breakpoint": "before", "node": "last"}, None)),
    # A completed sibling that ran a graph built inside its node is not a paused child.
    ("completed_sibling_that_ran_an_inline_graph", "superstep", {}, {"interrupt_before": ["inner"]}, {}, (BEFORE_INNER, None)),
    # Durability "exit" saves the checkpoints only when the run ends: a child pause is read the same way.
    ("child_before_a_node_with_exit_durability", "declared", {}, {"interrupt_before": ["inner"]}, {"durability": "exit"}, (BEFORE_INNER, None)),
    ("child_before_and_after_every_node_with_exit_durability", "declared", {}, {"interrupt_before": "*", "interrupt_after": "*"},
     {"durability": "exit"}, (BEFORE_A, AFTER_A, AFTER_INNER, AFTER_Z, None)),
    # A child that keeps its own checkpoints (checkpointer=True) lives at the bare node name; it is not a started child.
    ("root_before_a_node_that_is_a_checkpointer_true_subgraph", "declared", {"interrupt_before": ["sub"]}, {"checkpointer": True}, {}, (BEFORE_SUB, None)),
    ("root_before_a_later_node_with_a_checkpointer_true_subgraph", "declared", {"interrupt_before": ["last"]}, {"checkpointer": True}, {},
     ({"breakpoint": "before", "node": "last"}, None)),
)


RESTARTED = ("child_before_a_node_that_is_a_subgraph", "grandchild_before", "child_after_its_last_node", "child_before_and_after_every_node")


def cases():
    class ChildBreakpoints(S.Assertions):
        def test_B142_multiple_or_mixed_pauses_do_not_get_one_static_path(self):
            child = {"interrupt_before": ["inner"]}

            async def check_attribution(root, shape):
                parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
                async with P.checkpoint_saver(root.joinpath(".data", *parts, "checkpoints.sqlite3")) as saver:
                    graph = load(root, shape, {}, child)(shape, {}, child, saver)
                    state = await graph.aget_state({"configurable": {"thread_id": "stable"}}, subgraphs=True)
                    self.assertIsNone(await S.ADAPTER._child_breakpoint(graph, graph, saver, state))
                    return state

            for shape in ("two-children", "static-and-dynamic"):
                with self.subTest(shape=shape), S.project(source(shape, {}, child), GRAPHS) as root:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = run_request(runtime, pauseMarker=True)
                        self.assertEqual(status, 200)
                    snapshot = asyncio.run(check_attribution(root, shape))
                    self.assertCountEqual(snapshot.next, ["sub", "other"])
                    tasks = {task.name: task for task in snapshot.tasks}
                    self.assertEqual(tasks["sub"].state.next, ("inner",))
                    if shape == "two-children":
                        self.assertEqual(tasks["other"].state.next, ("inner",))
                        self.assertFalse(any(task.interrupts for task in tasks.values()))
                        self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                    else:
                        pause, = tasks["other"].interrupts
                        self.assertEqual(pause.value, {"question": "Root?"})
                        self.assertEqual(self.terminal(frames, "interrupt"), {
                            "kind": "interrupt", "pause": "interrupt",
                            "value": [{"id": pause.id, "value": pause.value}],
                        })
                    self.assertFalse(list((root / ".data").rglob("static-interrupt.json")))

        def test_B143_child_attribution_requires_integer_step_and_breakpoint_match(self):
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

            async def check(root):
                child = {"interrupt_before": ["inner"], "interrupt_after": ["z"]}
                async with AsyncSqliteSaver.from_conn_string(":memory:") as saver:
                    graph = load(root, "declared", {}, child)("declared", {}, child, saver)
                    config = {"configurable": {"thread_id": "stable"}}
                    await graph.ainvoke(S.INPUT, config, durability="sync")
                    snapshot = await graph.aget_state(config, subgraphs=True)
                    task, = snapshot.tasks
                    nested = task.state
                    self.assertIsInstance(nested.metadata["step"], int)
                    self.assertEqual(await S.ADAPTER._child_breakpoint(graph, graph, saver, snapshot), BEFORE_INNER)
                    missing_step = {key: value for key, value in nested.metadata.items() if key != "step"}
                    for label, altered in (
                        ("missing step", nested._replace(metadata=missing_step)),
                        ("string step", nested._replace(metadata={**nested.metadata, "step": str(nested.metadata["step"])})),
                        ("unmatched before and after", nested._replace(next=("a",))),
                    ):
                        with self.subTest(snapshot=label):
                            synthetic = snapshot._replace(tasks=(task._replace(state=altered),))
                            self.assertIsNone(await S.ADAPTER._child_breakpoint(graph, graph, saver, synthetic))

            with S.project() as root:
                asyncio.run(check(root))

        def check(self, name, shape, parent, child, perrun, terminals, restart=False):
            stages = len(terminals)
            with S.project(source(shape, parent, child), GRAPHS) as root:
                (root / "oracle").mkdir()
                oracle_root = root / "oracle"
                # The oracle runs the same source from its own directory so its node counters stay separate.
                (oracle_root / "selected.py").write_text(source(shape, parent, child), encoding="utf-8")
                native = asyncio.run(native_run(oracle_root, shape, parent, child, stages, perrun))
                for index, row in enumerate(native):  # The oracle itself must pause exactly where the case says.
                    self.assertEqual(bool(row["snapshot"]["head"]["next"]), terminals[index] is not None, (name, index))
                bridge_options = {OPTION_KEYS[key]: value for key, value in perrun.items()}
                with contextlib.ExitStack() as stack:
                    holder = None
                    for index, expected in enumerate(native):
                        if holder is None or restart:
                            if holder is not None:
                                stack.close()
                            holder = stack.enter_context(S.child(root))
                            self.ready(holder, ["chosen"])
                        status, frames = run_request(holder, None if index == 0 else True,
                                                     **(bridge_options if index == 0 else {}))
                        self.assertEqual(status, 200, (name, index))
                        for frame in frames:
                            S.REGISTRY.validate_frame(frame)
                        if frames and frames[-1]["kind"] == "error":
                            self.fail((name, index, frames[-1].get("code"), frames[-1].get("message")))
                        if terminals[index] is None:
                            self.assertEqual(self.terminal(frames)["output"],
                                             expected["snapshot"]["head"]["values"], (name, index))
                        else:
                            self.assertEqual(self.terminal(frames, "interrupt")["value"], terminals[index], (name, index))
                        # The continuation marker always describes the pause just reported, and a run's end leaves none.
                        marker = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}),
                                               "static-interrupt.json")
                        if terminals[index] is None:
                            self.assertFalse(marker.exists(), (name, index, "marker"))
                        else:
                            self.assertEqual(json.loads(marker.read_text())[2], terminals[index], (name, index, "marker"))
                        view = asyncio.run(bridge_view(root, shape, parent, child))
                        self.assertEqual(view, expected["snapshot"], (name, index, "snapshot"))
                        self.assertEqual(counts(root), expected["counts"], (name, index, "counts"))
                        status, reply = pending_ids(holder)
                        self.assertEqual(status, 200)
                        self.assertEqual([ID.sub("<id>", item["id"]) for item in reply["interrupts"]],
                                         expected["snapshot"]["interrupt_ids"], (name, index, "pending"))

        # Generated below: one test per case, so every difference from native fails by name.

    def make(case, restart):
        def test(self):
            self.check(*case, restart=restart)
        return test
    for case in CASES:
        setattr(ChildBreakpoints, "test_" + case[0] + "_matches_native", make(case, False))
    for case in CASES[:2] + CASES[2:4] + CASES[13:15] + tuple(c for c in CASES if c[0] in RESTARTED):
        setattr(ChildBreakpoints, "test_" + case[0] + "_matches_native_across_child_restarts", make(case, True))
    class HiddenChildRefusals(S.Assertions):
        """A child graph built inside a node call is invisible to the bridge: its nodes and compiled breakpoints
        cannot be read, so Studio cannot be told which node it paused at. The refusal is typed and changes nothing."""

        def test_a_static_pause_in_a_child_built_inside_a_node_is_refused_and_leaves_the_thread_alone(self):
            for when in ("before", "after"):
                child = {"interrupt_" + when: ["inner"]}
                with S.project(source("runtime-built", {}, child), GRAPHS) as root:
                    (root / "oracle").mkdir()
                    (root / "oracle" / "selected.py").write_text(source("runtime-built", {}, child), encoding="utf-8")
                    native, = asyncio.run(native_run(root / "oracle", "runtime-built", {}, child, 1, {}))
                    self.assertEqual(native["snapshot"]["head"]["next"], ["sub"])
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for resume in (None, True, True):
                            status, frames = run_request(runtime, resume)
                            self.assertEqual(status, 200)
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                            self.assertEqual(asyncio.run(bridge_view(root, "runtime-built", {}, child)), native["snapshot"])
                            self.assertEqual(counts(root), native["counts"])

        def test_a_root_pause_before_the_node_that_builds_the_child_never_admits_the_childs_own_pause(self):
            self.hidden_after_a_root_pause("runtime-built")

        def test_a_root_pause_before_a_node_that_builds_a_checkpointer_true_child_never_admits_its_pause(self):
            self.hidden_after_a_root_pause("runtime-built-true")

        def test_a_root_pause_before_a_node_that_builds_a_child_with_its_own_saver_never_admits_its_pause(self):
            self.hidden_after_a_root_pause("runtime-built-saver")

        def test_a_child_with_its_own_saver_built_inside_a_node_is_refused_without_a_root_pause(self):
            child = {"interrupt_before": ["inner"]}
            for shape in ("runtime-built-true", "runtime-built-saver"):
                with S.project(source(shape, {}, child), GRAPHS) as root:
                    (root / "oracle").mkdir()
                    (root / "oracle" / "selected.py").write_text(source(shape, {}, child), encoding="utf-8")
                    native, = asyncio.run(native_run(root / "oracle", shape, {}, child, 1, {}))
                    self.assertEqual(native["snapshot"]["head"]["next"], ["sub"])
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for resume in (None, True):
                            status, frames = run_request(runtime, resume)
                            self.assertEqual(status, 200)
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt", shape)
                            self.assertEqual(asyncio.run(bridge_view(root, shape, {}, child)), native["snapshot"], shape)
                            self.assertEqual(counts(root)["inner"], 0)

        def hidden_after_a_root_pause(self, shape):
            parent, child = {"interrupt_before": ["sub"]}, {"interrupt_before": ["inner"]}
            with S.project(source(shape, parent, child), GRAPHS) as root:
                (root / "oracle").mkdir()
                (root / "oracle" / "selected.py").write_text(source(shape, parent, child), encoding="utf-8")
                first, second = asyncio.run(native_run(root / "oracle", shape, parent, child, 2, {}))
                self.assertEqual(first["snapshot"]["head"]["next"], ["sub"])
                self.assertEqual(second["snapshot"]["head"]["next"], ["sub"])
                with contextlib.ExitStack() as stack:
                    for index in range(4):
                        # A restart between every request: the refusal must not depend on child memory.
                        stack.close()
                        runtime = stack.enter_context(S.child(root))
                        self.ready(runtime, ["chosen"])
                        status, frames = run_request(runtime, None if index == 0 else True)
                        self.assertEqual(status, 200)
                        if index == 0:
                            self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_SUB)
                        else:
                            # The node ran and its child paused inside it: that pause cannot be proven, so it is refused
                            # and the thread stays as the SDK leaves it: still at the root pause, the child's checkpoints kept.
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                            self.assertEqual(asyncio.run(bridge_view(root, shape, parent, child)), second["snapshot"])
                        self.assertEqual(counts(root)["inner"], 0)

        def test_per_run_names_found_only_in_a_child_built_inside_a_node_stay_refused(self):
            with S.project(source("runtime-built", {}, {}), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for options in ({"interruptBefore": ["inner"]}, {"interruptAfter": ["inner", "first"]}):
                    status, frames = run_request(runtime, **options)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "invalid_breakpoint")
                self.assertEqual(counts(root), dict.fromkeys(NAMES, 0))
                status, frames = run_request(runtime)
                self.assertEqual(status, 200)
                self.terminal(frames)

    class ReplayIntoChildBreakpoints(S.Assertions):
        """Replaying a root checkpoint into a child's static breakpoint pauses as the SDK does, and answers once."""

        def replay_case(self, shape, child, terminals, child_step=None, parent=None):
            parent = parent or {}
            with S.project(source(shape, parent, child), GRAPHS) as root:
                (root / "oracle").mkdir()
                (root / "oracle" / "selected.py").write_text(source(shape, parent, child), encoding="utf-8")
                native, base_counts = asyncio.run(native_replay(root / "oracle", shape, parent, child, len(terminals), child_step))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = run_request(runtime)
                    while frames[-1]["kind"] == "interrupt":
                        status, frames = run_request(runtime, True)
                    self.terminal(frames)
                    self.assertEqual(counts(root), base_counts)
                    checkpoint, namespace = asyncio.run(bridge_checkpoint(root, shape, child, "sub")), None
                    if child_step is not None:
                        namespace, checkpoint = asyncio.run(bridge_child_checkpoint(root, child_step))
                    for index, expected in enumerate(native):
                        if index == 0:
                            status, frames = runtime.request("POST", "threads/stable/replay", {
                                "entryId": "chosen", "runId": "replay-child-breakpoint", "checkpointId": checkpoint,
                                "traceparent": "", "contentLane": True, **({"checkpoint_ns": namespace} if namespace else {})})
                        else:
                            status, frames = run_request(runtime, True)
                        self.assertEqual(status, 200, index)
                        for frame in frames:
                            S.REGISTRY.validate_frame(frame)
                        if terminals[index] is None:
                            self.terminal(frames)
                        else:
                            self.assertEqual(self.terminal(frames, "interrupt")["value"], terminals[index], index)
                        self.assertEqual(asyncio.run(bridge_view(root, shape, parent, child)), expected["snapshot"], (index, "snapshot"))
                        self.assertEqual({name: count - base_counts[name] for name, count in counts(root).items()},
                                         expected["counts"], (index, "counts"))

        def test_replay_into_a_declared_child_breakpoint_matches_native(self):
            self.replay_case("declared", {"interrupt_before": ["inner"]}, (BEFORE_INNER, None))

        def test_replay_into_a_nested_child_breakpoint_matches_native(self):
            self.replay_case("nested-deep", {"interrupt_after": ["inner"]}, (AFTER_INNER, None))

        def test_replay_into_a_declared_child_after_breakpoint_and_continue_matches_native(self):
            self.replay_case("declared", {"interrupt_after": ["inner"]}, (AFTER_INNER, None))

        def test_replay_into_a_child_with_both_breakpoints_matches_native_across_continues(self):
            self.replay_case("declared", {"interrupt_before": "*", "interrupt_after": "*"},
                             (BEFORE_A, AFTER_A, AFTER_INNER, AFTER_Z, None))

        # A root breakpoint before `sub` keeps the replayed checkpoint's own pending writes in play: the child's task
        # completed in the original branch, and the replay still pauses inside the child as the SDK does.
        def test_replay_with_a_root_breakpoint_into_a_child_before_breakpoint_matches_native(self):
            self.replay_case("declared", {"interrupt_before": ["inner"]}, (BEFORE_INNER, None), parent={"interrupt_before": ["sub"]})

        def test_replay_with_a_root_breakpoint_into_a_child_after_breakpoint_matches_native(self):
            self.replay_case("declared", {"interrupt_after": ["inner"]}, (AFTER_INNER, None), parent={"interrupt_before": ["sub"]})

        def test_replay_with_a_root_breakpoint_into_a_nested_child_breakpoint_matches_native(self):
            self.replay_case("nested-deep", {"interrupt_before": ["inner"]}, (BEFORE_INNER, None), parent={"interrupt_before": ["sub"]})

        def test_replay_from_a_child_checkpoint_matches_native(self):
            # Natively a replay from inside a subgraph's own namespace does not stop at that child's breakpoints.
            self.replay_case("declared", {"interrupt_before": ["inner"]}, (None,), child_step=0)

    class ExitDurability(S.Assertions):
        """Durability "exit" keeps only the last child checkpoint, so nothing says which nodes just ran: a child pause
        whose side cannot be proven is refused (typed, nothing written), never labelled by a guess."""

        def test_a_child_pause_whose_side_is_unprovable_is_refused_and_leaves_the_thread_alone(self):
            for child in ({"interrupt_after": ["inner"]}, {"interrupt_after": ["z"]},
                          {"interrupt_before": ["z"], "interrupt_after": ["inner"]}):
                perrun = {"durability": "exit"}
                with S.project(source("declared", {}, child), GRAPHS) as root:
                    (root / "oracle").mkdir()
                    (root / "oracle" / "selected.py").write_text(source("declared", {}, child), encoding="utf-8")
                    native, = asyncio.run(native_run(root / "oracle", "declared", {}, child, 1, perrun))
                    self.assertEqual(native["snapshot"]["head"]["next"], ["sub"])
                    marker = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}),
                                           "static-interrupt.json")
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for index in range(3):
                            status, frames = run_request(runtime, None if index == 0 else True,
                                                         **({"durability": "exit"} if index == 0 else {}))
                            self.assertEqual(status, 200)
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt", (child, index))
                            self.assertFalse(marker.exists(), (child, index))
                            self.assertEqual(asyncio.run(bridge_view(root, "declared", {}, child)), native["snapshot"], (child, index))

    class MarkerOrder(S.Assertions):
        """The static-pause marker describes the pause just reported: it is dropped before anything that decides the
        next pause is read, so a failure there never leaves a marker for an older pause that a Continue could use."""

        CHILD = {"interrupt_before": "*"}

        def failing(self):
            async def broken(*args, **kwargs):
                raise RuntimeError("read failed")
            return broken

        def test_a_failed_read_after_a_pause_leaves_no_marker_for_the_older_pause_on_a_run(self):
            # A Continue spends the marker before it starts the graph; a new input drops it when the graph pauses again.
            for later in ({"resume": True}, {"runId": "unit-run-2"}):
                with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                    graph = importlib.import_module("selected").agent
                    data = root / ".direct"
                    data.mkdir()
                    state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                    self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_A)
                    marker, = data.rglob("static-interrupt.json")
                    self.assertEqual(json.loads(marker.read_text())[2], BEFORE_A)
                    original = S.ADAPTER._static_breakpoint
                    S.ADAPTER._static_breakpoint = self.failing()
                    try:
                        # A run reports the failure as its error frame; a replay raises it to the bridge.
                        frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, **later}))
                    finally:
                        S.ADAPTER._static_breakpoint = original
                    failed = self.terminal(frames, "error")
                    self.assertEqual((failed["code"], failed["message"]),
                                     ("adapter_failed", "Adapter execution failed: RuntimeError: read failed"), later)
                    self.assertFalse(marker.exists(), later)

        def test_a_failed_read_after_a_replayed_pause_leaves_no_marker_for_the_older_pause(self):
            with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                while frames[-1]["kind"] == "interrupt":
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.terminal(frames)
                history = asyncio.run(S.ADAPTER.native_history(graph, state, limit=100))
                checkpoint = [row["checkpoint_id"] for row in history if row["next"] == ["sub"]][-1]
                marker = next(data.rglob("checkpoints.sqlite3")).parent / "static-interrupt.json"
                marker.write_text(json.dumps(["stable", "older-checkpoint", AFTER_Z]))
                original = S.ADAPTER._static_breakpoint
                S.ADAPTER._static_breakpoint = self.failing()
                try:
                    with self.assertRaises(RuntimeError):
                        asyncio.run(direct_replay(graph, state, checkpoint))
                finally:
                    S.ADAPTER._static_breakpoint = original
                self.assertFalse(marker.exists())

        def test_a_replayed_child_pause_writes_the_marker_for_that_pause(self):
            with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                while frames[-1]["kind"] == "interrupt":
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                history = asyncio.run(S.ADAPTER.native_history(graph, state, limit=100))
                checkpoint = [row["checkpoint_id"] for row in history if row["next"] == ["sub"]][-1]
                marker = next(data.rglob("checkpoints.sqlite3")).parent / "static-interrupt.json"
                marker.write_text(json.dumps(["stable", "older-checkpoint", AFTER_Z]))
                frames = asyncio.run(direct_replay(graph, state, checkpoint))
                self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_A)
                self.assertEqual(json.loads(marker.read_text())[2], BEFORE_A)
                self.assertEqual([path.name for path in marker.parent.iterdir() if path.name.startswith(".static-interrupt-")], [])

    class MarkerLeaf(S.Assertions):
        """The static-pause marker names the leaf pause it described, and is spent when a Continue takes it: a run that
        is cancelled after the SDK saved a newer child pause cannot leave a marker that a later Continue would use."""

        CHILD = {"interrupt_before": "*"}

        def interrupted_after_a_newer_child_pause(self, root, graph, data, state):
            """Pause before `a`, then cancel the next run once the SDK has saved the pause before `inner`."""
            frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
            self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_A)
            original = S.ADAPTER._settle_state_edit

            async def cancelled(*args, **kwargs):
                raise asyncio.CancelledError()
            S.ADAPTER._settle_state_edit = cancelled
            try:
                with self.assertRaises(asyncio.CancelledError):
                    asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
            finally:
                S.ADAPTER._settle_state_edit = original
            self.assertEqual(counts(root)["a"], 1)
            self.assertEqual(counts(root)["inner"], 0)

        def test_a_continue_after_a_cancelled_run_does_not_resume_past_an_unreported_child_pause(self):
            with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                self.interrupted_after_a_newer_child_pause(root, graph, data, state)
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["kind"], "error", frames[-1])
                self.assertIn(frames[-1]["code"], ("unsupported_interrupt", "unsupported_resume"))
                self.assertEqual(counts(root)["inner"], 0)
                self.assertEqual(counts(root)["z"], 0)

        def test_a_marker_for_an_older_leaf_pause_of_the_same_root_checkpoint_is_refused_and_leaves_the_thread_alone(self):
            with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_A)
                marker, = data.rglob("static-interrupt.json")
                kept = json.loads(marker.read_text())
                self.assertEqual(len(kept), 4)
                self.assertEqual(kept[3][0].split(":")[0], "sub")
                # The same root checkpoint and breakpoint, but another leaf: it describes no current pause.
                marker.write_text(json.dumps([*kept[:3], [kept[3][0], "00000000-0000-0000-0000-000000000000"]]))
                before = counts(root)
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["kind"], "error", frames[-1])
                self.assertEqual(frames[-1]["code"], "unsupported_interrupt")
                self.assertEqual(counts(root), before)
                self.assertFalse(marker.exists())
                self.assertTrue(marker.with_name("interrupt-refused.json").exists())
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["code"], "unsupported_interrupt")
                self.assertEqual(counts(root), before)

        def paused_before(self, root, parent, child):
            graph = importlib.import_module("selected").agent
            data = root / ".direct"
            data.mkdir()
            state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
            frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
            marker, = data.rglob("static-interrupt.json")
            return graph, state, marker, frames

        def test_a_root_pause_written_as_a_three_element_marker_still_continues(self):
            with S.project(source("declared", {"interrupt_before": ["sub"]}, {}), GRAPHS) as root:
                graph, state, marker, frames = self.paused_before(root, {"interrupt_before": ["sub"]}, {})
                self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_SUB)
                # What an earlier release wrote for a root pause: thread, root checkpoint, breakpoint.
                marker.write_text(json.dumps(json.loads(marker.read_text())[:3]))
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["kind"], "final", frames[-1])
                self.assertEqual(counts(root)["z"], 1)
                self.assertFalse(marker.exists())
                self.assertFalse(marker.with_name("interrupt-refused.json").exists())

        def test_a_three_element_marker_for_another_checkpoint_is_refused(self):
            with S.project(source("declared", {"interrupt_before": ["sub"]}, {}), GRAPHS) as root:
                graph, state, marker, frames = self.paused_before(root, {"interrupt_before": ["sub"]}, {})
                kept = json.loads(marker.read_text())
                marker.write_text(json.dumps(["stable", "00000000-0000-0000-0000-000000000000", kept[2]]))
                before = counts(root)
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["kind"], "error", frames[-1])
                self.assertIn(frames[-1]["code"], ("unsupported_interrupt", "unsupported_resume"))
                self.assertEqual(counts(root), before)

        def test_a_three_element_marker_while_the_pause_is_in_a_child_is_refused_and_continues_nothing(self):
            with S.project(source("declared", {}, {"interrupt_before": ["inner"]}), GRAPHS) as root:
                graph, state, marker, frames = self.paused_before(root, {}, {"interrupt_before": ["inner"]})
                self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_INNER)
                kept = json.loads(marker.read_text())
                self.assertEqual(len(kept), 4)
                marker.write_text(json.dumps(kept[:3]))
                before = counts(root)
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["kind"], "error", frames[-1])
                self.assertEqual(frames[-1]["code"], "unsupported_interrupt")
                self.assertEqual(counts(root), before)
                self.assertFalse(marker.exists())
                self.assertTrue(marker.with_name("interrupt-refused.json").exists())
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                self.assertEqual(frames[-1]["code"], "unsupported_interrupt")
                self.assertEqual(counts(root), before)

        def test_a_continue_spends_its_marker_before_anything_else_runs(self):
            with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                marker, = data.rglob("static-interrupt.json")
                seen = []
                original = S.ADAPTER._settle_state_edit

                async def look(*args, **kwargs):
                    seen.append(marker.exists())
                    return await original(*args, **kwargs)
                S.ADAPTER._settle_state_edit = look
                try:
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, {**state, "resume": True}))
                finally:
                    S.ADAPTER._settle_state_edit = original
                self.assertEqual(self.terminal(frames, "interrupt")["value"], BEFORE_INNER)
                self.assertEqual(seen, [False])
                self.assertEqual(json.loads(marker.read_text())[2], BEFORE_INNER)

        def test_a_failed_directory_sync_does_not_raise_past_a_published_marker(self):
            with S.project(source("declared", {}, self.CHILD), GRAPHS) as root:
                target = root / "static-interrupt.json"
                original = os.fsync
                calls = []

                def failing(descriptor):
                    calls.append(descriptor)
                    if os.path.isdir("/proc/self/fd/%d" % descriptor):
                        raise OSError("sync failed")
                    return original(descriptor)
                os.fsync = failing
                try:
                    S.ADAPTER._publish_marker(target, ["stable", "checkpoint", BEFORE_A, ["", "checkpoint"]])
                    S.ADAPTER._remove_marker(target)
                finally:
                    os.fsync = original
                self.assertFalse(target.exists())
                self.assertTrue(calls)

    class ProvenChildPauses(S.Assertions):
        """A child pause is reported only when its side and its origin are proven from this run's own checkpoints;
        anything else is a typed refusal. Each case also compares with the plain SDK where the bridge reports."""

        def turns(self, shape, parent, child, kinds, labels, options=()):
            """`labels[i]` is the pause the stage must report, None for a final, or "refused" for the typed refusal."""
            with S.project(source(shape, parent, child), GRAPHS) as root:
                (root / "oracle").mkdir()
                (root / "oracle" / "selected.py").write_text(source(shape, parent, child), encoding="utf-8")
                native = asyncio.run(native_turns(root / "oracle", shape, parent, child, kinds, options))
                refused_at, held = None, None
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for index, kind in enumerate(kinds):
                        status, frames = run_request(runtime, None if kind == "new" else True,
                                                     **{OPTION_KEYS[key]: value for key, value in dict(options[index] if options else {}).items()})
                        self.assertEqual(status, 200, index)
                        if labels[index] == "refused":
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt", index)
                            # Every refusal: Continue stays blocked, no pause marker, a refusal marker, the thread as it was.
                            data = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}))
                            self.assertFalse((data / "static-interrupt.json").exists(), (index, "static marker"))
                            self.assertTrue((data / "interrupt-refused.json").is_file(), (index, "refusal marker"))
                            view = asyncio.run(bridge_view(root, shape, parent, child))
                            if refused_at is None:
                                # The refused Continue left the root head where it was; the SDK's own writes inside the
                                # hidden child stay, and every later refusal leaves the thread exactly as this one did.
                                refused_at, held = index, view
                                if index:
                                    self.assertEqual(view["head"], native[index - 1]["snapshot"]["head"], (index, "head"))
                            else:
                                self.assertEqual(view, held, (index, "thread"))
                            continue
                        if labels[index] is None:
                            self.assertEqual(self.terminal(frames)["output"], native[index]["snapshot"]["head"]["values"], index)
                        else:
                            self.assertEqual(self.terminal(frames, "interrupt")["value"], labels[index], index)
                        self.assertEqual(asyncio.run(bridge_view(root, shape, parent, child)), native[index]["snapshot"], (index, "snapshot"))
                        self.assertEqual(counts(root), native[index]["counts"], (index, "counts"))
            return refused_at, native

        def test_root_breakpoints_pause_on_every_turn_beside_an_inline_checkpointer_true_graph(self):
            before_call = {"breakpoint": "before", "node": "call"}
            self.turns("inline-true", {"interrupt_before": ["call"]}, {}, ("new", "continue", "new", "continue"),
                       (before_call, None, before_call, None))

        def test_root_breakpoints_pause_after_the_inline_checkpointer_true_graph_too(self):
            after_call = {"breakpoint": "after", "node": "call"}
            self.turns("inline-true", {"interrupt_after": ["call"]}, {}, ("new", "continue", "new", "continue"),
                       (after_call, None, after_call, None))

        def test_a_hidden_checkpointer_true_child_below_the_root_is_refused_not_reported_as_its_parents_pause(self):
            before_call = {"breakpoint": "before", "node": "call"}
            refused_at, _ = self.turns("nested-hidden-true", {}, {"interrupt_before": ["call"]}, ("new", "continue", "continue"),
                                       (before_call, "refused", "refused"))
            self.assertEqual(refused_at, 1)

        def test_a_checkpointer_true_grandchild_below_an_inherited_child_pauses_like_native(self):
            before_inner = {"breakpoint": "before", "node": "inner"}
            self.turns("nested-deep", {}, {"checkpointer": True, "interrupt_before": ["inner"]}, ("new", "continue"), (before_inner, None))

        def test_a_declared_checkpointer_true_child_pauses_on_every_turn_like_native(self):
            # The child keeps its checkpoints between calls: the second turn's pauses are proven from this step only.
            self.turns("declared", {}, {"checkpointer": True, "interrupt_before": "*"},
                       ("new", "continue", "continue", "continue", "new", "continue", "continue", "continue"),
                       (BEFORE_A, BEFORE_INNER, {"breakpoint": "before", "node": "z"}, None,
                        BEFORE_A, BEFORE_INNER, {"breakpoint": "before", "node": "z"}, None))

        def test_a_declared_checkpointer_true_child_with_after_breakpoints_pauses_on_every_turn_like_native(self):
            self.turns("declared", {}, {"checkpointer": True, "interrupt_after": "*"},
                       ("new", "continue", "continue", "continue", "new", "continue", "continue", "continue"),
                       (AFTER_A, AFTER_INNER, AFTER_Z, None, AFTER_A, AFTER_INNER, AFTER_Z, None))

        def test_exit_durability_on_a_later_stage_reports_a_proven_side_or_refuses(self):
            exit_ = {"durability": "exit"}
            for child, first in itertools.product(
                    ({"interrupt_before": ["a"], "interrupt_after": ["z"]}, {"interrupt_before": ["a"], "interrupt_after": "*"},
                     {"interrupt_before": ["a", "z"], "interrupt_after": ["a"]}, {"interrupt_before": "*", "interrupt_after": ["inner"]},
                     {"interrupt_before": ["inner"], "interrupt_after": "*", "checkpointer": True}), ({}, exit_)):
                kinds = ("new", "continue", "continue", "continue", "continue")
                options = (first, exit_, exit_, exit_, exit_)
                with S.project(source("declared", {}, child), GRAPHS) as root:
                    (root / "oracle").mkdir()
                    (root / "oracle" / "selected.py").write_text(source("declared", {}, child), encoding="utf-8")
                    native = asyncio.run(native_turns(root / "oracle", "declared", {}, child, kinds, options))
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for index, kind in enumerate(kinds):
                            status, frames = run_request(runtime, None if kind == "new" else True, **{OPTION_KEYS[k]: v for k, v in options[index].items()})
                            self.assertEqual(status, 200)
                            last = frames[-1]
                            if last["kind"] == "error":
                                self.assertEqual(last["code"], "unsupported_interrupt", (child, index))
                                break
                            if last["kind"] == "final":
                                break
                            # A reported pause is exactly the label the SDK's own state proves: the first configured node
                            # that is next (before), or the node that just ran (after).
                            value = last["value"]
                            head = native[index]["snapshot"]["head"]["tasks"][0]["child"]
                            ran = native[index]["snapshot"]["head"]["tasks"][0]["child"]["values"]["steps"]
                            if value["breakpoint"] == "before":
                                configured = child.get("interrupt_before", [])
                                matches = set(head["next"]) if configured == "*" else set(head["next"]).intersection(configured)
                                self.assertEqual(value, {"breakpoint": "before", "node": min(matches)}, (child, index, value))
                            else:
                                self.assertEqual(value, {"breakpoint": "after", "node": ran[-1]}, (child, index, value))
                                self.assertNotIn(value["node"], head["next"], (child, index, value))

    return ChildBreakpoints, HiddenChildRefusals, ReplayIntoChildBreakpoints, ExitDurability, MarkerOrder, MarkerLeaf, ProvenChildPauses


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--only")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_child_breakpoint_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    selected = [(cls, name) for cls in cases() for name in sorted(vars(cls))
                if name.startswith("test_") and (args.only is None or args.only in name)]
    class Result(S.Result):
        """CHILD_BREAKPOINT_DETAIL=1 keeps each failure's text in the report, for debugging only."""
        def addFailure(self, test, error):
            super().addFailure(test, error)
            if os.environ.get("CHILD_BREAKPOINT_DETAIL") == "1":
                self.rows[-1]["detail"] = self._exc_info_to_string(error, test)

        def addError(self, test, error):
            super().addError(test, error)
            if os.environ.get("CHILD_BREAKPOINT_DETAIL") == "1":
                self.rows[-1]["detail"] = self._exc_info_to_string(error, test)
    result, bindings, versions = Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-child-breakpoint-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"] + ("" if row["status"] == "PASS" else "  :: " + str(row["reason"])[:300].replace("\n", " ")), flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR child_breakpoint_fixture", flush=True)
        raise SystemExit(2)
