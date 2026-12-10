"""Cloud-only replay/dynamic-interrupt parity: real pinned SDK, SQLite and child.

No model or external network; S.child uses the existing loopback fixture. The
independent SDK oracle uses checkpoint stream configs (including an immediate
pause at the selected historical checkpoint), then reopens SQLite for resume.
Only ReplayInterrupts is expected RED on BASE; controls must already pass.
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
import sys
from typing import TypedDict

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
PROMPT = {"question": "Replay approval?"}
SECOND = {"question": "Replay confirmation?"}
ANSWER = "replay-approved"
CONFIRMED = "replay-confirmed"
HEADER = '''from typing import TypedDict
from pathlib import Path
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: int
    steps: list[str]

def enabled():
    return Path(__file__).with_name("enable-pause").exists()

def before(state):
    with Path(__file__).with_name("before-count").open("a") as counter:
        counter.write("x")
    return {"total": state["total"] + 1, "steps": state["steps"] + ["before"]}

def ask(state):
    answer = interrupt({"question": "Replay approval?"}) if enabled() else "seed"
    return {"total": state["total"] + 1, "steps": state["steps"] + [answer]}

def last(state):
    with Path(__file__).with_name("last-count").open("a") as counter:
        counter.write("x")
    return {"total": state["total"] + 1, "steps": state["steps"] + ["last"]}

builder = StateGraph(State)
builder.add_node("before", before)
builder.add_node("last", last)
'''


def source(kind="root", twice=False, static=False):
    header = HEADER
    if twice:
        header = header.replace('else "seed"', 'else "seed"\n    if enabled():\n'
                                '        answer = answer + ":" + interrupt({"question": "Replay confirmation?"})')
    if kind == "root":
        body = 'builder.add_node("ask", ask)\n'
        middle = "ask"
    else:
        body = '''inner = StateGraph(State)
inner.add_node("ask", ask)
inner.add_edge(START, "ask")
inner.add_edge("ask", END)
'''
        if kind == "declared":
            body += 'builder.add_node("nested", inner.compile())\n'
        else:
            body += '''async def hidden(state):
    return await inner.compile().ainvoke(state)
builder.add_node("nested", hidden)
'''
        middle = "nested"
    return header + body + f'''builder.add_edge(START, "before")
builder.add_edge("before", "{middle}")
builder.add_edge("{middle}", "last")
builder.add_edge("last", END)
agent = builder.compile({"interrupt_before=['ask']" if static else ""})
'''


PARALLEL = HEADER + '''def stop(state):
    if enabled():
        interrupt({"question": "Replay approval?"})
    return {}
builder.add_node("left", stop)
builder.add_node("right", stop)
builder.add_edge(START, "before")
builder.add_edge("before", "left")
builder.add_edge("before", "right")
builder.add_edge(["left", "right"], "last")
builder.add_edge("last", END)
agent = builder.compile()
'''


ANSWERS = {"left": "left-answer", "right": "right-answer"}
MULTI_HEADER = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import Send, interrupt

class State(TypedDict):
    total: int
    steps: list[str]
    answers: Annotated[list[str], operator.add]

class Sub(TypedDict):
    branch: str
    answers: Annotated[list[str], operator.add]

def enabled():
    return Path(__file__).with_name("enable-pause").exists()

def before(state):
    return {"total": state["total"] + 1, "steps": state["steps"] + ["before"]}

def ask(state):
    branch = state["branch"]
    answer = interrupt({"branch": branch}) if enabled() else "seed"
    return {"answers": [branch + ":" + answer]}

def last(state):
    return {"total": state["total"] + 1, "steps": state["steps"] + ["last"]}

def sub(fixed=None):
    inner = StateGraph(Sub)
    inner.add_node("ask", lambda state: ask({"branch": fixed or state["branch"]}))
    inner.add_edge(START, "ask")
    inner.add_edge("ask", END)
    return inner.compile()

builder = StateGraph(State)
builder.add_node("before", before)
builder.add_node("last", last)
builder.add_edge(START, "before")
'''.replace("\\\\'", "'")
MULTI_SOURCES = {
    "root": MULTI_HEADER + '''
builder.add_node("left", lambda state: ask({"branch": "left"}))
builder.add_node("right", lambda state: ask({"branch": "right"}))
for name in ("left", "right"):
    builder.add_edge("before", name)
    builder.add_edge(name, "last")
builder.add_edge("last", END)
agent = builder.compile()
''',
    "declared": MULTI_HEADER + '''
builder.add_node("left", sub("left"))
builder.add_node("right", sub("right"))
for name in ("left", "right"):
    builder.add_edge("before", name)
    builder.add_edge(name, "last")
builder.add_edge("last", END)
agent = builder.compile()
''',
    "send": MULTI_HEADER + '''
builder.add_node("ask", sub())
builder.add_conditional_edges("before", lambda state: [Send("ask", {"branch": name}) for name in ("left", "right")])
builder.add_edge("ask", "last")
builder.add_edge("last", END)
agent = builder.compile()
''',
    "nested": MULTI_HEADER + '''
inner = StateGraph(State)
inner.add_node("left", lambda state: ask({"branch": "left"}))
inner.add_node("right", lambda state: ask({"branch": "right"}))
inner.add_edge(START, "left")
inner.add_edge(START, "right")
inner.add_edge("left", END)
inner.add_edge("right", END)
builder.add_node("nested", inner.compile())
builder.add_edge("before", "nested")
builder.add_edge("nested", "last")
builder.add_edge("last", END)
agent = builder.compile()
''',
}


async def multi_oracle(kind, root):
    """Independent pinned SDK run of the SAME source: seed, replay `before` with pauses on, then answer by id."""
    import types
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    work = root / "oracle"
    work.mkdir()
    thread = {"configurable": {"thread_id": "native"}}

    def compiled(saver):
        module = types.ModuleType("oracle_multi")
        module.__file__ = str(work / "graph.py")
        sys.modules["oracle_multi"] = module
        exec(compile(MULTI_SOURCES[kind], "oracle_multi", "exec"), vars(module))
        return module.agent.builder.compile(checkpointer=saver)

    async with AsyncSqliteSaver.from_conn_string(str(work / "native.sqlite3")) as saver:
        graph = compiled(saver)
        seed = await graph.ainvoke(S.INPUT, thread, durability="sync")
        history = graph.aget_state_history(thread)
        try:
            selected = [row.config async for row in history if row.next == ("before",)]
        finally:
            await history.aclose()
    (work / "enable-pause").touch()
    async with AsyncSqliteSaver.from_conn_string(str(work / "native.sqlite3")) as saver:
        paused = await compiled(saver).ainvoke(None, selected[0], durability="sync")
    pauses = paused["__interrupt__"]
    ids = {pause.value["branch"]: pause.id for pause in pauses}
    async with AsyncSqliteSaver.from_conn_string(str(work / "native.sqlite3")) as saver:
        final = await compiled(saver).ainvoke(
            Command(resume={ids[name]: ANSWERS[name] for name in ANSWERS}),
            {"configurable": {"thread_id": "native"}}, durability="sync")
    return {"seed": seed, "prompts": sorted((pause.value for pause in pauses), key=lambda item: item["branch"]),
            "final": {key: value for key, value in final.items() if key != "__interrupt__"}}


class OracleState(TypedDict):
    total: int
    steps: list[str]


def oracle_graph(saver, enabled, kind="root", twice=False, calls=None):
    """SDK-only builder; no adapter, registry or project graph imports."""
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt

    def before(state):
        if calls is not None:
            calls.append("before")
        return {"total": state["total"] + 1, "steps": [*state["steps"], "before"]}

    def approve(state):
        answer = interrupt(PROMPT) if enabled else "seed"
        if enabled and twice:
            answer = answer + ":" + interrupt(SECOND)
        return {"total": state["total"] + 1, "steps": [*state["steps"], answer]}

    def last(state):
        if calls is not None:
            calls.append("last")
        return {"total": state["total"] + 1, "steps": [*state["steps"], "last"]}

    builder = StateGraph(OracleState)
    builder.add_node("before", before)
    builder.add_node("last", last)
    if kind == "root":
        builder.add_node("ask", approve)
        middle = "ask"
    else:
        child = StateGraph(OracleState)
        child.add_node("ask", approve)
        child.add_edge(START, "ask")
        child.add_edge("ask", END)
        if kind == "declared":
            builder.add_node("nested", child.compile())
        else:
            async def hidden(state):
                return await child.compile().ainvoke(state)
            builder.add_node("nested", hidden)
        middle = "nested"
    for left, right in ((START, "before"), ("before", middle), (middle, "last"), ("last", END)):
        builder.add_edge(left, right)
    return builder.compile(checkpointer=saver)


def config(checkpoint=None, thread="stable"):
    return {"configurable": {"thread_id": thread, **({"checkpoint_id": checkpoint} if checkpoint else {})}}


def shape(snapshot):
    return {"values": snapshot.values, "next": list(snapshot.next), "tasks": [
        {"name": task.name, "interrupts": [pause.value for pause in task.interrupts],
         "child": shape(task.state) if hasattr(task.state, "tasks") else None}
        for task in snapshot.tasks]}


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


def opened_saver(database):
    """The bridge's own store in Postgres mode; the SDK's sqlite file otherwise (and for native oracle files)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    if P.is_pg() and Path(database).name == "checkpoints.sqlite3":
        return P.saver(database)
    return AsyncSqliteSaver.from_conn_string(str(database))


