"""Marked LangGraph pause frames (omega-bridge/1 `pauseMarker`): real pinned SDK, SQLite and child.

A run or replay request with `"pauseMarker": true` asks the adapter to name the shape of its interrupt frame:
`"pause": "interrupt"` (one pending native interrupt) or `"interrupts"` (several) with `value` ALWAYS a list of
`{"id", "value"}` entries, or `"pause": "breakpoint"` with `value` `{"breakpoint", "node"}`. The marker comes
from what the adapter observed, never from the interrupt value's shape, so a single interrupt whose own value
looks like a multi-interrupt list or a breakpoint is still one interrupt, and the one interrupt left pending after
a partial answer keeps its id. Requests without the flag keep today's unmarked frame exactly (controls).
No model or external network; loopback HTTP uses the existing child harness. No Studio/deployment claim.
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
import secrets
import sys

import _pg_reads as PG

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
ANSWERS = {"left": "left-answer", "right": "right-answer"}
LIST_VALUE = [{"id": "first", "value": {"question": "A?"}}, {"id": "second", "value": {"question": "B?"}}]
BREAKPOINT_VALUE = {"breakpoint": "before", "node": "finish"}
HEADER = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def ask(branch):
    def node(state):
        answer = interrupt({"branch": branch})
        return {"total": 1, "steps": [answer]}
    return node

builder = StateGraph(State)
'''
PARALLEL_SOURCE = HEADER + '''
builder.add_node("left", ask("left"))
builder.add_node("right", ask("right"))
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
SINGLE_VALUE_SOURCE = HEADER + '''
VALUE = __VALUE__

def single(state):
    answer = interrupt(VALUE)
    return {"total": 1, "steps": [answer]}

builder.add_node("single", single)
builder.add_edge(START, "single")
builder.add_edge("single", END)
agent = builder.compile()
'''
STATIC_SOURCE = HEADER + '''
def step(name):
    def node(state):
        return {"total": 1, "steps": [name]}
    return node

builder.add_node("start", step("start"))
builder.add_node("finish", step("finish"))
builder.add_edge(START, "start")
builder.add_edge("start", "finish")
builder.add_edge("finish", END)
agent = builder.compile(__BREAKPOINTS__)
'''
REPLAY_SOURCE = HEADER + '''
def enabled():
    return Path(__file__).with_name("enable-pause").exists()

def before(state):
    return {"total": 1, "steps": ["before"]}

def gate(state):
    answer = interrupt({"question": "Replay approval?"}) if enabled() else "seed"
    return {"total": 1, "steps": [answer]}

builder.add_node("before", before)
builder.add_node("gate", gate)
builder.add_edge(START, "before")
builder.add_edge("before", "gate")
builder.add_edge("gate", END)
agent = builder.compile()
'''


def single_source(value):
    return SINGLE_VALUE_SOURCE.replace("__VALUE__", repr(value))


def static_source(breakpoints=""):
    return STATIC_SOURCE.replace("__BREAKPOINTS__", breakpoints)


def envelope(values):
    return {"__omega_command__": {"resume_map": values}}


def request(runtime, resume=None, **fields):
    return runtime.request("POST", "runs", {
        "runId": "pause-marker-" + secrets.token_hex(12), "entryId": "chosen",
        "threadId": "stable", "input": S.INPUT, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True, **fields,
    })


def replay(runtime, checkpoint, **fields):
    return runtime.request("POST", "threads/stable/replay", {
        "entryId": "chosen", "runId": "pause-marker-replay", "checkpointId": checkpoint,
        "traceparent": "", "contentLane": True, **fields,
    })


def database(root):
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    return root.joinpath(".data", *parts, "checkpoints.sqlite3")


def opened(root):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    return PG.saver(database(root)) if PG.is_pg() else AsyncSqliteSaver.from_conn_string(str(database(root)))


async def native_ids(root):
    """Pending interrupt ids straight from the adapter's SQLite pending writes (not adapter logic)."""
    async with opened(root) as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": "stable"}})
        if saved is None:
            raise AssertionError("adapter_checkpoint_missing")
        return [pause.id for _, channel, pauses in saved.pending_writes if channel == "__interrupt__"
                for pause in pauses]


async def checkpoint_before(root, node):
    """The adapter's persisted root checkpoint whose next node is `node` (independent SDK history read)."""
    graph = importlib.import_module("selected").agent
    async with opened(root) as saver:
        live = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        history = live.aget_state_history({"configurable": {"thread_id": "stable"}})
        try:
            rows = [row.config["configurable"]["checkpoint_id"] async for row in history if row.next == (node,)]
        finally:
            await history.aclose()
    if len(rows) != 1:
        raise AssertionError("adapter_replay_checkpoint_missing")
    return rows[0]


