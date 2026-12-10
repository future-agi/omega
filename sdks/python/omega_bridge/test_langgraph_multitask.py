"""Cloud-only double-texting: pinned real LangGraph, SQLite and Python child.

No model or external network; loopback HTTP is the existing child transport.
Run as a script with the same bindings as test_langgraph_sequential_interrupts.py.
RED and controls are separate, exact-name suites; no skips count as evidence.
"""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import _pg_reads as P
import time

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import Annotated, TypedDict
import asyncio
import operator
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]
    label: str
    hold: bool
    cleanup: bool

async def barrier(path):
    for _ in range(1500):
        if path.exists():
            return
        await asyncio.sleep(0.01)
    raise RuntimeError("node barrier timed out")

def prepare(state):
    with Path(state["label"] + "-prepared").open("a") as counter:
        counter.write("x")
    return {"total": 1, "steps": ["prepared-" + state["label"]]}

async def finish(state):
    label = state["label"]
    Path(label + "-started").touch()
    try:
        if state["hold"]:
            await barrier(Path(label + "-release"))
        return {"total": 1, "steps": ["finished-" + label]}
    finally:
        Path(label + "-cleanup").touch()
        if state["cleanup"]:
            await barrier(Path(label + "-release-cleanup"))
        Path(label + "-closed").touch()

