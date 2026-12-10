"""Cloud-only per-run recursionLimit tests; pinned real SDK and child, no model or network.

BridgeRunRequest.recursionLimit becomes RunnableConfig["recursion_limit"] on start,
resume and replay; exceeding it fails the run naming GraphRecursionError, as native
LangGraph does. Omission keeps LangGraph's own default. A native oracle runs the same
graph in-process. Run as a script with the bindings used by test_langgraph_selection.py.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
LOOP_SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

LOOPS = {loops}

class State(TypedDict):
    n: int

def step(state):
    return {{"n": state["n"] + 1}}

def again(state):
    return "step" if state["n"] < LOOPS else END

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_conditional_edges("step", again, ["step", END])
agent = builder.compile()
'''
ASK_SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

LOOPS = 10

class State(TypedDict):
    n: int
    answer: str

def ask(state):
    return {"answer": interrupt({"question": "Go?"})}

def step(state):
    return {"n": state["n"] + 1}

def again(state):
    return "step" if state["n"] < LOOPS else END

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_node("step", step)
builder.add_edge(START, "ask")
builder.add_edge("ask", "step")
builder.add_conditional_edges("step", again, ["step", END])
agent = builder.compile()
'''
SMALL = LOOP_SOURCE.format(loops=10)
MEDIUM = LOOP_SOURCE.format(loops=30)


def body(**extra):
    return {"runId": "recursion-run-" + secrets.token_hex(6), "entryId": "chosen", "threadId": "stable",
            "input": {"n": 0}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True, **extra}


def raw_request(runtime, endpoint, payload):
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(payload).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, response.read(1048577)
    finally:
        connection.close()


def native_completes(source, limit=None, resume=None):
    """The native LangGraph oracle: does this graph finish under the limit?"""
    from langgraph.checkpoint.memory import InMemorySaver
    from langgraph.errors import GraphRecursionError
    from langgraph.types import Command
    namespace = {}
    exec(source, namespace)
    graph = namespace["builder"].compile(checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "oracle"}, **({} if limit is None else {"recursion_limit": limit})}

    async def go():
        if resume is not None:
            await graph.ainvoke({"n": 0}, {"configurable": {"thread_id": "oracle"}})
            return await graph.ainvoke(Command(resume=resume), config)
        return await graph.ainvoke({"n": 0}, config)
    try:
        asyncio.run(go())
        return True
    except GraphRecursionError:
        return False


def cases():
    class RecursionLimit(S.Assertions):
        def run_limit(self, runtime, **extra):
            status, frames = runtime.request("POST", "runs", body(**extra))
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return self.terminal(frames, frames[-1]["kind"])

        def assert_recursion_error(self, terminal):
            self.assertEqual(terminal["kind"], "error")
            self.assertIn("GraphRecursionError", terminal["message"])
            self.assertEqual(terminal.get("code"), "recursion_limit")

        def test_limit_below_loop_count_fails_with_graph_recursion_error(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assert_recursion_error(self.run_limit(runtime, recursionLimit=3))

        def test_higher_limit_completes(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.run_limit(runtime, recursionLimit=50), {"kind": "final", "output": {"n": 10}})

        def test_boundary_matches_native_oracle(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for limit in (1, 5, 10, 11, 12, 13, 25):
                    expected = native_completes(SMALL, limit)
                    terminal = self.run_limit(runtime, recursionLimit=limit)
                    self.assertEqual(terminal["kind"], "final" if expected else "error", limit)

        def test_default_stays_langgraph_default(self):
            # The pinned SDK's default (DEFAULT_RECURSION_LIMIT, 10007) is far above 30 loops: omission must not add a cap.
            from langgraph._internal._config import DEFAULT_RECURSION_LIMIT
            self.assertGreater(DEFAULT_RECURSION_LIMIT, 100)
            self.assertTrue(native_completes(MEDIUM))
            with S.project(MEDIUM, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.run_limit(runtime), {"kind": "final", "output": {"n": 30}})
                self.assert_recursion_error(self.run_limit(runtime, recursionLimit=25))

        def test_limit_is_per_run(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assert_recursion_error(self.run_limit(runtime, recursionLimit=3))
                self.assertEqual(self.run_limit(runtime)["kind"], "final")

        def test_resume_honours_limit(self):
            self.assertTrue(native_completes(ASK_SOURCE, 50, resume="go"))
            self.assertFalse(native_completes(ASK_SOURCE, 5, resume="go"))
            for limit, kind in ((5, "error"), (50, "final")):
                with S.project(ASK_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.run_limit(runtime, recursionLimit=50)["kind"], "interrupt")
                    terminal = self.run_limit(runtime, recursionLimit=limit, resume="go", input={"n": 0})
                    self.assertEqual(terminal["kind"], kind)
                    if kind == "error":
                        self.assert_recursion_error(terminal)

        def history_checkpoint(self, runtime):
            status, raw = raw_request(runtime, "threads/stable/history", {"entryId": "chosen", "limit": 50})
            self.assertEqual(status, 200)
            rows = [row for row in json.loads(raw)["checkpoints"] if row["next"] == ["step"] and row["values"] == {"n": 0}]
            self.assertTrue(rows)
            return rows[0]["checkpoint_id"]

        def replay(self, runtime, checkpoint_id, **extra):
            payload = {"entryId": "chosen", "runId": "recursion-replay", "checkpointId": checkpoint_id,
                       "traceparent": "", "contentLane": True, **extra}
            status, frames = runtime.request("POST", "threads/stable/replay", payload)
            return status, frames

        def test_replay_honours_limit(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.run_limit(runtime, recursionLimit=50)["kind"], "final")
                checkpoint_id = self.history_checkpoint(runtime)
                status, frames = self.replay(runtime, checkpoint_id, recursionLimit=3)
                self.assertEqual(status, 200)
                self.assert_recursion_error(self.terminal(frames, "error"))
                status, frames = self.replay(runtime, checkpoint_id, recursionLimit=50)
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"], {"n": 10})

        def test_invalid_values_are_refused_with_400_for_run_and_replay(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for value in (0, -1, 1.5, "5", True, False, None, [], {}, 2 ** 40, float("nan")):
                    status, _ = raw_request(runtime, "runs", body(recursionLimit=value))
                    self.assertEqual(status, 400, value)
                    status, _ = raw_request(runtime, "threads/stable/replay", {
                        "entryId": "chosen", "runId": "invalid", "checkpointId": "foreign",
                        "traceparent": "", "contentLane": True, "recursionLimit": value})
                    self.assertEqual(status, 400, value)
                self.assertFalse((root / ".data/adapters").exists())

        def test_omitted_limit_preserves_exact_sse_bytes(self):
            with S.project(SMALL, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, first = raw_request(runtime, "runs", body())
                status2, second = raw_request(runtime, "runs", body(runId="recursion-run-2"))
                self.assertEqual((status, status2), (200, 200))
                self.assertEqual(first, second)
                self.assertTrue(first.endswith(b'event: final\ndata: {"output": {"n": 10}}\n\n'))

    return (RecursionLimit,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all",), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_recursion_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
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
    record = {"schema": "langgraph-recursion-limit-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no model, external network or deployment claim",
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
        print("SETUP_ERROR recursion_limit_fixture", flush=True)
        raise SystemExit(2)