def cases():
    class Helpers(S.Assertions):
        def turn(self, runtime, resume=None, kind="interrupt", **fields):
            status, frames = request(runtime, resume, **fields)
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return self.terminal(frames, kind)

        def marked_single(self, terminal, value, root):
            # One pending interrupt: marked single, its id from the SDK, its value byte-for-byte.
            self.assertEqual(set(terminal), {"kind", "pause", "value"})
            self.assertEqual(terminal["pause"], "interrupt")
            self.assertIsInstance(terminal["value"], list)
            self.assertEqual(len(terminal["value"]), 1)
            entry = terminal["value"][0]
            self.assertEqual(set(entry), {"id", "value"})
            self.assertEqual(json.dumps(entry["value"]), json.dumps(value))
            self.assertEqual([entry["id"]], asyncio.run(native_ids(root)))
            return entry["id"]

    class PauseMarker(Helpers):
        def test_parallel_interrupts_marked_and_remaining_one_keeps_its_id(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime, pauseMarker=True)
                self.assertEqual(set(terminal), {"kind", "pause", "value"})
                self.assertEqual(terminal["pause"], "interrupts")
                ids = {item["value"]["branch"]: item["id"] for item in terminal["value"]}
                self.assertEqual(set(ids), set(ANSWERS))
                self.assertEqual(sorted(ids.values()), sorted(asyncio.run(native_ids(root))))
                remaining = self.turn(runtime, envelope({ids["left"]: ANSWERS["left"]}), pauseMarker=True)
                # RED on base: the remaining interrupt was a bare value with no id.
                self.assertEqual(remaining, {"kind": "interrupt", "pause": "interrupt",
                                             "value": [{"id": ids["right"], "value": {"branch": "right"}}]})
                final = self.turn(runtime, envelope({ids["right"]: ANSWERS["right"]}), "final", pauseMarker=True)
                self.assertEqual(final["output"], {"total": 4, "steps": ["input", *ANSWERS.values()]})

        def test_single_interrupt_whose_value_is_an_id_value_list_is_marked_single(self):
            with S.project(single_source(LIST_VALUE), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.marked_single(self.turn(runtime, pauseMarker=True), LIST_VALUE, root)
                final = self.turn(runtime, "answered", "final", pauseMarker=True)
                self.assertEqual(final["output"], {"total": 3, "steps": ["input", "answered"]})

        def test_single_interrupt_whose_value_is_breakpoint_shaped_is_marked_single(self):
            with S.project(single_source(BREAKPOINT_VALUE), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.marked_single(self.turn(runtime, pauseMarker=True), BREAKPOINT_VALUE, root)
                final = self.turn(runtime, "answered", "final", pauseMarker=True)
                self.assertEqual(final["output"], {"total": 3, "steps": ["input", "answered"]})

        def test_only_ever_single_interrupt_resumes_with_a_resume_map_of_its_id(self):
            # Studio keys a marked single interrupt that carries an id by that id and answers it with a resume map
            # naming only it, also when the run only ever had that one interrupt.
            value = {"question": "Only?"}
            with S.project(single_source(value), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                pending = self.marked_single(self.turn(runtime, pauseMarker=True), value, root)
                final = self.turn(runtime, envelope({pending: "mapped"}), "final", pauseMarker=True)
                self.assertEqual(final["output"], {"total": 3, "steps": ["input", "mapped"]})

        def test_lone_remaining_interrupt_resumes_with_a_resume_map_of_its_id(self):
            # After a partial answer of two, a resume map naming only the one still pending finishes the run.
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                ids = {item["value"]["branch"]: item["id"] for item in self.turn(runtime, pauseMarker=True)["value"]}
                remaining = self.turn(runtime, envelope({ids["right"]: ANSWERS["right"]}), pauseMarker=True)
                self.assertEqual(remaining["pause"], "interrupt")
                self.assertEqual([entry["id"] for entry in remaining["value"]], [ids["left"]])
                final = self.turn(runtime, envelope({ids["left"]: ANSWERS["left"]}), "final", pauseMarker=True)
                self.assertEqual(sorted(final["output"]["steps"]), sorted(["input", *ANSWERS.values()]))
                self.assertEqual(final["output"]["total"], 4)

        def test_static_breakpoint_frame_is_marked_breakpoint_and_continues(self):
            with S.project(static_source('interrupt_before=["finish"]'), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime, pauseMarker=True),
                                 {"kind": "interrupt", "pause": "breakpoint", "value": BREAKPOINT_VALUE,
                                  "ns": [], "nodes": ["finish"]})
                final = self.turn(runtime, True, "final", pauseMarker=True)
                self.assertEqual(final["output"], {"total": 4, "steps": ["input", "start", "finish"]})

        def test_per_run_breakpoint_frame_is_marked_breakpoint_and_continues(self):
            with S.project(static_source(), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime, pauseMarker=True, interruptAfter=["start"]),
                                 {"kind": "interrupt", "pause": "breakpoint",
                                  "value": {"breakpoint": "after", "node": "start"},
                                  "ns": [], "nodes": ["start"]})
                final = self.turn(runtime, True, "final", pauseMarker=True, interruptAfter=["start"])
                self.assertEqual(final["output"], {"total": 4, "steps": ["input", "start", "finish"]})

        def test_replayed_interrupt_is_marked_single_with_its_id(self):
            with S.project(REPLAY_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, kind="final")
                checkpoint = asyncio.run(checkpoint_before(root, "gate"))
                (root / "enable-pause").touch()
                status, frames = replay(runtime, checkpoint, pauseMarker=True)
                self.assertEqual(status, 200)
                self.marked_single(self.terminal(frames, "interrupt"), {"question": "Replay approval?"}, root)

        def test_describe_lists_the_pause_marker_capability(self):
            # Studio sends pauseMarker only to an entry that describes it (an older bootstrap refuses the replay key).
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, description = runtime.get("describe")
                self.assertEqual(status, 200)
                self.assertEqual([entry.get("pauseMarker") for entry in description["entries"]], ["marked-pause-v1"])

        def test_validate_frame_refuses_a_frame_that_does_not_match_its_marker(self):
            for frame in ({"pause": "interrupted", "value": [{"id": "a", "value": 1}]},
                          {"pause": None, "value": 1},
                          {"pause": "interrupt", "value": {"id": "a", "value": 1}},
                          {"pause": "interrupt", "value": []},
                          {"pause": "interrupt", "value": [{"id": "a", "value": 1}, {"id": "b", "value": 2}]},
                          {"pause": "interrupt", "value": [{"id": "", "value": 1}]},
                          {"pause": "interrupt", "value": [{"id": "a", "value": 1, "extra": True}]},
                          {"pause": "interrupts", "value": [{"id": "a", "value": 1}]},
                          {"pause": "interrupts", "value": [{"id": "a", "value": 1}, {"id": "a", "value": 2}]},
                          {"pause": "breakpoint", "value": {"breakpoint": "during", "node": "x"}},
                          {"pause": "breakpoint", "value": {"breakpoint": "before", "node": ""}},
                          {"pause": "breakpoint", "value": [{"id": "a", "value": 1}]}):
                with self.assertRaises(ValueError, msg=json.dumps(frame)):
                    S.REGISTRY.validate_frame({"kind": "interrupt", **frame})

        def test_pause_marker_other_than_true_is_refused(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value in (False, "true", 1, None):
                    status, _ = request(runtime, pauseMarker=value)
                    self.assertEqual(status, 400)
                    status, _ = replay(runtime, "any-checkpoint", pauseMarker=value)
                    self.assertEqual(status, 400)

    class PauseMarkerControls(Helpers):
        def test_unmarked_requests_keep_todays_frames(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                terminal = self.turn(runtime)
                self.assertEqual(set(terminal), {"kind", "value"})
                ids = {item["value"]["branch"]: item["id"] for item in terminal["value"]}
                self.assertEqual(self.turn(runtime, envelope({ids["left"]: ANSWERS["left"]})),
                                 {"kind": "interrupt", "value": {"branch": "right"}})
            with S.project(single_source(LIST_VALUE), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime), {"kind": "interrupt", "value": LIST_VALUE})
            with S.project(static_source('interrupt_before=["finish"]'), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime), {"kind": "interrupt", "value": BREAKPOINT_VALUE})

        def test_final_frames_carry_no_marker(self):
            with S.project(static_source(), GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime, kind="final", pauseMarker=True),
                                 {"kind": "final", "output": {"total": 4, "steps": ["input", "start", "finish"]}})

    return PauseMarker, PauseMarkerControls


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
    spec = importlib.util.spec_from_file_location("_pause_marker_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    PG.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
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
    record = {"schema": "langgraph-pause-marker-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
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
        print("SETUP_ERROR pause_marker_fixture", flush=True)
        raise SystemExit(2)