builder = StateGraph(State)
builder.add_node("prepare", prepare)
builder.add_node("finish", finish)
builder.add_edge(START, "prepare")
builder.add_edge("prepare", "finish")
builder.add_edge("finish", END)
agent = builder.compile()
'''


def request(runtime, label, *, thread="stable", strategy=None, hold=False, cleanup=False):
    body = {"runId": label, "entryId": "chosen", "threadId": thread,
            "input": {"total": 0, "steps": [], "label": label, "hold": hold, "cleanup": cleanup},
            "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": True}
    if strategy is not None:
        body["multitaskStrategy"] = strategy
    return runtime.request("POST", "runs", body)


async def checkpoint(root, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    if not P.is_pg() and not database.is_file():
        raise AssertionError("checkpoint_missing")
    opened = P.saver(database) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(database))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": thread}})
        if saved is None:
            raise AssertionError("checkpoint_missing")
        return saved.config["configurable"]["checkpoint_id"], saved.checkpoint["channel_values"]


def cases():
    class Helpers(S.Assertions):
        def wait(self, condition, timeout=5):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and not condition():
                time.sleep(0.01)
            self.assertTrue(condition(), "deterministic_barrier_not_reached")

        def marker(self, root, name):
            self.wait(lambda: (root / name).exists())

        def result(self, future, kind="final"):
            self.wait(future.done, timeout=10)
            status, frames = future.result()
            self.assertEqual(status, 200)
            return self.terminal(frames, kind)

        @contextlib.contextmanager
        def running(self, *, cleanup=False, thread="stable"):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                with ThreadPoolExecutor(max_workers=3) as pool:
                    first = pool.submit(request, runtime, "first", thread=thread, hold=True, cleanup=cleanup)
                    try:
                        self.marker(root, "first-started")
                        yield root, runtime, pool, first
                    finally:
                        for label in ("first", "second", "third"):
                            (root / (label + "-release")).touch()
                            (root / (label + "-release-cleanup")).touch()

        def rejected(self, strategy=None):
            with self.running() as (root, runtime, _, first):
                before = asyncio.run(checkpoint(root))
                status, body = request(runtime, "second", strategy=strategy)
                self.assertEqual((status, body), (409, {"error": "thread_busy"}))
                self.assertFalse(first.done())
                self.assertFalse((root / "first-cleanup").exists())
                self.assertFalse((root / "second-prepared").exists())
                self.assertEqual(asyncio.run(checkpoint(root)), before)
                (root / "first-release").touch()
                output = self.result(first)["output"]
                self.assertEqual(output["steps"], ["prepared-first", "finished-first"])
                self.assertEqual(output["total"], 2)

    class MultitaskRegressions(Helpers):
        def test_busy_thread_defaults_to_reject_without_affecting_first(self):
            self.rejected()

        def test_busy_thread_explicit_reject_without_affecting_first(self):
            self.rejected("reject")

        def test_interrupt_waits_for_cleanup_then_preserves_completed_checkpoint_nodes(self):
            with self.running(cleanup=True) as (root, runtime, pool, first):
                before_id, saved = asyncio.run(checkpoint(root))
                self.assertEqual(saved["steps"], ["prepared-first"])
                second = pool.submit(request, runtime, "second", strategy="interrupt")
                self.marker(root, "first-cleanup")
                self.assertFalse(second.done())
                self.assertFalse((root / "second-prepared").exists())
                # The successor reservation fences both ordinary admission and forget.
                self.assertEqual(request(runtime, "third"), (409, {"error": "thread_busy"}))
                self.assertEqual(runtime.request("DELETE", "threads/stable"), (409, {"error": "thread_busy"}))
                (root / "first-release-cleanup").touch()
                self.assertEqual(self.result(first, "cancelled"), {"kind": "cancelled"})
                output = self.result(second)["output"]
                self.assertEqual(output["steps"], ["prepared-first", "prepared-second", "finished-second"])
                self.assertEqual(output["total"], 3)
                self.assertTrue((root / "first-closed").exists())
                self.assertEqual((root / "first-prepared").read_text(), "x")
                after_id, saved = asyncio.run(checkpoint(root))
                self.assertNotEqual(after_id, before_id)
                self.assertEqual(saved["steps"], output["steps"])

        def test_unknown_strategy_is_rejected_before_execution(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for strategy in ("invalid", {}, False):
                    status, _ = request(runtime, "second", strategy=strategy)
                    self.assertEqual(status, 400)
                self.assertFalse((root / "second-prepared").exists())

    class MultitaskControls(Helpers):
        def concurrent(self, first_thread, second_thread):
            with self.running(thread=first_thread) as (root, runtime, pool, first):
                second = pool.submit(request, runtime, "second", thread=second_thread, hold=True)
                self.marker(root, "second-started")
                self.assertFalse(first.done())
                self.assertFalse(second.done())
                for label in ("first", "second"):
                    (root / (label + "-release")).touch()
                for label, future in (("first", first), ("second", second)):
                    self.assertEqual(self.result(future)["output"]["steps"],
                                     ["prepared-" + label, "finished-" + label])

        def test_different_threads_run_concurrently(self):
            self.concurrent("stable", "other")

        def test_unthreaded_runs_do_not_share_a_busy_thread(self):
            self.concurrent(None, None)

        def test_interrupt_on_idle_thread_is_an_ordinary_run(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = request(runtime, "second", strategy="interrupt")
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["steps"],
                                 ["prepared-second", "finished-second"])

        def test_cancel_keeps_checkpoint_resumable_after_child_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime, ThreadPoolExecutor(max_workers=1) as pool:
                    self.ready(runtime, ["chosen"])
                    first = pool.submit(request, runtime, "first", hold=True)
                    try:
                        self.marker(root, "first-started")
                        checkpoint_id, before = asyncio.run(checkpoint(root))
                        self.assertEqual(before["steps"], ["prepared-first"])
                        self.assertEqual(runtime.request("POST", "runs/first/cancel", {}),
                                         (202, {"status": "requested"}))
                        self.assertEqual(self.result(first, "cancelled"), {"kind": "cancelled"})
                        self.assertEqual(asyncio.run(checkpoint(root)), (checkpoint_id, before))
                    finally:
                        (root / "first-release").touch()
                    self.assertEqual((root / "first-prepared").read_text(), "x")
                self.assertIsNotNone(runtime.process.poll())
                with S.child(root) as restarted:
                    status, frames = restarted.request("POST", "threads/stable/replay", {
                        "entryId": "chosen", "runId": "resume-cancelled", "checkpointId": checkpoint_id,
                        "traceparent": "", "contentLane": True,
                    })
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"]["steps"],
                                     ["prepared-first", "finished-first"])
                self.assertEqual((root / "first-prepared").read_text(), "x")

    return MultitaskRegressions, MultitaskControls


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
    spec = importlib.util.spec_from_file_location("_multitask_selection", selection)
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
            # Extend only the old fixture's SSE reader vocabulary, never runtime behavior.
            S.HARNESS.TERMINALS.add("cancelled")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-multitask-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; real SDK; no model, external network, Studio or deployment claim",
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
        print("SETUP_ERROR multitask_fixture", flush=True)
        raise SystemExit(2)