async def saved(database, graph, checkpoint=None, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        snapshot = await live.aget_state(config(checkpoint, thread), subgraphs=True)
        item = await saver.aget_tuple(snapshot.config)
        if item is None:
            raise AssertionError("persisted_checkpoint_missing")
        history = live.aget_state_history(config(thread=thread))
        try:
            chronological = list(reversed([row async for row in history]))
        finally:
            await history.aclose()
        identities = {row.config["configurable"]["checkpoint_id"]: index
                      for index, row in enumerate(chronological)}
        chain = [{"parent": None if row.parent_config is None else
                  identities[row.parent_config["configurable"]["checkpoint_id"]],
                  "values": row.values, "next": list(row.next)} for row in chronological]
        return {"id": snapshot.config["configurable"]["checkpoint_id"], "shape": shape(snapshot),
                "writes": sorted(channel for _, channel, _ in item.pending_writes or ()), "chain": chain}


async def native_oracle(database, kind="root", selected="ask", twice=False, pause=True):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    calls = []
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = oracle_graph(saver, False, kind, twice, calls)
        seed = await graph.ainvoke(S.INPUT, config(), durability="sync")
        history = graph.aget_state_history(config())
        try:
            candidates = [row.config async for row in history if row.next == (selected,)]
        finally:
            await history.aclose()
        if len(candidates) != 1:
            raise RuntimeError("native_replay_checkpoint_missing")
        selected_config = candidates[0]
    rows = [{"terminal": {"kind": "final", "output": seed},
             **await saved(database, oracle_graph(None, False, kind, twice))}]
    stages = [None, Command(resume=ANSWER)] if pause else [None]
    if pause and twice:
        stages.append(Command(resume=CONFIRMED))
    current = selected_config
    for value in stages:
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            graph = oracle_graph(saver, pause, kind, twice, calls)
            last_config = current
            stream = graph.astream(value, current, stream_mode=["updates", "values", "checkpoints"],
                                   version="v1", durability="sync", subgraphs=True)
            updates = []
            try:
                async for namespace, mode, payload in stream:
                    if mode == "checkpoints" and not namespace:
                        last_config = payload["config"]
                    elif mode == "updates" and "__interrupt__" not in payload:
                        updates.extend(".".join([*(part.partition(":")[0] for part in namespace), node])
                                       for node in payload if node != "__metadata__")
            finally:
                await stream.aclose()
            snapshot = await graph.aget_state(last_config, subgraphs=True)
            pending = [pause for task in snapshot.tasks for pause in task.interrupts]
            terminal = ({"kind": "interrupt", "value": pending[0].value} if pending else
                        {"kind": "final", "output": snapshot.values})
            current = snapshot.config
        persisted = await saved(database, oracle_graph(None, pause, kind, twice),
                                current["configurable"]["checkpoint_id"])
        rows.append({"terminal": terminal, "updates": updates, "counts": {
            name: calls.count(name) for name in ("before", "last")}, **persisted})
    return rows


def directory(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread}))


