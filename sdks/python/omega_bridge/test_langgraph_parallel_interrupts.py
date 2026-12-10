"""Cloud-only parallel LangGraph interrupts: real pinned SDK, SQLite and child.

Wire form: resume={"__omega_command__": {"resume_map": {interrupt_id: answer}}}.
Several pending root interrupts carry [{"id": id, "value": prompt}, ...]; one
pending interrupt retains its original value-only frame. Native SDK oracles use
independent graphs/savers, not adapter logic. No models or external network;
loopback HTTP uses the existing child harness. No Studio/deployment claim.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import types

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
ANSWERS = {"left": "left-answer", "right": "right-answer"}
COUNT_NAMES = tuple(branch + suffix for branch in ANSWERS for suffix in ("-before", "-after"))
HEADER = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import Send, interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def count(name):
    with Path(__file__).with_name(name).open("a") as counter:
        counter.write("x")

def ask(state):
    branch = state["branch"]
    count(branch + "-before")
    answer = interrupt({"branch": branch})
    count(branch + "-after")
    return {"total": 1, "steps": [answer]}

builder = StateGraph(State)
'''
PARALLEL_SOURCE = HEADER + '''
builder.add_node("left", lambda state: ask({"branch": "left"}))
builder.add_node("right", lambda state: ask({"branch": "right"}))
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
SEND_SOURCE = HEADER + '''
builder.add_node("ask", ask)
builder.add_conditional_edges(START, lambda state: [Send("ask", {"branch": name}) for name in ("left", "right")])
builder.add_edge("ask", END)
agent = builder.compile()
'''
SINGLE_SOURCE = HEADER + '''
builder.add_node("left", lambda state: ask({"branch": "left"}))
builder.add_edge(START, "left")
builder.add_edge("left", END)
agent = builder.compile()
'''
STATIC_SOURCE = HEADER + '''
def start(state):
    count("left-before")
    count("left-after")
    return {"total": 1, "steps": ["started"]}

def finish(state):
    count("right-before")
    count("right-after")
    return {"total": 1, "steps": ["finished"]}

builder.add_node("start", start)
builder.add_node("finish", finish)
builder.add_edge(START, "start")
builder.add_edge("start", "finish")
builder.add_edge("finish", END)
agent = builder.compile(interrupt_before=["finish"])
'''
DYNAMIC_STATIC_SOURCE = STATIC_SOURCE.replace(
    'builder.add_node("start", start)',
    'builder.add_node("start", lambda state: ask({"branch": "left"}))')
NESTED_SOURCE = PARALLEL_SOURCE + '''
inner = agent
outer = StateGraph(State)
outer.add_node("nested", inner)
outer.add_edge(START, "nested")
outer.add_edge("nested", END)
agent = outer.compile()
'''
HIDDEN_SOURCE = SINGLE_SOURCE + '''
inner = {"graph": agent}
outer = StateGraph(State)
async def hidden(state):
    return await inner["graph"].ainvoke(state)
outer.add_node("hidden", hidden)
outer.add_node("right", lambda state: ask({"branch": "right"}))
outer.add_edge(START, "hidden")
outer.add_edge(START, "right")
outer.add_edge("hidden", END)
outer.add_edge("right", END)
agent = outer.compile()
'''
WRAPPED_SOURCE = SINGLE_SOURCE + '''
inner = agent
outer = StateGraph(State)
async def hidden(state):
    return await inner.ainvoke(state)
outer.add_node("hidden", hidden)
outer.add_node("right", lambda state: ask({"branch": "right"}))
outer.add_edge(START, "hidden")
outer.add_edge(START, "right")
outer.add_edge("hidden", END)
outer.add_edge("right", END)
agent = outer.compile()
'''

SUBGRAPH_HEADER = HEADER.replace("builder = StateGraph(State)\n", '''
class SubIn(TypedDict):
    branch: str

class Sub(SubIn):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def sub(fixed=None):
    inner = StateGraph(Sub)
    inner.add_node("ask", lambda state: ask({"branch": fixed or state["branch"]}))
    inner.add_edge(START, "ask")
    inner.add_edge("ask", END)
    return inner.compile()

builder = StateGraph(State)
''')
SUBGRAPH_PARALLEL_SOURCE = SUBGRAPH_HEADER + '''
builder.add_node("left", sub("left"))
builder.add_node("right", sub("right"))
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
SUBGRAPH_SEND_SOURCE = SUBGRAPH_HEADER + '''
builder.add_node("ask", sub())
builder.add_conditional_edges(START, lambda state: [Send("ask", {"branch": name}) for name in ("left", "right")])
builder.add_edge("ask", END)
agent = builder.compile()
'''
MIXED_SOURCE = SUBGRAPH_HEADER + '''
builder.add_node("left", lambda state: ask({"branch": "left"}))
builder.add_node("right", sub("right"))
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
INNER_PARALLEL_SOURCE = SUBGRAPH_HEADER + '''
inner = StateGraph(Sub)
inner.add_node("left", lambda state: ask({"branch": "left"}))
inner.add_node("right", lambda state: ask({"branch": "right"}))
inner.add_edge(START, "left")
inner.add_edge(START, "right")
inner.add_edge("left", END)
inner.add_edge("right", END)
builder.add_node("both", inner.compile())
builder.add_edge(START, "both")
builder.add_edge("both", END)
agent = builder.compile()
'''


def envelope(values, **fields):
    return {"__omega_command__": {"resume_map": values, **fields}}


def counts(root):
    return {name: len((root / name).read_text()) if (root / name).is_file() else 0
            for name in COUNT_NAMES}


async def checkpoint(root):
    """Read all checkpoint contents/pending writes to detect non-atomic refusal."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if not P.is_pg() and not database.is_file():
        raise AssertionError("adapter_checkpoint_missing")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("adapter_checkpoint_missing")
        return saved.config, saved.checkpoint, saved.metadata, saved.pending_writes


