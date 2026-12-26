"""Cloud-only Command envelopes; pinned LangGraph/SQLite and real loopback child.

The resume field may contain {"__omega_command__": {"resume": value,
"update": {...} or [[key, value], ...], "goto": target or [target, ...]}}, where
a target is a node name or {"node": name, "input": JSON} for a native
Send(name, input) to a declared node (never __start__/__end__). Update pairs
become native (key, value) tuples; an empty pair list is native's no-op update.
Native goto adds work; it never cancels a suspended task or overrides a static
edge. The native oracle builds its own Send objects and tuples from a separate
case table (WIRE_ROWS), never the adapter's converter. No model/external
network is used. This is not built TypeScript, Studio, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import sys


def _sibling(name):
    """Load a helper that sits beside this file: `python -I` leaves this folder off sys.path."""
    spec = importlib.util.spec_from_file_location(name, Path(__file__).resolve().with_name(name + ".py"))
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


P = _sibling("_pg_reads")

SELECTION_SHA256 = "0664f471cb7c3dd71c3c188614efb0e22ab212d2f80fcd90d0b4337b22ac7282"
S = None
PROMPT = {"question": "Choose continuation"}
GRAPHS = {"chosen": "./selected.py:agent"}
NODES = ("ask", "middle", "late", "alternate")
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import Command, interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]

def count(name):
    with Path(__file__).with_name(name + "-calls").open("a") as counter:
        counter.write("x")

def ask(state):
    answer = interrupt({"question": "Choose continuation"})
    count("ask")
    return Command(update={"total": 1, "steps": [answer]},
                   goto="middle" if answer == "continue" else ())

def middle(state):
    count("middle")
    return {"total": 100, "steps": ["middle"]}

def late(state):
    count("late")
    return {"total": 10, "steps": ["late:" + str(state["total"])]}

def alternate(state):
    count("alternate")
    return {"total": 1000, "steps": ["alternate"]}

builder = StateGraph(State)
for name, node in (("ask", ask), ("middle", middle), ("late", late), ("alternate", alternate)):
    builder.add_node(name, node)
builder.add_edge(START, "ask")
builder.add_edge("middle", "late")
builder.add_edge("late", END)
builder.add_edge("alternate", END)
agent = builder.compile()
'''


def wire_rows():
    """(wire JSON fields, native Command kwargs): each side written out on its own."""
    from langgraph.types import Send

    return {
        "send_only": ({"resume": "skip", "goto": {"node": "late", "input": {"total": 3}}},
                      {"resume": "skip", "goto": Send("late", {"total": 3})}),
        "send_and_update": ({"resume": "skip", "goto": [{"node": "late", "input": {"total": 40}}], "update": {"total": 5}},
                            {"resume": "skip", "goto": [Send("late", {"total": 40})], "update": {"total": 5}}),
        "mixed_name_and_send": ({"resume": "skip", "goto": ["alternate", {"node": "late", "input": {"total": 2, "steps": []}}]},
                                {"resume": "skip", "goto": ["alternate", Send("late", {"total": 2, "steps": []})]}),
        "reducer_duplicate_pairs": ({"resume": "skip", "goto": "late",
                                     "update": [["steps", ["a"]], ["steps", ["b"]], ["total", 2], ["total", 3]]},
                                    {"resume": "skip", "goto": "late",
                                     "update": [("steps", ["a"]), ("steps", ["b"]), ("total", 2), ("total", 3)]}),
        "pairs_and_send": ({"resume": "skip", "update": [["total", 5], ["steps", ["x"]]],
                            "goto": [{"node": "late", "input": {"total": 1}}]},
                           {"resume": "skip", "update": [("total", 5), ("steps", ["x"])],
                            "goto": [Send("late", {"total": 1})]}),
        "empty_pairs": ({"resume": "skip", "goto": "late", "update": []},
                        {"resume": "skip", "goto": "late", "update": []}),
        "empty_object": ({"resume": "skip", "goto": "late", "update": {}},
                         {"resume": "skip", "goto": "late", "update": {}}),
        "empty_pairs_resume_only": ({"resume": "skip", "update": []}, {"resume": "skip", "update": []}),
        "empty_object_resume_only": ({"resume": "skip", "update": {}}, {"resume": "skip", "update": {}}),
    }


def envelope(**fields):
    return {"__omega_command__": fields}


def native_fields(fields):
    """The oracle's Command fields: a goto Send as JSON becomes LangGraph's Send."""
    from langgraph.types import Send

    def target(value):
        return Send(value["node"], value["input"]) if isinstance(value, dict) else value
    if "goto" not in fields:
        return fields
    goto = fields["goto"]
    return {**fields, "goto": [target(item) for item in goto] if isinstance(goto, list) else target(goto)}


def join_reference(command):
    """The graph of the native goto-rerun tests (packages/studio/src/runs/run-command-goto-rerun.test.ts), run on the installed
    LangGraph in process: pre and d run first, pre -> ask (interrupt) -> b and c, and b, c and d join into post. The first call
    stops at ask; then `command` is sent. Returns the nodes that ran before the command, those that ran after it in order, the
    update stream's names step by step, and the tasks still pending."""
    import operator
    from typing import Annotated, TypedDict
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import interrupt

    JoinState = TypedDict("JoinState", {"log": Annotated[list, operator.add]})  # the functional form: this module's annotations are strings

    def plain(name):
        def node(state):
            return {"log": [name]}
        node.__name__ = name
        return node

    def ask(state):
        answer = interrupt("go?")
        return {"log": ["ask"]} if answer else {"log": ["ask?"]}

    builder = StateGraph(JoinState)
    for name in ("pre", "d", "b", "c", "post"):
        builder.add_node(name, plain(name))
    builder.add_node("ask", ask)
    builder.add_edge(START, "pre")
    builder.add_edge(START, "d")
    builder.add_edge("pre", "ask")
    builder.add_edge("ask", "b")
    builder.add_edge("ask", "c")
    builder.add_edge(["b", "c", "d"], "post")
    builder.add_edge("post", END)
    graph = builder.compile(checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "join"}}
    first = graph.invoke({"log": []}, config)["log"]
    # A checkpoint event opens each step. The tasks of one step run in parallel threads and stream their updates in the order
    # they finish, so each step's names are sorted (as the native twin's afterResume sorts them) and the steps keep their order.
    steps = []
    for mode, event in graph.stream(command, config, stream_mode=["checkpoints", "updates"]):
        if mode == "checkpoints":
            steps.append([])
        else:
            steps[-1].extend("INTERRUPT" if name == "__interrupt__" else name for name in event)
    snapshot = graph.get_state(config)
    return {"before": sorted(first), "after": snapshot.values["log"][len(first):],
            "updates": [sorted(step) for step in steps if step], "pending": list(snapshot.next)}