async def selected_id(database, graph, node):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        history = live.aget_state_history(config())
        try:
            rows = [row.config["configurable"]["checkpoint_id"] async for row in history if row.next == (node,)]
        finally:
            await history.aclose()
    if len(rows) != 1:
        raise AssertionError("adapter_replay_checkpoint_missing")
    return rows[0]


def replay(runtime, checkpoint):
    return runtime.request("POST", "threads/stable/replay", {
        "entryId": "chosen", "runId": "replay-interrupt", "checkpointId": checkpoint,
        "traceparent": "", "contentLane": True,
    })


async def direct_replay(graph, state, checkpoint):
    stream = S.ADAPTER.replay(graph, None, state, checkpoint_id=checkpoint)
    try:
        return [frame async for frame in stream]
    finally:
        await stream.aclose()


def cases():
    class Checks(S.Assertions):
        def compare(self, frames, root, graph, expected, checkpoint=None):
            terminal = expected["terminal"]
            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            actual = asyncio.run(saved(directory(root) / "checkpoints.sqlite3", graph, checkpoint))
            for key in ("shape", "writes", "chain"):
                self.assertEqual(actual[key], expected[key])
            if "counts" in expected:
                for name, count in expected["counts"].items():
                    path = root / (name + "-count")
                    self.assertEqual(len(path.read_text()) if path.exists() else 0, count)
                nodes = [frame["node"] for frame in frames if frame["kind"] == "update"]
                self.assertEqual(len(nodes), len(expected["updates"]))
                for node, path in zip(nodes, expected["updates"], strict=True):
                    self.assertTrue(node.startswith(path + ".") if "." in path else node == path)
            return actual

        def sequence(self, kind="root", selected="ask", restart=False, twice=False, pause=True):
            with S.project(source(kind, twice), GRAPHS) as root:
                expected = asyncio.run(native_oracle(root / "native.sqlite3", kind, selected, twice, pause))
                graph = importlib.import_module("selected").agent
                original_channels = graph.channels
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.compare(frames, root, graph, expected[0])
                    checkpoint = asyncio.run(selected_id(directory(root) / "checkpoints.sqlite3", graph, selected))
                    before = asyncio.run(saved(directory(root) / "checkpoints.sqlite3", graph, checkpoint))
                    if pause:
                        (root / "enable-pause").touch()
                    status, frames = replay(runtime, checkpoint)
                    self.assertEqual(status, 200)
                    # First RED assertion on BASE, before any checkpoint-chain assumptions.
                    self.assertEqual(self.terminal(frames, expected[1]["terminal"]["kind"]), expected[1]["terminal"])
                    # The SDK stream oracle supplies the exact pause snapshot; select the
                    # adapter's matching root snapshot by its persisted interrupt value.
                    paused_id = asyncio.run(pending_id(directory(root) / "checkpoints.sqlite3", graph,
                                                       expected[1]["terminal"].get("value"))) if pause else None
                    self.compare(frames, root, graph, expected[1], paused_id)
                    if not restart:
                        for row, answer in zip(expected[2:], (ANSWER, CONFIRMED), strict=False):
                            status, frames = S.request(runtime, "chosen", resume=answer)
                            self.assertEqual(status, 200)
                            pending = asyncio.run(pending_id(directory(root) / "checkpoints.sqlite3", graph,
                                                             row["terminal"].get("value"))) if row["terminal"]["kind"] == "interrupt" else None
                            self.compare(frames, root, graph, row, pending)
                    previous = runtime.process
                if restart:
                    self.assertIsNotNone(previous.poll())
                    for row, answer in zip(expected[2:], (ANSWER, CONFIRMED), strict=False):
                        with S.child(root) as runtime:
                            self.assertNotEqual(runtime.process.pid, previous.pid)
                            self.ready(runtime, ["chosen"])
                            status, frames = S.request(runtime, "chosen", resume=answer)
                            self.assertEqual(status, 200)
                            pending = asyncio.run(pending_id(directory(root) / "checkpoints.sqlite3", graph,
                                                             row["terminal"].get("value"))) if row["terminal"]["kind"] == "interrupt" else None
                            self.compare(frames, root, graph, row, pending)
                        previous = runtime.process
                self.assertIsNone(graph.checkpointer)
                self.assertIs(graph.channels, original_channels)
                # Replay extends a branch; pre-existing root checkpoint values/parents remain.
                after = asyncio.run(saved(directory(root) / "checkpoints.sqlite3", graph, checkpoint))
                self.assertEqual(after["shape"]["values"], before["shape"]["values"])
                self.assertEqual(after["chain"][:len(before["chain"])], before["chain"])
                self.assertFalse((directory(root) / "interrupt-refused.json").exists())

        def multi(self, kind, restart=False):
            with S.project(MULTI_SOURCES[kind], GRAPHS) as root:
                oracle = asyncio.run(multi_oracle(kind, root))
                self.assertEqual(oracle["prompts"], [{"branch": "left"}, {"branch": "right"}])
                graph = importlib.import_module("selected").agent
                marker = directory(root) / "interrupt-refused.json"
                with contextlib.ExitStack() as stack:
                    runtime = stack.enter_context(S.child(root))
                    self.ready(runtime, ["chosen"])
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "final")["output"], oracle["seed"])
                    checkpoint = asyncio.run(selected_id(directory(root) / "checkpoints.sqlite3", graph, "before"))
                    (root / "enable-pause").touch()
                    status, frames = replay(runtime, checkpoint)
                    self.assertEqual(status, 200)
                    value = self.terminal(frames, "interrupt")["value"]
                    self.assertEqual(sorted((item["value"] for item in value), key=lambda item: item["branch"]),
                                     oracle["prompts"])
                    ids = {item["value"]["branch"]: item["id"] for item in value}
                    self.assertEqual(len(set(ids.values())), 2)
                    self.assertFalse(marker.exists())
                    if restart:
                        stack.close()
                        runtime = stack.enter_context(S.child(root))
                        self.ready(runtime, ["chosen"])
                    status, frames = S.request(runtime, "chosen", resume={"__omega_command__": {
                        "resume_map": {ids[name]: ANSWERS[name] for name in ANSWERS}}})
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "final")["output"], oracle["final"])
                    self.assertFalse(marker.exists())

    class ReplayInterrupts(Checks):
        def test_replay_parallel_root_interrupts_list_then_resume_both(self):
            self.multi("root")

        def test_replay_parallel_declared_subgraph_interrupts_list_then_resume_both(self):
            self.multi("declared")

        def test_replay_send_fanout_to_subgraph_interrupts_list_then_resume_both(self):
            self.multi("send")

        def test_replay_nested_subgraph_interrupts_list_then_resume_both(self):
            self.multi("nested")

        def test_replay_parallel_subgraph_interrupts_survive_child_restart_before_resume(self):
            self.multi("declared", restart=True)

        def test_replay_parallel_root_interrupts_survive_child_restart_before_resume(self):
            self.multi("root", restart=True)

        def test_replay_immediate_root_interrupt_matches_native_and_resumes(self):
            self.sequence()

        def test_replay_reexecuted_prefix_persists_native_checkpoint_chain(self):
            self.sequence(selected="before")

        def test_replay_root_pause_survives_child_restart(self):
            self.sequence(restart=True)
            self.refused_replays()

        def test_replay_declared_child_pause_survives_child_restart(self):
            self.sequence(kind="declared", selected="nested", restart=True)

        def test_replay_second_interrupt_in_same_node_resumes_after_restart(self):
            self.sequence(restart=True, twice=True)

        def test_replay_historical_pause_copies_and_resumes_without_changing_origin(self):
            with S.project(source(), GRAPHS) as root:
                expected = asyncio.run(native_oracle(root / "native.sqlite3"))
                graph = importlib.import_module("selected").agent
                database = directory(root) / "checkpoints.sqlite3"
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.compare(frames, root, graph, expected[0])
                    checkpoint = asyncio.run(selected_id(database, graph, "ask"))
                    (root / "enable-pause").touch()
                    status, frames = replay(runtime, checkpoint)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "interrupt"), expected[1]["terminal"])
                    paused = asyncio.run(pending_id(database, graph, PROMPT))
                    before = asyncio.run(saved(database, graph, paused))
                    with as_deployment(root):
                        self.assertIsNone(S.REGISTRY.copy_thread({"id": "chosen"}, S.ADAPTER, graph,
                                                                 "stable", "target", root / ".data"))
                    marker = directory(root) / "replay-interrupt.json"
                    if marker.exists():
                        original = json.loads(marker.read_text())
                        self.assertEqual(json.loads((directory(root, "target") / marker.name).read_text()),
                                         ["target", *original[1:]])
                    self.assertEqual(asyncio.run(saved(database, graph, paused)), before)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    status, frames = S.request(restarted, "chosen", thread="target", resume=ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), expected[-1]["terminal"])
                    for frame in frames:
                        S.REGISTRY.validate_frame(frame)
                actual = asyncio.run(saved(directory(root, "target") / "checkpoints.sqlite3", graph, thread="target"))
                for key in ("shape", "writes", "chain"):
                    self.assertEqual(actual[key], expected[-1][key])
                self.assertEqual(asyncio.run(saved(database, graph, paused)), before)
                self.assertFalse((directory(root, "target") / "replay-interrupt.json").exists())

        def refused_replays(self):
            # Replay refusals stay sticky, including an immediate historical pause.
            for text, selected in ((source("runtime"), "nested"),):
                with S.project(text, GRAPHS) as root:
                    graph = importlib.import_module("selected").agent
                    database = directory(root) / "checkpoints.sqlite3"
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = S.request(runtime, "chosen")
                        self.assertEqual(status, 200)
                        self.terminal(frames)
                        checkpoint = asyncio.run(selected_id(database, graph, selected))
                        (root / "enable-pause").touch()
                        status, frames = replay(runtime, checkpoint)
                        self.assertEqual(status, 200)
                        if selected == "nested":
                            # FLIPPED: a runtime-created child pause reached by replay is published like native.
                            self.terminal(frames, "interrupt")
                        else:
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                        refused = (asyncio.run(pending_id(database, graph, PROMPT))
                                   if selected == "nested" else None)
                        before = asyncio.run(saved(database, graph, refused))
                    with S.child(root) as restarted:
                        status, frames = S.request(restarted, "chosen", resume=ANSWER)
                        self.assertEqual(status, 200)
                        if selected == "nested":
                            self.terminal(frames)  # ...and the replayed pause is answerable after a restart.
                        else:
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                            self.assertEqual(asyncio.run(saved(database, graph, refused)), before)

    class ReplayInterruptControls(Checks):
        def test_replay_without_interrupt_keeps_native_output_and_history(self):
            self.sequence(pause=False)

        def test_native_oracle_reopens_and_resumes_historical_pause(self):
            with S.project() as root:
                rows = asyncio.run(native_oracle(root / "native.sqlite3"))
                self.assertEqual([row["terminal"] for row in rows], [
                    {"kind": "final", "output": {"total": 5, "steps": ["input", "before", "seed", "last"]}},
                    {"kind": "interrupt", "value": PROMPT},
                    {"kind": "final", "output": {"total": 5, "steps": ["input", "before", ANSWER, "last"]}},
                ])

        def test_REGRESSION_runtime_child_replay_is_on(self):
            for text, selected in ((source("runtime"), "nested"),):
                with S.project(text, GRAPHS) as root:
                    graph = importlib.import_module("selected").agent
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = S.request(runtime, "chosen")
                        self.assertEqual(status, 200)
                        self.terminal(frames)
                        checkpoint = asyncio.run(selected_id(directory(root) / "checkpoints.sqlite3", graph, selected))
                        (root / "enable-pause").touch()
                        status, frames = replay(runtime, checkpoint)
                        self.assertEqual(status, 200)
                        if selected == "nested":
                            self.terminal(frames, "interrupt")  # FLIPPED: runtime-created pause reached by replay is ON.
                        else:
                            self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_interrupt")
                    if selected != "nested":
                        # Run path: G13 lists origin-proven parallel root interrupts by id
                        # (its own suite proves resume-by-id); replay above stays refused.
                        with S.child(root) as runtime:
                            status, frames = S.request(runtime, "chosen", thread="refusal-control")
                            self.assertEqual(status, 200)
                            listed = self.terminal(frames, "interrupt")["value"]
                            self.assertEqual(len(listed), 2)
                        continue
                    # Run path (row 7): a single runtime-created child pause is now origin-proven,
                    # listed and resumable through the root after a restart. Replay above stays refused.
                    with S.child(root) as runtime:
                        status, frames = S.request(runtime, "chosen", thread="refusal-control")
                        self.assertEqual(status, 200)
                        self.terminal(frames, "interrupt")
                    with S.child(root) as restarted:
                        status, frames = S.request(restarted, "chosen", thread="refusal-control", resume=ANSWER)
                        self.assertEqual(status, 200)
                        self.terminal(frames)

        def test_REGRESSION_unknown_checkpoint_and_replay_resume_stay_refused(self):
            # Flipped: replay from the pending pause checkpoint no longer raises (test_langgraph_time_travel.py).
            for static in (False, True):
                with S.project(source(static=static), GRAPHS) as root:
                    graph = importlib.import_module("selected").agent
                    data = root / ".direct"
                    data.mkdir()
                    state = {**S.HARNESS.thread_state(data), "threadId": "stable"}
                    with as_deployment(root):
                        (root / "enable-pause").touch()
                        frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
                        self.terminal(frames, "interrupt")
                        before = asyncio.run(S.ADAPTER.native_history(graph, state, limit=100))
                        for checkpoint in ("absent-sdk-id",):
                            with self.assertRaises(ValueError):
                                asyncio.run(direct_replay(graph, state, checkpoint))
                        frames = asyncio.run(direct_replay(graph, {**state, "resume": ANSWER}, before[0]["checkpoint_id"]))
                        self.assertEqual(self.terminal(frames, "error")["code"], "unsupported_resume")
                        self.assertEqual(asyncio.run(S.ADAPTER.native_history(graph, state, limit=100)), before)

    return ReplayInterrupts, ReplayInterruptControls