async def native_oracle(database, *, fanout=False, partial=False):
    """Independent pinned SDK; reopen saver/recompile graph at every step."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, Send, interrupt

    calls, rows, ids = [], [], {}
    groups = (("left",), ("right",)) if partial else (("left", "right"),)
    for group in (None, *groups):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            def ask(state):
                branch = state["branch"]
                calls.append(branch + "-before")
                answer = interrupt({"branch": branch})
                calls.append(branch + "-after")
                return {"total": 1, "steps": [answer]}

            builder = StateGraph(S.OracleState)
            if fanout:
                builder.add_node("ask", ask)
                builder.add_conditional_edges(START, lambda state: [
                    Send("ask", {"branch": name}) for name in ("left", "right")])
                builder.add_edge("ask", END)
            else:
                builder.add_node("left", lambda state: ask({"branch": "left"}))
                builder.add_node("right", lambda state: ask({"branch": "right"}))
                for name in ("left", "right"):
                    builder.add_edge(START, name)
                    builder.add_edge(name, END)
            graph = builder.compile(checkpointer=saver)
            value = S.INPUT if group is None else Command(resume={ids[name]: ANSWERS[name] for name in group})
            output = await graph.ainvoke(value, {"configurable": {"thread_id": "native-parallel"}}, durability="sync")
            pending = output.get("__interrupt__", ())
            ids.update({pause.value["branch"]: pause.id for pause in pending})
            rows.append({"prompts": sorted((pause.value for pause in pending), key=lambda item: item["branch"]),
                         "output": None if pending else output,
                         "counts": {name: calls.count(name) for name in COUNT_NAMES}})
    return rows


async def source_oracle(source, root, groups):
    """Independent pinned SDK run of the SAME graph source: reopen saver/recompile at every step."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command

    work = root / "oracle"
    work.mkdir()
    rows, ids = [], {}
    for group in (None, *groups):
        module = types.ModuleType("oracle_graph")
        module.__file__ = str(work / "graph.py")
        sys.modules["oracle_graph"] = module  # typing resolves TypedDict hints through sys.modules
        namespace = vars(module)
        exec(compile(source, "oracle_graph", "exec"), namespace)
        async with AsyncSqliteSaver.from_conn_string(str(work / "native.sqlite3")) as saver:
            graph = namespace["agent"].builder.compile(checkpointer=saver)
            value = S.INPUT if group is None else Command(resume={ids[name]: ANSWERS[name] for name in group})
            output = await graph.ainvoke(value, {"configurable": {"thread_id": "native-subgraph"}}, durability="sync")
        pending = output.get("__interrupt__", ())
        ids.update({pause.value["branch"]: pause.id for pause in pending})
        rows.append({"prompts": sorted((pause.value for pause in pending), key=lambda item: item["branch"]),
                     "output": None if pending else {key: value for key, value in output.items() if key != "__interrupt__"},
                     "counts": counts(work)})
    return rows


