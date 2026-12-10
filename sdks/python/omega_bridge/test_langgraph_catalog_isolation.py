"""Cloud-only catalog alias isolation through the installed Python child.

Run as a script with the same bindings as test_langgraph_selection.py. Real
LangGraph/SQLite, model-free nodes and loopback HTTP only. No cases run on import.
RED tests are authored before the entry-scoped forget/admission fixes.
"""
from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import quote

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"left": "./selected.py:agent", "right": "./selected.py:agent"}
HELD_SOURCE = '''from typing import Annotated, TypedDict
import asyncio
import operator
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]
    label: str
    hold: bool

async def step(state):
    label = state["label"]
    with Path(label + "-started").open("a") as started:
        started.write("x")
    try:
        if state["hold"]:
            for _ in range(1500):
                if Path(label + "-release").exists():
                    break
                await asyncio.sleep(0.01)
            else:
                raise RuntimeError("node barrier timed out")
        return {"total": 1, "steps": [label]}
    finally:
        Path(label + "-closed").touch()

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''


def request(runtime, entry, label, *, strategy=None, hold=False):
    body = {"runId": label, "entryId": entry, "threadId": "stable",
            "input": {"total": 0, "steps": [], "label": label, "hold": hold},
            "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": True}
    if strategy is not None:
        body["multitaskStrategy"] = strategy
    return runtime.request("POST", "runs", body)


def cases():
    class Helpers(S.Assertions):
        def wait(self, condition, timeout=5):
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline and not condition():
                time.sleep(0.01)
            self.assertTrue(condition(), "deterministic_barrier_not_reached")

        def marker(self, root, label, count=1):
            marker = root / (label + "-started")
            self.wait(lambda: marker.is_file() and marker.read_text() == "x" * count)

        def result(self, future, kind="final"):
            self.wait(future.done, timeout=10)
            status, frames = future.result()
            self.assertEqual(status, 200)
            return self.terminal(frames, kind)

        def json_request(self, runtime, method, endpoint, body):
            # The pinned RuntimeChild treats every successful POST as SSE;
            # history/copy return JSON, as in test_thread_copy_transport.request.
            connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
            try:
                connection.request(method, "/omega-bridge/v1/" + endpoint,
                                   json.dumps(body, allow_nan=False).encode(),
                                   {"Authorization": "Bearer " + runtime.token,
                                    "Content-Type": "application/json"})
                response = connection.getresponse()
                payload = response.read(1048577)
                self.assertLessEqual(len(payload), 1048576)
                return response.status, json.loads(payload)
            finally:
                connection.close()

        def history(self, runtime, entry):
            status, body = self.json_request(runtime, "POST", "threads/stable/history",
                                             {"entryId": entry, "limit": 100})
            detail = f"history entry={entry!r}: status={status}, body={body!r}"
            self.assertEqual(status, 200, detail)
            self.assertEqual((body["entryId"], body["threadId"]), (entry, "stable"), detail)
            return body["checkpoints"]

        @contextlib.contextmanager
        def running(self):
            with S.project(HELD_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                with ThreadPoolExecutor(max_workers=3) as pool:
                    first = pool.submit(request, runtime, "left", "first", hold=True)
                    try:
                        self.marker(root, "first")
                        yield root, runtime, pool, first
                    finally:
                        for label in ("first", "second"):
                            (root / (label + "-release")).touch()

        def concurrent_aliases(self, strategy=None):
            with self.running() as (root, runtime, pool, first):
                second = pool.submit(request, runtime, "right", "second", strategy=strategy, hold=True)
                self.marker(root, "second")
                self.assertFalse(first.done())
                self.assertFalse(second.done())
                self.assertFalse((root / "first-closed").exists())
                for label in ("first", "second"):
                    (root / (label + "-release")).touch()
                for label, future in (("first", first), ("second", second)):
                    output = self.result(future)["output"]
                    self.assertEqual(output["total"], 1)
                    self.assertEqual(output["steps"], [label])

    class CatalogIsolationRegressions(Helpers):
        def test_forget_one_alias_preserves_other_native_history_and_restart_resume(self):
            with S.project(S.GRAPH_SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["left", "right"])
                    for entry in ("left", "right"):
                        self.turn(runtime, entry, {"total": 3, "steps": ["input", "selected"]})
                    self.turn(runtime, "right", {"total": 6, "steps": ["input", "selected"] * 2})
                    before = self.history(runtime, "right")
                    self.assertTrue(before)
                    self.assertEqual(runtime.request("DELETE", "threads/stable", {"entryId": "left"}),
                                     (200, {"status": "forgotten"}))
                    self.assertEqual(self.history(runtime, "left"), [])
                    self.assertEqual(self.history(runtime, "right"), before)
                    previous = runtime.process
                self.assertIsNotNone(previous.poll())
                with S.child(root) as restarted:
                    self.assertIsNot(restarted.process, previous)
                    self.ready(restarted, ["left", "right"])
                    self.assertEqual(self.history(restarted, "right"), before)
                    self.turn(restarted, "right", {"total": 9, "steps": ["input", "selected"] * 3})
                    self.turn(restarted, "left", {"total": 3, "steps": ["input", "selected"]})

        def test_invalid_entry_scoped_forget_does_not_touch_native_history(self):
            with S.project(S.GRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                self.turn(runtime, "right", {"total": 3, "steps": ["input", "selected"]})
                before = self.history(runtime, "right")
                self.assertTrue(before)
                for body in ({"unknown": True}, {"entryId": "missing"}, {"entryId": None},
                             {"entryId": "left", "extra": True}, ["left"]):
                    status, _ = runtime.request("DELETE", "threads/stable", body)
                    self.assertEqual(status, 400)
                    self.assertEqual(self.history(runtime, "right"), before)

        def test_chunked_entry_scoped_forget_is_refused_without_deleting_any_alias(self):
            with S.project(S.GRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                for entry in ("left", "right"):
                    self.turn(runtime, entry, {"total": 3, "steps": ["input", "selected"]})
                before = {entry: self.history(runtime, entry) for entry in ("left", "right")}
                for checkpoints in before.values():
                    self.assertTrue(checkpoints)
                selector = json.dumps({"entryId": "left"}).encode()
                for extra in ({}, {"Content-Length": "0"}):
                    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
                    try:
                        connection.request("DELETE", "/omega-bridge/v1/threads/stable", [selector],
                                           {"Authorization": "Bearer " + runtime.token,
                                            "Content-Type": "application/json",
                                            "Transfer-Encoding": "chunked", **extra}, encode_chunked=True)
                        response = connection.getresponse()
                        self.assertEqual((response.status, json.loads(response.read(1048577))),
                                         (400, {"error": "invalid_forget_request"}))
                    finally:
                        connection.close()
                    for entry in ("left", "right"):
                        self.assertEqual(self.history(runtime, entry), before[entry])

        def test_forget_accepts_newline_thread_id_that_run_admission_accepts(self):
            thread = "line\nbreak"
            with S.project(S.GRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                expected = {"total": 3, "steps": ["input", "selected"]}
                for entry in ("left", "right"):
                    self.turn(runtime, entry, expected, thread=thread)
                left = runtime.data.joinpath(*S.REGISTRY.state_parts({"entryId": "left", "threadId": thread}))
                right = runtime.data.joinpath(*S.REGISTRY.state_parts({"entryId": "right", "threadId": thread}))
                self.assertTrue(left.is_dir() and right.is_dir())
                self.assertEqual(runtime.request("DELETE", "threads/" + quote(thread, safe=""), {"entryId": "left"}),
                                 (200, {"status": "forgotten"}))
                self.assertFalse(left.exists())
                self.assertTrue(right.is_dir())
                self.turn(runtime, "left", expected, thread=thread)
                self.turn(runtime, "right", {"total": 6, "steps": ["input", "selected"] * 2}, thread=thread)

        def test_same_session_alias_runs_are_not_rejected(self):
            self.concurrent_aliases()

        def test_interrupt_strategy_does_not_cancel_other_alias(self):
            self.concurrent_aliases("interrupt")

        def test_enqueue_strategy_does_not_queue_behind_other_alias(self):
            self.concurrent_aliases("enqueue")

        def test_rollback_strategy_does_not_cancel_or_refuse_other_alias(self):
            self.concurrent_aliases("rollback")

        def test_active_alias_does_not_block_other_alias_history_copy_or_replay(self):
            with self.running() as (root, runtime, _, first):
                status, frames = request(runtime, "right", "second")
                self.assertEqual(status, 200)
                self.terminal(frames)
                history = self.history(runtime, "right")
                self.assertTrue(history)
                self.assertEqual(self.json_request(runtime, "POST", "threads/stable/copy", {
                    "entryId": "right", "targetThreadId": "copied",
                }), (200, {"status": "copied", "threadId": "copied"}))
                status, frames = runtime.request("POST", "threads/stable/replay", {
                    "entryId": "right", "runId": "replay-right", "checkpointId": history[0]["checkpoint_id"],
                    "traceparent": "", "contentLane": True,
                })
                self.assertEqual(status, 200)
                self.terminal(frames)
                # Forget is also entry-scoped while another alias owns this session.
                self.assertEqual(runtime.request("DELETE", "threads/stable", {"entryId": "right"}),
                                 (200, {"status": "forgotten"}))
                self.assertFalse(first.done())
                self.assertFalse((root / "first-closed").exists())
                (root / "first-release").touch()
                self.assertEqual(self.result(first)["output"]["steps"], ["first"])

        def test_replay_reservation_does_not_block_other_alias_run(self):
            with S.project(HELD_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["left", "right"])
                with ThreadPoolExecutor(max_workers=2) as pool:
                    original = pool.submit(request, runtime, "right", "second", hold=True)
                    try:
                        self.marker(root, "second")
                        self.assertEqual(runtime.request("POST", "runs/second/cancel", {}),
                                         (202, {"status": "requested"}))
                        self.result(original, "cancelled")
                        pending = next(checkpoint for checkpoint in self.history(runtime, "right")
                                       if checkpoint["next"] == ["step"])
                        replay = pool.submit(runtime.request, "POST", "threads/stable/replay", {
                            "entryId": "right", "runId": "replay-right",
                            "checkpointId": pending["checkpoint_id"], "traceparent": "", "contentLane": True,
                        })
                        self.marker(root, "second", count=2)
                        status, frames = request(runtime, "left", "first")
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames)["output"]["steps"], ["first"])
                        self.assertFalse(replay.done())
                        (root / "second-release").touch()
                        self.assertEqual(self.result(replay)["output"]["steps"], ["second"])
                    finally:
                        (root / "second-release").touch()

    class CatalogIsolationControls(Helpers):
        def test_same_entry_same_session_still_rejects_busy_run(self):
            with self.running() as (root, runtime, _, first):
                self.assertEqual(request(runtime, "left", "second"), (409, {"error": "thread_busy"}))
                self.assertFalse(first.done())
                self.assertFalse((root / "second-started").exists())
                self.assertEqual(runtime.request("DELETE", "threads/stable", {"entryId": "left"}),
                                 (409, {"error": "thread_busy"}))
                self.assertEqual(runtime.request("POST", "threads/stable/history", {"entryId": "left", "limit": 1}),
                                 (409, {"error": "thread_busy"}))
                self.assertEqual(self.json_request(runtime, "POST", "threads/stable/copy", {
                    "entryId": "left", "targetThreadId": "copied",
                }), (409, {"error": "thread_busy"}))
                (root / "first-release").touch()
                self.assertEqual(self.result(first)["output"]["steps"], ["first"])

        def test_same_entry_interrupt_still_cancels_predecessor(self):
            with self.running() as (_, runtime, pool, first):
                second = pool.submit(request, runtime, "left", "second", strategy="interrupt")
                self.assertEqual(self.result(first, "cancelled"), {"kind": "cancelled"})
                self.assertEqual(self.result(second)["output"]["steps"], ["second"])

        def test_legacy_bodyless_forget_still_resets_single_entry(self):
            with S.project(S.GRAPH_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                expected = {"total": 3, "steps": ["input", "selected"]}
                self.turn(runtime, "chosen", expected)
                self.assertEqual(runtime.request("DELETE", "threads/stable"), (200, {"status": "forgotten"}))
                self.turn(runtime, "chosen", expected)

    return CatalogIsolationRegressions, CatalogIsolationControls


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
    spec = importlib.util.spec_from_file_location("_catalog_isolation_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            S.HARNESS.TERMINALS.add("cancelled")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-catalog-isolation-tests/1", "cases": result.rows,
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
        code = main()
    except Exception:
        print("SETUP_ERROR catalog_isolation_fixture", flush=True)
        code = 2
    raise SystemExit(code)
