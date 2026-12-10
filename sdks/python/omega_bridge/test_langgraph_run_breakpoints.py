"""Per-run LangGraph breakpoints (interrupt_before / interrupt_after per run); real pinned SDK/SQLite/child.

The graph compiles WITHOUT static breakpoints; each run request may name nodes (or "*") to pause before or
after, for that run only. No model or external network is used; HTTP is the existing loopback child fixture.
This is not Studio activation, built TypeScript, Docker, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
NODES = ("first", "second", "last")
OUTPUT = {"total": 5, "steps": ["input", *NODES]}
SOURCE = '''from typing import Annotated, TypedDict
from pathlib import Path
import operator
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(name):
    def execute(state):
        with Path(__file__).with_name(name + "-count").open("a") as counter:
            counter.write("x")
        return {"total": 1, "steps": [name]}
    return execute

builder = StateGraph(State)
for name in ("first", "second", "last"):
    builder.add_node(name, step(name))
builder.add_edge(START, "first")
builder.add_edge("first", "second")
builder.add_edge("second", "last")
builder.add_edge("last", END)
agent = builder.compile()
'''


def counts(root):
    return {name: len((root / (name + "-count")).read_text())
            if (root / (name + "-count")).is_file() else 0 for name in NODES}


def request(runtime, thread="stable", resume=None, **breakpoints):
    return runtime.request("POST", "runs", {
        "runId": "run-breakpoints-" + secrets.token_hex(12), "entryId": "chosen",
        "threadId": thread, "input": S.INPUT, "previous": None, "history": [],
        "resume": resume, "traceparent": "", "contentLane": True, **breakpoints,
    })


def cases():
    class RunBreakpoints(S.Assertions):
        def paused(self, runtime, root, terminal, expected_counts, **breakpoints):
            status, frames = request(runtime, **breakpoints)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt"), {"kind": "interrupt", "value": terminal})
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            self.assertEqual(counts(root), expected_counts)

        def resumed(self, runtime, root):
            status, frames = request(runtime, resume=True)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames)["output"], OUTPUT)
            self.assertEqual(counts(root), dict.fromkeys(NODES, 1))

        def test_interrupt_before_pauses_before_the_node_and_resume_completes(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.paused(runtime, root, {"breakpoint": "before", "node": "second"},
                            {"first": 1, "second": 0, "last": 0}, interruptBefore=["second"])
                self.resumed(runtime, root)

        def test_interrupt_after_pauses_after_the_node_and_resume_completes(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.paused(runtime, root, {"breakpoint": "after", "node": "first"},
                            {"first": 1, "second": 0, "last": 0}, interruptAfter=["first"])
                self.resumed(runtime, root)

        def test_star_pauses_before_the_first_node(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.paused(runtime, root, {"breakpoint": "before", "node": "first"},
                            dict.fromkeys(NODES, 0), interruptBefore="*")
                self.resumed(runtime, root)

        def test_resume_survives_a_child_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.paused(runtime, root, {"breakpoint": "before", "node": "last"},
                                {"first": 1, "second": 1, "last": 0}, interruptBefore=["last"])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.resumed(runtime, root)

        def test_breakpoints_are_per_run_not_sticky(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.paused(runtime, root, {"breakpoint": "before", "node": "second"},
                            {"first": 1, "second": 0, "last": 0}, interruptBefore=["second"])
                self.resumed(runtime, root)
                status, frames = request(runtime, thread="other")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], OUTPUT)
                self.assertEqual(counts(root), dict.fromkeys(NODES, 2))

        def test_star_at_parallel_nodes_pauses_once_and_resumes_both(self):
            parallel = SOURCE.replace('builder.add_edge("first", "second")', 'builder.add_edge(START, "second")').replace(
                'builder.add_edge("second", "last")', 'builder.add_edge(["first", "second"], "last")')
            with S.project(parallel, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.paused(runtime, root, {"breakpoint": "before", "node": "first"},
                            dict.fromkeys(NODES, 0), interruptBefore="*")
                status, frames = request(runtime, resume=True)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["total"], 5)
                self.assertEqual(counts(root), dict.fromkeys(NODES, 1))

        def test_unknown_node_is_refused_before_execution(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for breakpoints in ({"interruptBefore": ["missing"]}, {"interruptAfter": ["first", "__start__"]},
                                    {"interruptBefore": ["__end__"]}):
                    status, frames = request(runtime, **breakpoints)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames, "error")["code"], "invalid_breakpoint")
                self.assertEqual(counts(root), dict.fromkeys(NODES, 0))
                status, frames = request(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], OUTPUT)

        def test_malformed_or_threadless_breakpoints_are_refused_by_admission(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for breakpoints in ({"interruptBefore": "first"}, {"interruptBefore": []}, {"interruptAfter": [1]},
                                    {"interruptBefore": ["first", "first"]}, {"interruptAfter": None}):
                    status, _ = request(runtime, **breakpoints)
                    self.assertEqual(status, 400, breakpoints)
                status, _ = request(runtime, thread=None, interruptBefore=["first"])
                self.assertEqual(status, 400)
                self.assertEqual(counts(root), dict.fromkeys(NODES, 0))

    return (RunBreakpoints,)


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
    spec = importlib.util.spec_from_file_location("_run_breakpoint_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = () if args.suite == "controls" else cases()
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
    record = {"schema": "langgraph-run-breakpoint-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR run_breakpoint_fixture", flush=True)
        raise SystemExit(2)