def cases():
    class Helpers(S.Assertions):
        def turn(self, runtime, resume=None, kind="interrupt"):
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            return self.terminal(frames, kind)

        def pending(self, runtime, root):
            self.ready(runtime, ["chosen"])
            terminal = self.turn(runtime)
            values = terminal["value"]
            self.assertIsInstance(values, list)
            self.assertEqual(len(values), 2)
            for item in values:
                self.assertEqual(set(item), {"id", "value"})
                self.assertIsInstance(item["id"], str)
                self.assertTrue(item["id"])
            ids = {item["value"]["branch"]: item["id"] for item in values}
            self.assertEqual(set(ids), set(ANSWERS))
            self.assertEqual(len(set(ids.values())), 2)
            saved = asyncio.run(checkpoint(root))
            native_ids = {pause.value["branch"]: pause.id
                          for _, channel, pauses in saved[3] if channel == "__interrupt__"
                          for pause in pauses}
            self.assertEqual(ids, native_ids)
            return ids, terminal

        def matches(self, terminal, expected, root):
            if expected["prompts"]:
                self.assertEqual(terminal["kind"], "interrupt")
                value = terminal["value"]
                prompts = [item["value"] for item in value] if isinstance(value, list) else [value]
                self.assertEqual(sorted(prompts, key=lambda item: item["branch"]), expected["prompts"])
            else:
                self.assertEqual(terminal, {"kind": "final", "output": expected["output"]})
            self.assertEqual(counts(root), expected["counts"])

        def refused(self, runtime, root, value):
            before, before_counts = asyncio.run(checkpoint(root)), counts(root)
            status, frames = S.request(runtime, "chosen", resume=value)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], "invalid_resume_command")
            self.assertEqual([frame["kind"] for frame in frames], ["error"])
            self.assertEqual(asyncio.run(checkpoint(root)), before)
            self.assertEqual(counts(root), before_counts)

        def exercise(self, *, fanout=False, partial=False, restart=False):
            source = SEND_SOURCE if fanout else PARALLEL_SOURCE
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", fanout=fanout, partial=partial))
                groups = (("left",), ("right",)) if partial else (("left", "right"),)
                with contextlib.ExitStack() as stack:
                    runtime = stack.enter_context(S.child(root))
                    ids, terminal = self.pending(runtime, root)
                    self.matches(terminal, oracle[0], root)
                    for index, group in enumerate(groups, 1):
                        if restart:
                            previous = runtime.process
                            stack.close()
                            self.assertIsNotNone(previous.poll())
                            runtime = stack.enter_context(S.child(root))
                            self.assertNotEqual(runtime.process.pid, previous.pid)
                            self.ready(runtime, ["chosen"])
                        final = index == len(groups)
                        terminal = self.turn(runtime, envelope({ids[name]: ANSWERS[name] for name in group}),
                                             "final" if final else "interrupt")
                        self.matches(terminal, oracle[index], root)
                        if not final:
                            self.assertEqual(terminal, {"kind": "interrupt", "value": {"branch": "right"}})
                            # A previously resumed ID must no longer be accepted, even
                            # when it accompanies a valid remaining ID and state edit.
                            self.refused(runtime, root, envelope(
                                {ids[name]: ANSWERS[name] for name in ANSWERS}, update={"total": 100}))
                    self.assertEqual(terminal["output"],
                                     {"total": 4, "steps": ["input", ANSWERS["left"], ANSWERS["right"]]})

        def exercise_source(self, source, groups, *, restart=False, stale=False):
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(source_oracle(source, root, groups))
                self.assertEqual([row["prompts"] for row in oracle][0], [{"branch": "left"}, {"branch": "right"}])
                marker = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}),
                                       "interrupt-refused.json")
                with contextlib.ExitStack() as stack:
                    runtime = stack.enter_context(S.child(root))
                    ids, terminal = self.pending(runtime, root)
                    self.matches(terminal, oracle[0], root)
                    for index, group in enumerate(groups, 1):
                        if restart:
                            previous = runtime.process
                            stack.close()
                            self.assertIsNotNone(previous.poll())
                            runtime = stack.enter_context(S.child(root))
                            self.ready(runtime, ["chosen"])
                        final = index == len(groups)
                        terminal = self.turn(runtime, envelope({ids[name]: ANSWERS[name] for name in group}),
                                             "final" if final else "interrupt")
                        self.matches(terminal, oracle[index], root)
                        self.assertFalse(marker.exists())
                        if stale and not final:
                            # Already-answered and unknown ids are refused before any write.
                            answered = {ids[name]: ANSWERS[name] for name in group}
                            self.refused(runtime, root, envelope(answered))
                            self.refused(runtime, root, envelope({**answered, "unknown-id": "bad"}))
                            self.assertFalse(marker.exists())
                    self.assertEqual(terminal["output"], oracle[-1]["output"])
            return oracle

    class ParallelInterrupts(Helpers):
        def test_two_parallel_interrupts_list_then_resume_both(self):
            self.exercise()

        def test_partial_map_leaves_one_pending_then_resumes(self):
            self.exercise(partial=True)

        def test_partial_maps_survive_child_restart_between_every_step(self):
            self.exercise(partial=True, restart=True)

        def test_send_fanout_interrupts_list_then_resume_both(self):
            self.exercise(fanout=True)

        def test_send_fanout_partial_maps_survive_child_restart(self):
            self.exercise(fanout=True, partial=True, restart=True)

        def test_declared_subgraph_branches_list_then_resume_both(self):
            self.exercise_source(SUBGRAPH_PARALLEL_SOURCE, (("left", "right"),))

        def test_send_fanout_to_a_subgraph_node_lists_then_resumes_both(self):
            self.exercise_source(SUBGRAPH_SEND_SOURCE, (("left", "right"),))

        def test_nested_subgraph_pauses_list_then_resume_both(self):
            self.exercise_source(NESTED_SOURCE, (("left", "right"),))

        def test_root_and_subgraph_pauses_mixed_resume_both(self):
            self.exercise_source(MIXED_SOURCE, (("left", "right"),))

        def test_subgraph_partial_maps_survive_child_restart_between_steps(self):
            self.exercise_source(SUBGRAPH_PARALLEL_SOURCE, (("left",), ("right",)), restart=True)

        def test_nested_partial_maps_survive_child_restart_between_steps(self):
            self.exercise_source(NESTED_SOURCE, (("right",), ("left",)), restart=True)

        def test_subgraph_partial_maps_refuse_answered_and_unknown_ids_atomically(self):
            self.exercise_source(SUBGRAPH_PARALLEL_SOURCE, (("right",), ("left",)), stale=True)

        def test_send_fanout_subgraph_partial_maps_survive_child_restart(self):
            self.exercise_source(SUBGRAPH_SEND_SOURCE, (("left",), ("right",)), restart=True, stale=True)

        def test_mixed_root_and_subgraph_answer_the_subgraph_first(self):
            self.exercise_source(MIXED_SOURCE, (("right",), ("left",)), restart=True, stale=True)

        def test_mixed_root_and_subgraph_answer_the_root_first(self):
            self.exercise_source(MIXED_SOURCE, (("left",), ("right",)), restart=True, stale=True)

        def test_one_subgraph_holding_two_parallel_pauses_partial_maps(self):
            self.exercise_source(INNER_PARALLEL_SOURCE, (("left",), ("right",)), restart=True, stale=True)

        def test_nested_partial_maps_refuse_answered_ids_atomically(self):
            self.exercise_source(NESTED_SOURCE, (("left",), ("right",)), stale=True)

        def test_subgraph_unknown_id_refused_atomically_without_refusal_marker(self):
            with S.project(SUBGRAPH_PARALLEL_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(source_oracle(SUBGRAPH_PARALLEL_SOURCE, root, (("left", "right"),)))
                marker = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}),
                                       "interrupt-refused.json")
                with S.child(root) as runtime:
                    ids, _ = self.pending(runtime, root)
                    self.refused(runtime, root, envelope({ids["left"]: ANSWERS["left"], "unknown-id": "bad"},
                                                         update={"total": 100}))
                    self.assertFalse(marker.exists())
                    terminal = self.turn(runtime, envelope({ids[name]: ANSWERS[name] for name in ANSWERS}), "final")
                    self.assertEqual(terminal["output"], oracle[-1]["output"])
                    self.assertFalse(marker.exists())

        def test_admitted_subgraph_set_is_not_poisoned_by_later_refusals(self):
            with S.project(SUBGRAPH_PARALLEL_SOURCE, GRAPHS) as root:
                marker = root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"}),
                                       "interrupt-refused.json")
                with S.child(root) as runtime:
                    ids, _ = self.pending(runtime, root)
                    for value in (envelope(None), envelope({}), envelope({"unknown-id": "x"})):
                        self.refused(runtime, root, value)
                self.assertFalse(marker.exists())
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    terminal = self.turn(restarted, envelope({ids[name]: ANSWERS[name] for name in ANSWERS}), "final")
                    self.assertEqual(terminal["kind"], "final")
                    self.assertFalse(marker.exists())

        def test_unknown_id_with_valid_id_and_update_refused_atomically(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3"))
                with S.child(root) as runtime:
                    ids, _ = self.pending(runtime, root)
                    self.refused(runtime, root, envelope({ids["left"]: ANSWERS["left"], "unknown-id": "bad"},
                                                         update={"total": 100, "steps": ["must-not-apply"]}))
                self.assertIsNotNone(runtime.process.poll())
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    terminal = self.turn(restarted, envelope({ids[name]: ANSWERS[name] for name in ANSWERS}), "final")
                    self.matches(terminal, oracle[-1], root)

        def test_malformed_maps_refused_atomically_then_recover(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                ids, _ = self.pending(runtime, root)
                valid = {ids[name]: ANSWERS[name] for name in ANSWERS}
                for value in (envelope(None), envelope([]), envelope("answer"), envelope({}),
                              envelope(valid, resume="ambiguous"), envelope(valid, extra=True),
                              envelope(valid, goto="missing"), envelope(valid, graph="parent")):
                    self.refused(runtime, root, value)
                terminal = self.turn(runtime, envelope(valid), "final")
                self.assertEqual(terminal["output"], {"total": 4, "steps": ["input", *ANSWERS.values()]})

        def test_static_breakpoint_maps_refused_atomically_then_continue(self):
            for when, node in (("before", "finish"), ("after", "start")):
                source = STATIC_SOURCE.replace('interrupt_before=["finish"]', f'interrupt_{when}=["{node}"]')
                with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.turn(runtime),
                                     {"kind": "interrupt", "value": {"breakpoint": when, "node": node}})
                    self.assertEqual(counts(root), {"left-before": 1, "left-after": 1,
                                                  "right-before": 0, "right-after": 0})
                    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
                    marker = root.joinpath(".data", *parts, "static-interrupt.json")
                    paused = marker.read_bytes()
                    for value in (envelope({"unknown-id": "answer"}, update={"total": 100}, goto="finish"),
                                  envelope(None), envelope([]), envelope("answer"), envelope({}),
                                  envelope({"unknown-id": "answer"}, resume="ambiguous"),
                                  {**envelope({"unknown-id": "answer"}), "extra": True}):
                        self.refused(runtime, root, value)
                        self.assertEqual(marker.read_bytes(), paused)
                    # A non-map command payload still means ordinary static continuation.
                    self.assertEqual(self.turn(runtime, {"__omega_command__": {"resume": "continue"}}, "final"),
                                     {"kind": "final", "output": {"total": 4,
                                      "steps": ["input", "started", "finished"]}})
                    self.assertEqual(counts(root), {name: 1 for name in COUNT_NAMES})
                    self.assertFalse(marker.exists())

        def test_stale_map_after_dynamic_to_static_refused_then_continue(self):
            with S.project(DYNAMIC_STATIC_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.turn(runtime), {"kind": "interrupt", "value": {"branch": "left"}})
                    saved = asyncio.run(checkpoint(root))
                    ids = [pause.id for _, channel, pauses in saved[3] if channel == "__interrupt__"
                           for pause in pauses]
                    self.assertEqual(len(ids), 1)
                    self.assertEqual(self.turn(runtime, ANSWERS["left"]),
                                     {"kind": "interrupt", "value": {"breakpoint": "before", "node": "finish"}})
                self.assertIsNotNone(runtime.process.poll())
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(counts(root), {"left-before": 2, "left-after": 1,
                                                  "right-before": 0, "right-after": 0})
                    for value in (envelope({ids[0]: ANSWERS["left"]}, update={"total": 100}, goto="finish"),
                                  envelope({ids[0]: ANSWERS["left"], "unknown-id": "answer"}),
                                  envelope(None), envelope({})):
                        self.refused(restarted, root, value)
                    self.assertEqual(self.turn(restarted, {"continue": True}, "final"),
                                     {"kind": "final", "output": {"total": 4,
                                      "steps": ["input", ANSWERS["left"], "finished"]}})
                    self.assertEqual(counts(root), {"left-before": 2, "left-after": 1,
                                                  "right-before": 1, "right-after": 1})

        def test_maps_without_pending_interrupts_refused_atomically(self):
            with S.project(SINGLE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime), {"kind": "interrupt", "value": {"branch": "left"}})
                saved = asyncio.run(checkpoint(root))
                ids = [pause.id for _, channel, pauses in saved[3] if channel == "__interrupt__"
                       for pause in pauses]
                self.assertEqual(len(ids), 1)
                self.assertEqual(self.turn(runtime, ANSWERS["left"], "final"),
                                 {"kind": "final", "output": {"total": 3, "steps": ["input", ANSWERS["left"]]}})
                for value in (envelope({ids[0]: ANSWERS["left"]}, update={"total": 100}),
                              envelope({"unknown-id": "answer"}), envelope(None), envelope([]), envelope({})):
                    self.refused(runtime, root, value)
                self.assertEqual(self.turn(runtime, "ordinary-resume", "error")["code"], "unsupported_resume")

    class ParallelControls(Helpers):
        def test_single_interrupt_frame_bytes_unchanged(self):
            with S.project(SINGLE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime)
                self.assertEqual(json.dumps(terminal, allow_nan=False).encode(),
                                 b'{"kind": "interrupt", "value": {"branch": "left"}}')
                self.assertEqual(self.turn(runtime, ANSWERS["left"], "final"),
                                 {"kind": "final", "output": {"total": 3, "steps": ["input", ANSWERS["left"]]}})

        def test_wrapped_child_the_sdk_discovers_mixed_with_root_resumes_like_native(self):
            self.exercise_source(WRAPPED_SOURCE, (("left", "right"),))

        def test_hidden_child_mixed_with_root_interrupt_is_listed_and_answered_by_id(self):
            # FLIPPED from "still refused": a runtime-created child pause beside a root pause is proven
            # one by one, both ids are published together, and an answer map completes like native.
            with S.project(HIDDEN_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                values = self.turn(runtime)["value"]
                self.assertEqual(sorted(item["value"]["branch"] for item in values), ["left", "right"])
                ids = {item["value"]["branch"]: item["id"] for item in values}
                self.assertFalse((S.REGISTRY and (root / ".data").exists()) and any(
                    path.name == "interrupt-refused.json" for path in (root / ".data").rglob("*")))
                terminal = self.turn(runtime, envelope({ids[name]: ANSWERS[name] for name in ids}), "final")
                # The value a native run of this exact graph produces (the hidden child re-reads the input).
                self.assertEqual(terminal["output"], {"total": 6, "steps": ["input", "input", *ANSWERS.values()]})
                self.assertEqual(counts(root)["left-after"], 1)
                self.assertEqual(counts(root)["right-after"], 1)

        def origin_refused(self, source):
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.turn(runtime, kind="error")["code"], "unsupported_interrupt")
                    before = asyncio.run(checkpoint(root))
                    before_counts = counts(root)
                with S.child(root) as restarted:
                    self.ready(restarted, ["chosen"])
                    self.assertEqual(self.turn(restarted, envelope({"unknown-id": "answer"}), "error")["code"],
                                     "unsupported_interrupt")
                    self.assertEqual(asyncio.run(checkpoint(root)), before)
                    self.assertEqual(counts(root), before_counts)
                    self.assertEqual(counts(root)["left-after"], 0)
                    self.assertEqual(counts(root)["right-after"], 0)

    return ParallelInterrupts, ParallelControls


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
    spec = importlib.util.spec_from_file_location("_parallel_interrupt_selection", selection)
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
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                for fanout in (False, True):
                    for partial in (False, True):
                        key = f"fanout-{fanout}-partial-{partial}"
                        rows = asyncio.run(native_oracle(root / (key + ".sqlite3"), fanout=fanout, partial=partial))
                        expected_prompts = [[{"branch": "left"}, {"branch": "right"}]]
                        if partial:
                            expected_prompts.append([{"branch": "right"}])
                        expected_prompts.append([])
                        if ([row["prompts"] for row in rows] != expected_prompts or
                                rows[-1]["output"] != {"total": 4, "steps": ["input", *ANSWERS.values()]}):
                            raise RuntimeError("native_parallel_interrupts_unavailable")
                        native_rows[key] = rows
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-parallel-interrupt-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_parallel_oracles": native_rows,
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
        print("SETUP_ERROR parallel_interrupt_fixture", flush=True)
        raise SystemExit(2)