async def pending_id(database, graph, value):
    """Resolve from SDK snapshots/pending interrupts, not adapter sidecar content."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        history = live.aget_state_history(config())
        try:
            configs = [row.config async for row in history]
        finally:
            await history.aclose()
        for lookup in configs:
            snapshot = await live.aget_state(lookup, subgraphs=True)
            pauses = [pause for task in snapshot.tasks for pause in task.interrupts]
            if len(pauses) == 1 and pauses[0].value == value:
                return snapshot.config["configurable"]["checkpoint_id"]
    raise AssertionError("persisted_replay_interrupt_missing")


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
    spec = importlib.util.spec_from_file_location("_replay_interrupt_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, []
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            bindings["omega_bridge/adapters/_langgraph_thread_copy.py"] = S.digest(
                Path(args.bridge_root) / "omega_bridge/adapters/_langgraph_thread_copy.py")
            with S.project() as root:
                native_rows = asyncio.run(native_oracle(root / "native-preflight.sqlite3"))
            if native_rows[1]["terminal"] != {"kind": "interrupt", "value": PROMPT}:
                raise RuntimeError("native_replay_interrupt_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-replay-interrupt-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_replay_oracle": native_rows,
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
        print("SETUP_ERROR replay_interrupt_fixture", flush=True)
        raise SystemExit(2)