def counts(root):
    return {name: len((root / (name + "-calls")).read_text())
            if (root / (name + "-calls")).is_file() else 0 for name in NODES}


async def checkpoint(root):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if not P.is_pg() and not database.is_file():
        raise AssertionError("adapter_sqlite_checkpoint_missing")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("adapter_thread_checkpoint_missing")
        # Include pending writes and metadata, not just the visible state values.
        return saved


async def native_oracle(database, commands, *, static_edge=False):
    """Independent SDK graph; saver and compiled graph reopened for each turn."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    calls, rows = [], []
    for value in (S.INPUT, *(Command(**native_fields(fields)) for fields in commands)):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            builder = StateGraph(S.OracleState)

            def ask(state):
                answer = interrupt(PROMPT)
                calls.append("ask")
                return Command(update={"total": 1, "steps": [answer]},
                               goto="middle" if answer == "continue" else ())

            def middle(state):
                calls.append("middle")
                return {"total": 100, "steps": ["middle"]}

            def late(state):
                calls.append("late")
                return {"total": 10, "steps": ["late:" + str(state["total"])]}

            def alternate(state):
                calls.append("alternate")
                return {"total": 1000, "steps": ["alternate"]}

            for name, node in (("ask", ask), ("middle", middle), ("late", late), ("alternate", alternate)):
                builder.add_node(name, node)
            builder.add_edge(START, "ask")
            builder.add_edge("middle", "late")
            builder.add_edge("late", END)
            builder.add_edge("alternate", END)
            if static_edge:
                builder.add_edge("ask", "middle")
            graph = builder.compile(checkpointer=saver)
            config = {"configurable": {"thread_id": "native-goto"}, "callbacks": []}
            updates = []
            async for value in graph.astream(value, config, stream_mode="updates", durability="sync"):
                updates.extend(name for name in value if name not in ("__interrupt__", "__metadata__"))
            snapshot = await graph.aget_state(config)
            # Persisted channel values, as the adapter side reads them: an update-only
            # Command stays a pending write until the interrupted task resumes.
            raw = (await saver.aget_tuple(config)).checkpoint["channel_values"]
            pending = [item for task in snapshot.tasks for item in task.interrupts]
            if len(pending) > 1:
                raise RuntimeError("native_oracle_interrupt_shape")
            terminal = ({"kind": "interrupt", "value": pending[0].value} if pending else
                        {"kind": "final", "output": snapshot.values})
            rows.append({"terminal": terminal, "state": {key: raw.get(key) for key in snapshot.values},
                         "updates": sorted(updates),
                         "counts": {name: calls.count(name) for name in NODES}})
    return rows


def cases():
    class Checks(S.Assertions):
        def stage(self, runtime, root, resume, expected):
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            terminal = expected["terminal"]
            self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
            self.assertEqual(sorted(frame["node"] for frame in frames if frame["kind"] == "update"),
                             expected["updates"])
            self.assertEqual(counts(root), expected["counts"])
            saved = asyncio.run(checkpoint(root)).checkpoint["channel_values"]
            self.assertEqual({key: saved[key] for key in S.INPUT}, expected["state"])

        def exercise(self, commands, *, restart=False, static_edge=False, plain=False, native=None):
            source = SOURCE.replace("agent = builder.compile()", 'builder.add_edge("ask", "middle")\nagent = builder.compile()') if static_edge else SOURCE
            with S.project(source, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", commands if native is None else native,
                                                   static_edge=static_edge))
                values = [None] + [fields["resume"] if plain else envelope(**fields) for fields in commands]
                if restart:
                    previous = None
                    for value, expected in zip(values, oracle, strict=True):
                        with S.child(root) as runtime:
                            self.assertIsNot(runtime.process, previous)
                            self.ready(runtime, ["chosen"])
                            self.stage(runtime, root, value, expected)
                            previous = runtime.process
                        self.assertIsNotNone(previous.poll())
                else:
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        for value, expected in zip(values, oracle, strict=True):
                            self.stage(runtime, root, value, expected)
                return oracle

        def wire(self, *names, restart=False):
            rows = wire_rows()
            return self.exercise([rows[name][0] for name in names], restart=restart,
                                 native=[rows[name][1] for name in names])

        def refusal(self, runtime, value, code="invalid_resume_command"):
            status, frames = S.request(runtime, "chosen", resume=value)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], code)
            self.assertEqual(len(frames), 1)

    class CommandGoto(Checks):
        def test_goto_later_node_skips_middle_matches_native(self):
            rows = self.exercise([{"resume": "skip", "goto": "late"}])
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 0})
            self.assertEqual(rows[-1]["terminal"]["kind"], "final")

        def test_goto_with_update_applies_reducers_before_nodes(self):
            rows = self.exercise([{"resume": "skip", "goto": "late", "update": {"total": 5, "steps": ["edited"]}}])
            self.assertEqual(rows[-1]["state"]["total"], 18)
            self.assertIn("edited", rows[-1]["state"]["steps"])
            self.assertIn("late:7", rows[-1]["state"]["steps"])

        def test_goto_list_schedules_each_target(self):
            rows = self.exercise([{"resume": "skip", "goto": ["late", "alternate"]}])
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 1})

        def test_goto_send_runs_the_node_with_its_own_input(self):
            rows = self.exercise([{"resume": "skip", "goto": {"node": "late", "input": {"total": 40, "steps": []}}}])
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 0})
            self.assertIn("late:40", rows[-1]["state"]["steps"])

        def test_goto_list_mixes_names_and_sends(self):
            rows = self.exercise([{"resume": "skip", "goto": ["alternate", {"node": "late", "input": {"total": 2, "steps": []}}]}])
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 1})
            self.assertIn("late:2", rows[-1]["state"]["steps"])

        def test_goto_without_resume_preserves_pending_interrupt(self):
            rows = self.exercise([{"goto": "late"}, {"resume": "skip"}])
            self.assertEqual(rows[1]["terminal"], {"kind": "interrupt", "value": PROMPT})
            self.assertEqual(rows[1]["counts"], {"ask": 0, "middle": 0, "late": 1, "alternate": 0})
            self.assertEqual(rows[-1]["terminal"]["kind"], "final")

        def test_update_only_envelope_preserves_pending_interrupt(self):
            rows = self.exercise([{"update": {"total": 5}}, {"resume": "skip"}])
            self.assertEqual(rows[1]["terminal"], {"kind": "interrupt", "value": PROMPT})
            self.assertEqual(rows[1]["counts"], dict.fromkeys(NODES, 0))
            self.assertEqual(rows[-1]["state"]["total"], 8)

        def test_goto_after_child_restart_matches_native(self):
            self.exercise([{"resume": "skip", "goto": "late", "update": {"total": 5}}], restart=True)

        def test_goto_keeps_native_static_edges(self):
            rows = self.exercise([{"resume": "skip", "goto": "late"}], static_edge=True)
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 1, "late": 2, "alternate": 0})

        def test_resume_update_envelope_without_goto(self):
            rows = self.exercise([{"resume": "continue", "update": {"total": 5, "steps": ["edited"]}}])
            self.assertEqual(rows[-1]["state"]["total"], 118)
            self.assertIn("late:108", rows[-1]["state"]["steps"])

        def test_unknown_node_refused_atomically_then_valid_resume(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", [{"resume": "skip", "goto": "late"}]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.stage(runtime, root, None, oracle[0])
                    saved, before = asyncio.run(checkpoint(root)), counts(root)
                    for target in ("missing", ["late", "missing"]):
                        self.refusal(runtime, envelope(resume="skip", goto=target, update={"total": 999}))
                        self.assertEqual(asyncio.run(checkpoint(root)), saved)
                        self.assertEqual(counts(root), before)
                with S.child(root) as restarted:
                    self.assertEqual(asyncio.run(checkpoint(root)), saved)
                    self.stage(restarted, root, envelope(resume="skip", goto="late"), oracle[1])

        def test_parent_and_malformed_envelopes_refused_atomically(self):
            invalid = [
                envelope(resume="skip", goto="late", graph="PARENT"),
                envelope(resume="skip", goto="late", graph="__parent__"),
                envelope(resume="skip", goto=17),
                envelope(resume="skip", goto=["late", 17]),
                envelope(resume="skip", goto={"node": "late"}),
                envelope(resume="skip", goto={"node": "missing", "input": 1}),
                envelope(resume="skip", goto=[{"node": "late", "input": 1, "extra": True}]),
                envelope(resume="skip", goto=[]),
                envelope(resume="skip", goto="late", update={"total": 999, "unknown": 1}),
                envelope(resume="skip", goto="late", update={"branch:to:late": True}),
                envelope(resume=None, goto="late"),
                envelope(resume="skip", goto="late", extra=True),
                {"__omega_command__": []},
                {"__omega_command__": {"resume": "skip"}, "extra": True},
                envelope(),
            ]
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", []))
                self.stage(runtime, root, None, oracle[0])
                saved, before = asyncio.run(checkpoint(root)), counts(root)
                for value in invalid:
                    self.refusal(runtime, value)
                    self.assertEqual(asyncio.run(checkpoint(root)), saved)
                    self.assertEqual(counts(root), before)

    class CommandWireShapes(Checks):
        def test_send_only_goto_matches_native(self):
            rows = self.wire("send_only")
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 0})
            self.assertIn("late:3", rows[-1]["state"]["steps"])

        def test_send_with_update_matches_native(self):
            rows = self.wire("send_and_update")
            self.assertIn("late:40", rows[-1]["state"]["steps"])
            self.assertEqual(rows[-1]["state"]["total"], 18)  # 2 input + 5 update + 1 ask + 10 late; a Send's input is not a write

        def test_mixed_name_and_send_goto_matches_native(self):
            rows = self.wire("mixed_name_and_send")
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 1})
            self.assertIn("late:2", rows[-1]["state"]["steps"])

        def test_pair_update_reducer_duplicates_match_native(self):
            rows = self.wire("reducer_duplicate_pairs")
            self.assertEqual(rows[-1]["state"]["total"], 18)  # 2 input + 2 + 3 update + 1 ask + 10 late
            self.assertEqual(rows[-1]["state"]["steps"][:4], ["input", "a", "b", "skip"])

        def test_pair_update_and_send_after_child_restart_match_native(self):
            self.wire("pairs_and_send", restart=True)

        def test_empty_pair_update_is_native_no_op(self):
            rows = self.wire("empty_pairs")
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 0})

        def test_empty_object_update_is_native_no_op(self):
            rows = self.wire("empty_object")
            self.assertEqual(rows[-1]["counts"], {"ask": 1, "middle": 0, "late": 1, "alternate": 0})

        def test_empty_update_beside_a_resume_alone_is_native_no_op(self):
            for name in ("empty_pairs_resume_only", "empty_object_resume_only"):
                with self.subTest(row=name):
                    rows = self.wire(name)
                    self.assertEqual(rows[-1]["terminal"]["kind"], "final")

        def test_malformed_send_and_pairs_refused_atomically_then_valid_resume(self):
            invalid = [
                envelope(resume="skip", goto={"node": "late", "input": {}, "extra": 1}),
                envelope(resume="skip", goto=[{"node": "late"}]),
                envelope(resume="skip", goto={"input": {}}),
                envelope(resume="skip", goto={"node": 17, "input": {}}),
                envelope(resume="skip", goto={"node": "missing", "input": {}}),
                envelope(resume="skip", goto={"node": "__start__", "input": {}}),
                envelope(resume="skip", goto={"node": "__end__", "input": {}}),
                envelope(resume="skip", goto=["late", {"node": "missing", "input": {}}], update=[["total", 999]]),
                envelope(resume="skip", update=[["total", 1, 2]]),
                envelope(resume="skip", update=[[1, 2]]),
                envelope(resume="skip", update=[["", 2]]),
                envelope(resume="skip", update=["total"]),
                envelope(resume="skip", update=[["total", 999], ["unknown", 1]]),
                envelope(resume="skip", update=[["total", 999], ["branch:to:late", True]]),
                envelope(update=[]),
                envelope(update=[], goto=[]),
                envelope(update={}),
                envelope(update={}, goto=[]),
            ]
            rows = wire_rows()
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", [rows["send_only"][1]]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.stage(runtime, root, None, oracle[0])
                    saved, before = asyncio.run(checkpoint(root)), counts(root)
                    for value in invalid:
                        self.refusal(runtime, value)
                        self.assertEqual(asyncio.run(checkpoint(root)), saved)
                        self.assertEqual(counts(root), before)
                with S.child(root) as restarted:
                    self.assertEqual(asyncio.run(checkpoint(root)), saved)
                    self.stage(restarted, root, envelope(**rows["send_only"][0]), oracle[1])

        def test_describe_lists_the_command_input_capability(self):
            # Studio's Command editor offers Send targets and update pairs only to an entry that describes them.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, description = runtime.get("describe")
                self.assertEqual(status, 200)
                self.assertEqual([entry.get("commandInput") for entry in description["entries"]], ["send-pairs-v1"])

    class CommandControls(Checks):
        def test_plain_resume_unchanged(self):
            for value in ("continue", {"goto": "ordinary-answer", "update": {"total": 999}}, False, 0):
                self.exercise([{"resume": value}], plain=True)

        def test_envelope_without_pending_interrupt_is_unsupported(self):
            value = envelope(resume="skip", goto="late", update={"total": 999})
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "native.sqlite3", [{"resume": "skip"}]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.refusal(runtime, value, "unsupported_resume")
                    self.assertEqual(counts(root), dict.fromkeys(NODES, 0))
                    self.stage(runtime, root, None, oracle[0])
                    self.stage(runtime, root, "skip", oracle[1])
                    saved, before = asyncio.run(checkpoint(root)), counts(root)
                    self.refusal(runtime, value, "unsupported_resume")
                    self.assertEqual(asyncio.run(checkpoint(root)), saved)
                with S.child(root) as restarted:
                    self.refusal(restarted, value, "unsupported_resume")
                    self.assertEqual(asyncio.run(checkpoint(root)), saved)
                    self.assertEqual(counts(root), before)

    class CommandGotoRerun(Checks):
        """The LangGraph side of the native goto-rerun table: a goto target is an extra task of the resume step that keeps the
        trigger it would run on, and the nodes its edges lead to run again. The native twin is
        packages/studio/src/runs/run-command-goto-rerun.test.ts, which asserts the same orders step by step. No bridge child."""

        def rerun(self, **fields):
            from langgraph.types import Command
            return join_reference(Command(**fields))

        def test_resume_alone(self):
            row = self.rerun(resume="yes")
            self.assertEqual(row["before"], ["d", "pre"])
            self.assertEqual(row["after"], ["ask", "b", "c", "post"])
            self.assertEqual(row["pending"], [])

        def test_goto_d_runs_beside_ask_and_the_join_runs_once(self):
            row = self.rerun(resume="yes", goto="d")
            self.assertEqual(row["after"], ["ask", "d", "b", "c", "post"])
            self.assertEqual(row["pending"], [])

        def test_goto_post_runs_beside_ask_and_again_after_the_join(self):
            row = self.rerun(resume="yes", goto="post")
            self.assertEqual(row["after"], ["ask", "post", "b", "c", "post"])
            self.assertEqual(row["pending"], [])

        def test_goto_b_runs_beside_ask_and_again_as_its_successor(self):
            row = self.rerun(resume="yes", goto="b")
            self.assertEqual(row["after"], ["ask", "b", "b", "c", "post"])
            self.assertEqual(row["pending"], [])

        def test_goto_pre_triggers_ask_again_and_the_run_waits_there(self):
            row = self.rerun(resume="yes", goto="pre")
            self.assertEqual(row["after"], ["ask", "pre", "b", "c"])
            self.assertEqual(row["updates"], [["ask", "pre"], ["INTERRUPT", "b", "c"]])
            self.assertEqual(row["pending"], ["ask"])

        def test_goto_d_and_post_run_beside_ask(self):
            row = self.rerun(resume="yes", goto=["d", "post"])
            self.assertEqual(row["after"], ["ask", "d", "post", "b", "c", "post"])
            self.assertEqual(row["pending"], [])

        def test_goto_alone_runs_the_target_and_leaves_the_run_waiting(self):
            for target in ("post", "pre"):
                row = self.rerun(goto=target)
                self.assertEqual(row["updates"], [["INTERRUPT", target]])
                self.assertEqual(row["pending"], ["ask"])

    return CommandGoto, CommandWireShapes, CommandControls, CommandGotoRerun


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls", "rerun"), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_command_goto_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    goto, wire, controls, rerun = cases()
    red = (goto, wire)
    classes = (red if args.suite == "red" else (controls,) if args.suite == "controls" else (rerun,) if args.suite == "rerun"
               else (controls, *red, rerun))
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, []
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            # Read the installed pinned SDK's actual field defaults, not a stand-in.
            from dataclasses import fields
            from langgraph.types import Command
            defaults = {field.name: field.default for field in fields(Command)}
            if any(defaults.get(name, "missing") is not None for name in ("resume", "update", "graph")) or defaults.get("goto") != ():
                raise RuntimeError("native_command_fields_changed")
            with S.project() as root:
                native_rows = asyncio.run(native_oracle(root / "native-preflight.sqlite3", [{"resume": "skip", "goto": "late"}]))
            if native_rows[0]["terminal"] != {"kind": "interrupt", "value": PROMPT} or native_rows[-1]["counts"] != {"ask": 1, "middle": 0, "late": 1, "alternate": 0}:
                raise RuntimeError("native_goto_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-command-goto-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_goto_oracle": native_rows,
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
        print("SETUP_ERROR command_goto_fixture", flush=True)
        raise SystemExit(2)
