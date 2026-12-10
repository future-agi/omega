"""Cloud-only sequential LangGraph interrupts; real pinned SDK/SQLite/child.

Three regression cases require multiple root interrupts to remain resumable.
Single pending subgraph interrupts are also resumable. No model or external network is
used; HTTP is the existing fixture's loopback child transport. This is not Studio
activation, built TypeScript bridge, Docker, or deployment proof.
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

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
PROMPT_ONE = {"question": "First answer?"}
PROMPT_TWO = {"question": "Second answer?"}
ANSWER_ONE = "first-human-answer"
ANSWER_TWO = "second-human-answer"
OUTPUT = {"total": 4, "steps": ["input", ANSWER_ONE, ANSWER_TWO]}
FRESH_PROMPT = {"question": "New checkpoint answer?"}
FRESH_ANSWER = "new-checkpoint-answer"
FRESH_OUTPUT = {"total": 5, "steps": ["input", "input", FRESH_ANSWER]}
GRAPHS = {"chosen": "./selected.py:agent"}
SEQUENTIAL_COUNTS = ("ask1-after", "ask2-after")
DOUBLE_COUNTS = ("before-first", "between-interrupts", "after-second")

HEADER = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def count(name):
    with Path(__file__).with_name(name).open("a") as counter:
        counter.write("x")
'''
SEQUENTIAL_SOURCE = HEADER + '''
def ask1(state):
    answer = interrupt({"question": "First answer?"})
    count("ask1-after")
    return {"total": 1, "steps": [answer]}

def ask2(state):
    answer = interrupt({"question": "Second answer?"})
    count("ask2-after")
    return {"total": 1, "steps": [answer]}

builder = StateGraph(State)
builder.add_node("ask1", ask1)
builder.add_node("ask2", ask2)
builder.add_edge(START, "ask1")
builder.add_edge("ask1", "ask2")
builder.add_edge("ask2", END)
agent = builder.compile()
'''
DOUBLE_SOURCE = HEADER + '''
def ask(state):
    count("before-first")
    first = interrupt({"question": "First answer?"})
    count("between-interrupts")
    second = interrupt({"question": "Second answer?"})
    count("after-second")
    return {"total": 2, "steps": [first, second]}

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''
NESTED_SOURCE = SEQUENTIAL_SOURCE + '''
inner = agent
outer = StateGraph(State)
outer.add_node("nested", inner)
outer.add_edge(START, "nested")
outer.add_edge("nested", END)
agent = outer.compile()
'''
# Each non-resume request supplies S.INPUT again. The additive total routes the
# first run into simultaneous interrupts and the second into a new root task.
# No checkpoint/refusal file is edited by the test to simulate that transition.
FRESH_SOURCE = SEQUENTIAL_SOURCE + '''
# ask2 pauses inside a graph that a node invokes through a dict, which the SDK cannot discover as a
# subgraph: a runtime-created child beside the root ask1 pause, so the bridge refuses the pair.
hidden = StateGraph(State)
hidden.add_node("ask2", ask2)
hidden.add_edge(START, "ask2")
hidden.add_edge("ask2", END)
hidden_graphs = {"graph": hidden.compile()}

async def run_hidden(state):
    return await hidden_graphs["graph"].ainvoke(state)

def fresh(state):
    answer = interrupt({"question": "New checkpoint answer?"})
    count("fresh-after")
    return {"total": 1, "steps": [answer]}

outer = StateGraph(State)
outer.add_node("ask1", ask1)
outer.add_node("hidden", run_hidden)
outer.add_node("fresh", fresh)
outer.add_conditional_edges(START, lambda state: ["ask1", "hidden"] if state["total"] == 2 else "fresh")
outer.add_edge("ask1", END)
outer.add_edge("hidden", END)
outer.add_edge("fresh", END)
agent = outer.compile()
'''


def counts(root, names):
    return {name: len((root / name).read_text()) if (root / name).is_file() else 0
            for name in names}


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
        return saved.config["configurable"]["checkpoint_id"], saved.checkpoint["channel_values"]


async def native_double_oracle(database):
    """SDK-only oracle on its own saver, reopened for every Command(resume=).

    Counts are measured, not guesses about how often a suspended node restarts.
    This never imports the project graph, adapter, registry, or copy helper.
    """
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    from langgraph.types import Command, interrupt

    calls, rows = [], []
    for value in (S.INPUT, Command(resume=ANSWER_ONE), Command(resume=ANSWER_TWO)):
        async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
            builder = StateGraph(S.OracleState)

            def ask(state):
                calls.append("before-first")
                first = interrupt(PROMPT_ONE)
                calls.append("between-interrupts")
                second = interrupt(PROMPT_TWO)
                calls.append("after-second")
                return {"total": 2, "steps": [first, second]}

            builder.add_node("ask", ask)
            builder.add_edge(START, "ask")
            builder.add_edge("ask", END)
            output = await builder.compile(checkpointer=saver).ainvoke(
                value, {"configurable": {"thread_id": "native-double"}}, durability="sync")
            pending = output.get("__interrupt__", ())
            if pending:
                if len(pending) != 1:
                    raise RuntimeError("native_oracle_interrupt_shape")
                terminal = {"kind": "interrupt", "value": pending[0].value}
            else:
                terminal = {"kind": "final", "output": output}
            rows.append({"terminal": terminal,
                         "counts": {name: calls.count(name) for name in DOUBLE_COUNTS}})
    return rows


def cases():
    class SequentialInterrupts(S.Assertions):
        def stage(self, runtime, root, index):
            answers = (None, ANSWER_ONE, ANSWER_TWO)
            status, frames = S.request(runtime, "chosen", resume=answers[index])
            self.assertEqual(status, 200)
            expected = ({"kind": "interrupt", "value": PROMPT_ONE},
                        {"kind": "interrupt", "value": PROMPT_TWO},
                        {"kind": "final", "output": OUTPUT})[index]
            self.assertEqual(self.terminal(frames, expected["kind"]), expected)
            self.assertEqual(counts(root, SEQUENTIAL_COUNTS),
                             {"ask1-after": int(index >= 1), "ask2-after": int(index == 2)})
            self.assertEqual([frame["node"] for frame in frames if frame["kind"] == "update"],
                             ([], ["ask1"], ["ask2"])[index])
            _, saved = asyncio.run(checkpoint(root))
            self.assertEqual({key: saved[key] for key in OUTPUT},
                             {"total": 2 + index,
                              "steps": ["input", ANSWER_ONE, ANSWER_TWO][:index + 1]})

        def test_two_nodes_pause_resume_pause_resume_same_child(self):
            with S.project(SEQUENTIAL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for index in range(3):
                    self.stage(runtime, root, index)

        def test_two_nodes_with_child_restart_between_every_step(self):
            with S.project(SEQUENTIAL_SOURCE, GRAPHS) as root:
                pids = set()
                for index in range(3):
                    with S.child(root) as runtime:
                        self.assertNotIn(runtime.process.pid, pids)
                        pids.add(runtime.process.pid)
                        self.ready(runtime, ["chosen"])
                        self.stage(runtime, root, index)
                    self.assertIsNotNone(runtime.process.poll())

        def test_two_interrupts_in_one_node_match_native_reexecution_counts(self):
            with S.project(DOUBLE_SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_double_oracle(root / "native-double.sqlite3"))
                self.assertEqual([row["terminal"] for row in oracle], [
                    {"kind": "interrupt", "value": PROMPT_ONE},
                    {"kind": "interrupt", "value": PROMPT_TWO},
                    {"kind": "final", "output": OUTPUT},
                ])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    for answer, expected in zip((None, ANSWER_ONE, ANSWER_TWO), oracle, strict=True):
                        status, frames = S.request(runtime, "chosen", resume=answer)
                        self.assertEqual(status, 200)
                        terminal = expected["terminal"]
                        self.assertEqual(self.terminal(frames, terminal["kind"]), terminal)
                        self.assertEqual(counts(root, DOUBLE_COUNTS), expected["counts"])
                    _, saved = asyncio.run(checkpoint(root))
                    self.assertEqual({key: saved[key] for key in OUTPUT}, OUTPUT)

    class SequentialControls(S.Assertions):
        def error(self, runtime, code, resume=ANSWER_ONE):
            status, frames = S.request(runtime, "chosen", resume=resume)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "error")["code"], code)

        def test_nested_subgraph_sequential_interrupts_resume_across_restarts(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root:
                # The root's additive reducers merge the full completed child state.
                output = {"total": 6, "steps": ["input", "input", ANSWER_ONE, ANSWER_TWO]}
                expected = ({"kind": "interrupt", "value": PROMPT_ONE},
                            {"kind": "interrupt", "value": PROMPT_TWO},
                            {"kind": "final", "output": output})
                checkpoints = set()
                for index, answer in enumerate((None, ANSWER_ONE, ANSWER_TWO)):
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = S.request(runtime, "chosen", resume=answer)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames, expected[index]["kind"]), expected[index])
                        current, saved = asyncio.run(checkpoint(root))
                        checkpoints.add(current)
                        self.assertEqual(counts(root, SEQUENTIAL_COUNTS),
                                         {"ask1-after": int(index >= 1), "ask2-after": int(index == 2)})
                    self.assertIsNotNone(runtime.process.poll())
                self.assertEqual({key: saved[key] for key in output}, output)
                self.assertGreaterEqual(len(checkpoints), 2)

        def test_resume_without_pending_interrupt_is_unsupported(self):
            source = SEQUENTIAL_SOURCE.replace('interrupt({"question": "First answer?"})', repr(ANSWER_ONE))
            source = source.replace('interrupt({"question": "Second answer?"})', repr(ANSWER_TWO))
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.error(runtime, "unsupported_resume")  # Pristine thread.
                    status, frames = S.request(runtime, "chosen")
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                    completed, _ = asyncio.run(checkpoint(root))
                    self.error(runtime, "unsupported_resume")  # Completed thread.
                with S.child(root) as restarted:
                    self.error(restarted, "unsupported_resume")
                    self.assertEqual(asyncio.run(checkpoint(root))[0], completed)
                self.assertEqual(counts(root, SEQUENTIAL_COUNTS),
                                 {"ask1-after": 1, "ask2-after": 1})

        def fresh_checkpoint(self, root, runtime, pending):
            self.ready(runtime, ["chosen"])
            # FLIPPED (compose-3 slice 3): the runtime-child pause beside the root ask1 pause is proven and listed,
            # no longer refused; the fresh-input checks below still hold for the checkpoint it leaves.
            for resume in (None,):
                status, frames = S.request(runtime, "chosen", resume=resume)
                self.assertEqual(status, 200)
                self.assertEqual(len(self.terminal(frames, "interrupt")["value"]), 2)
            refused, _ = asyncio.run(checkpoint(root))
            status, frames = S.request(runtime, "chosen")  # New input, NOT resume.
            self.assertEqual(status, 200)
            expected = ({"kind": "interrupt", "value": FRESH_PROMPT} if pending else
                        {"kind": "final", "output": FRESH_OUTPUT})
            self.assertEqual(self.terminal(frames, expected["kind"]), expected)
            current, saved = asyncio.run(checkpoint(root))
            self.assertNotEqual(current, refused)
            self.assertEqual(saved["total"], 4 if pending else 5)
            return current

        def test_new_pending_checkpoint_is_not_mistaken_for_old_refusal(self):
            with S.project(FRESH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.fresh_checkpoint(root, runtime, pending=True)
                    self.assertEqual(counts(root, ("fresh-after",)), {"fresh-after": 0})
                with S.child(root) as restarted:
                    status, frames = S.request(restarted, "chosen", resume=FRESH_ANSWER)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": FRESH_OUTPUT})
                    self.error(restarted, "unsupported_resume")
                self.assertEqual(counts(root, (*SEQUENTIAL_COUNTS, "fresh-after")),
                                 {"ask1-after": 0, "ask2-after": 0, "fresh-after": 1})

        def test_new_completed_checkpoint_is_not_mistaken_for_old_refusal(self):
            source = FRESH_SOURCE.replace('interrupt({"question": "New checkpoint answer?"})', repr(FRESH_ANSWER))
            with S.project(source, GRAPHS) as root:
                with S.child(root) as runtime:
                    completed = self.fresh_checkpoint(root, runtime, pending=False)
                    self.error(runtime, "unsupported_resume")
                with S.child(root) as restarted:
                    self.error(restarted, "unsupported_resume")
                    self.assertEqual(asyncio.run(checkpoint(root))[0], completed)
                self.assertEqual(counts(root, (*SEQUENTIAL_COUNTS, "fresh-after")),
                                 {"ask1-after": 0, "ask2-after": 0, "fresh-after": 1})

    return SequentialInterrupts, SequentialControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    import hashlib
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_sequential_interrupt_selection", selection)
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
            with S.project() as root:
                native_rows = asyncio.run(native_double_oracle(root / "native-preflight.sqlite3"))
            if [row["terminal"] for row in native_rows] != [
                {"kind": "interrupt", "value": PROMPT_ONE},
                {"kind": "interrupt", "value": PROMPT_TWO},
                {"kind": "final", "output": OUTPUT},
            ]:
                raise RuntimeError("native_sequential_interrupts_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-sequential-interrupt-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_double_oracle": native_rows,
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
        print("SETUP_ERROR sequential_interrupt_fixture", flush=True)
        raise SystemExit(2)
