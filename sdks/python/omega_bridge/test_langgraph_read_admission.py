"""Cloud-only: a read-only thread state/history read never makes a run thread_busy.

A snapshot or history read of a thread holds the thread only against FORGET, COPY, seed and
checkpoint-writing operations; run admission ignores it, also with multitaskStrategy=enqueue. A read
is held in flight by an exclusive SQLite lock the test takes on the thread's own checkpoint database
(the child's read waits for it, at most its 5 second busy timeout); a run started meanwhile is admitted
(not answered 409 thread_busy) and finishes once the lock is released. Real child and SQLite; no
model or network. Not built TypeScript, Studio, or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
import _pg_reads as P

S = None
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]

def first(state):
    return {"total": 1, "steps": ["first"]}

def ask(state):
    answer = interrupt({"question": "Approve?"})
    return {"total": 10, "steps": [answer]}

def last(state):
    return {"total": 100, "steps": ["last"]}

builder = StateGraph(State)
builder.add_node("first", first)
builder.add_node("ask", ask)
builder.add_node("last", last)
builder.add_edge(START, "first")
builder.add_edge("first", "ask")
builder.add_edge("ask", "last")
builder.add_edge("last", END)
agent = builder.compile()
'''


def json_request(runtime, endpoint, body):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    headers = {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"}
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body, allow_nan=False).encode(), headers)
        response = connection.getresponse()
        payload = response.read(1048577)
        return response.status, json.loads(payload)
    finally:
        connection.close()


def history(runtime, thread="stable", **fields):
    return json_request(runtime, "threads/" + thread + "/history", {"entryId": "chosen", **fields})


def run(runtime, resume=None, configurable=None):
    body = {"runId": "shape-" + secrets.token_hex(12), "entryId": "chosen", "threadId": "stable",
            "input": S.INPUT, "previous": None, "history": [], "resume": resume, "traceparent": "",
            "contentLane": True}
    if configurable is not None:
        body["configurable"] = configurable
    return runtime.request("POST", "runs", body)


def hold_database(root):
    """An exclusive lock on the thread's checkpoint database, taken once the first run created it."""
    import sqlite3

    if P.is_pg():
        # Postgres mode: the same stall, an ACCESS EXCLUSIVE lock on the deployment's checkpoints table until closed.
        connection = P._raw_sync_conn(root / ".data")
        connection.execute("BEGIN")
        connection.execute("LOCK TABLE checkpoints IN ACCESS EXCLUSIVE MODE")
        return connection
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    lock = sqlite3.connect(str(database), timeout=1, isolation_level=None)
    lock.execute("PRAGMA locking_mode=EXCLUSIVE")
    lock.execute("BEGIN EXCLUSIVE")
    return lock


def cases():
    from concurrent.futures import ThreadPoolExecutor
    import time

    class Checks(S.Assertions):
        def paused(self, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = run(runtime)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Approve?"})

        def run_during_read(self, root, runtime, **fields):
            self.paused(runtime)
            lock = hold_database(root)
            try:
                with ThreadPoolExecutor(max_workers=2) as pool:
                    read = pool.submit(history, runtime, **fields)
                    time.sleep(1.0)  # the read is inside the bridge, waiting for the database
                    started = pool.submit(run, runtime, "yes")
                    time.sleep(1.0)
                    refused = started.done() and started.result()[0] == 409
                    lock.close()
                    status, frames = started.result(timeout=30)
                    read.result(timeout=30)
            finally:
                with contextlib.suppress(Exception):
                    lock.close()
            self.assertFalse(refused, "a run during a read was refused with thread_busy")
            self.assertEqual(status, 200)
            self.terminal(frames, "final")

    class ReadsNeverBlockRuns(Checks):
        def test_snapshot_read_does_not_make_a_run_thread_busy(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.run_during_read(root, runtime, snapshot=True, limit=10)

        def test_default_history_read_does_not_make_a_run_thread_busy(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.run_during_read(root, runtime, limit=10)

        def test_enqueue_run_during_a_read_is_admitted(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(runtime)
                lock = hold_database(root)
                try:
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        read = pool.submit(history, runtime, snapshot=True, limit=10)
                        time.sleep(1.0)
                        body = {"runId": "enq-" + secrets.token_hex(8), "entryId": "chosen", "threadId": "stable",
                                "input": S.INPUT, "previous": None, "history": [], "resume": "yes", "traceparent": "",
                                "contentLane": True, "multitaskStrategy": "enqueue"}
                        started = pool.submit(runtime.request, "POST", "runs", body)
                        time.sleep(1.0)
                        refused = started.done() and started.result()[0] == 409
                        lock.close()
                        started.result(timeout=30)
                        read.result(timeout=30)
                finally:
                    with contextlib.suppress(Exception):
                        lock.close()
                self.assertFalse(refused, "enqueue was refused with thread_busy during a read")

    class Controls(Checks):
        def test_forget_during_a_read_is_still_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(runtime)
                lock = hold_database(root)
                try:
                    with ThreadPoolExecutor(max_workers=2) as pool:
                        read = pool.submit(history, runtime, snapshot=True, limit=10)
                        time.sleep(1.0)
                        connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
                        connection.request("DELETE", "/omega-bridge/v1/threads/stable", json.dumps({"entryId": "chosen"}).encode(),
                                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
                        response = connection.getresponse()
                        status, body = response.status, json.loads(response.read())
                        connection.close()
                        lock.close()
                        read.result(timeout=30)
                finally:
                    with contextlib.suppress(Exception):
                        lock.close()
                self.assertEqual((status, body), (409, {"error": "thread_busy"}))

    return ReadsNeverBlockRuns, Controls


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
    spec = importlib.util.spec_from_file_location("_read_admission_selection", selection)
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
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-read-admission-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR read_admission_fixture", flush=True)
        raise SystemExit(2)
