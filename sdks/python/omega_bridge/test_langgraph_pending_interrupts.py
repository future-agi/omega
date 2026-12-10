"""Cloud-only pending-interrupts read tests; pinned real SDK and child, no model or network.

POST /omega-bridge/v1/pending-interrupts answers the interrupt ids pending at a thread's native HEAD
(root and subgraph tasks), sorted and deduped, ids only. A native oracle (get_state(subgraphs=True))
runs the same graph in-process. Run as a script with the bindings used by test_langgraph_selection.py.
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
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
ROOT_SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    answer: str

def ask(state):
    return {"answer": interrupt({"question": "Go?"})}

builder = StateGraph(State)
builder.add_node("ask", ask)
builder.add_edge(START, "ask")
builder.add_edge("ask", END)
agent = builder.compile()
'''
# Two declared subgraphs that each interrupt, running in parallel under one parent.
PARALLEL_SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    answer: str

def make(name):
    def ask(state):
        return {"answer": interrupt({"who": name})}
    child = StateGraph(State)
    child.add_node("ask", ask)
    child.add_edge(START, "ask")
    child.add_edge("ask", END)
    return child.compile()

class Parent(TypedDict):
    answer: str

parent = StateGraph(Parent)
parent.add_node("left", make("left"))
parent.add_node("right", make("right"))
parent.add_edge(START, "left")
parent.add_edge(START, "right")
parent.add_edge("left", END)
parent.add_edge("right", END)
builder = parent
agent = parent.compile()
'''
# Two root nodes that interrupt in parallel (no subgraph): a resume_map may answer just one of them.
SIBLINGS_SOURCE = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

def make(name):
    def ask(state):
        return {"steps": [interrupt({"branch": name})]}
    return ask

builder = StateGraph(State)
builder.add_node("left", make("left"))
builder.add_node("right", make("right"))
builder.add_edge(START, "left")
builder.add_edge(START, "right")
builder.add_edge("left", END)
builder.add_edge("right", END)
agent = builder.compile()
'''
# Same siblings, but a node that finishes with no output (completion is a no-channel write only).
SILENT_SOURCE = SIBLINGS_SOURCE.replace('return {"steps": [interrupt({"branch": name})]}',
                                        'interrupt({"branch": name})\n        return {}')
# Compile-time breakpoint: checkpointReplay is not advertised, the HEAD read still is.
BREAKPOINT_SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    n: int

def step(state):
    return {"n": state["n"] + 1}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile(interrupt_before=["step"])
'''


def body(**extra):
    return {"runId": "pending-run", "entryId": "chosen", "threadId": "stable",
            "input": {"answer": "", "n": 0}, "previous": None, "history": [], "resume": None,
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


def _opened(root):
    """Saver factory over the bridge child's checkpoints: the one SQLite file, or the deployment's Postgres schema."""
    if P.is_pg():
        parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
        return lambda: P.saver(Path(root).joinpath(".data", *parts, "checkpoints.sqlite3"))
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    databases = sorted(Path(root).rglob("checkpoints.sqlite3"))
    assert len(databases) == 1, databases
    return lambda: AsyncSqliteSaver.from_conn_string(str(databases[0]))


def native_ids(source, root, thread="stable"):
    """The native oracle: interrupt ids at the HEAD from get_state(subgraphs=True) (tasks[].interrupts[].id and nested
    tasks[].state), read from the very SQLite checkpoints the bridge child wrote. Ids derive from checkpoint ids, so a
    separate in-process run could never match them."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    opened = _opened(root)
    namespace = {}
    exec(source, namespace)

    def collect(snapshot, found):
        for task in snapshot.tasks:
            found.update(i.id for i in task.interrupts)
            if task.state is not None and not isinstance(task.state, dict):
                collect(task.state, found)

    async def go():
        async with opened() as saver:
            graph = namespace["agent"].copy(update={"checkpointer": saver})
            found = set()
            collect(await graph.aget_state({"configurable": {"thread_id": thread}}, subgraphs=True), found)
            return sorted(found)
    return asyncio.run(go())


def native_ids_by_task(source, root, thread="stable"):
    """{task name: interrupt id} at the HEAD, from the same native get_state(subgraphs=True) read."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    opened = _opened(root)
    namespace = {}
    exec(compile(source, "<graph>", "exec", dont_inherit=True), namespace)

    async def go():
        async with opened() as saver:
            graph = namespace["agent"].copy(update={"checkpointer": saver})
            snapshot = await graph.aget_state({"configurable": {"thread_id": thread}}, subgraphs=True)
            return {task.name: task.interrupts[0].id for task in snapshot.tasks if task.interrupts}
    return asyncio.run(go())


def native_resume(source, root, answers, thread="stable"):
    """Answer only some interrupts with the native SDK (Command(resume={id: value})) against the bridge's checkpoints."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.types import Command
    opened = _opened(root)
    namespace = {}
    exec(compile(source, "<graph>", "exec", dont_inherit=True), namespace)

    async def go():
        async with opened() as saver:
            graph = namespace["agent"].copy(update={"checkpointer": saver})
            await graph.ainvoke(Command(resume=answers), {"configurable": {"thread_id": thread}})
    asyncio.run(go())


def cases():
    class PendingInterrupts(S.Assertions):
        def turn(self, runtime, **extra):
            status, frames = runtime.request("POST", "runs", body(**extra))
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return self.terminal(frames, frames[-1]["kind"])

        def pending(self, runtime, thread="stable", entry="chosen"):
            status, raw = raw_request(runtime, "pending-interrupts", {"entryId": entry, "thread_id": thread})
            return status, json.loads(raw)

        def test_root_interrupt_ids_equal_native(self):
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.turn(runtime)["kind"], "interrupt")
                expected = native_ids(ROOT_SOURCE, root)
                self.assertEqual(len(expected), 1)
                status, reply = self.pending(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(set(reply), {"checkpoint_id", "interrupts"})
                self.assertIsInstance(reply["checkpoint_id"], str)
                self.assertEqual(reply["interrupts"], [{"id": value} for value in expected])

        def test_parallel_subgraph_interrupt_ids_equal_native(self):
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime)
                expected = native_ids(PARALLEL_SOURCE, root)
                self.assertEqual(len(expected), 2)
                status, reply = self.pending(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(reply["interrupts"], [{"id": value} for value in expected])
                self.assertEqual([row["id"] for row in reply["interrupts"]], sorted(set(row["id"] for row in reply["interrupts"])))

        def test_no_interrupts_after_resume(self):
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime)
                self.assertEqual(self.turn(runtime, resume="go")["kind"], "final")
                self.assertEqual(native_ids(ROOT_SOURCE, root), [])
                status, reply = self.pending(runtime)
                self.assertEqual(status, 200)
                self.assertIsInstance(reply["checkpoint_id"], str)
                self.assertEqual(reply["interrupts"], [])

        def test_partial_resume_lists_only_the_remaining_root_interrupt(self):
            self.partial_root(SIBLINGS_SOURCE)

        def test_partial_resume_of_a_no_output_sibling_lists_only_the_remaining_interrupt(self):
            self.partial_root(SILENT_SOURCE)

        def partial_root(self, source):
            with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime)
                ids = native_ids_by_task(source, root)
                self.assertEqual(set(ids), {"left", "right"})
                status, reply = self.pending(runtime)
                self.assertEqual([row["id"] for row in reply["interrupts"]], sorted(ids.values()))
                resume = {"__omega_command__": {"resume_map": {ids["left"]: "left-answer"}}}
                terminal = self.turn(runtime, resume=resume)
                self.assertEqual(terminal, {"kind": "interrupt", "value": {"branch": "right"}})
                # The answered left id keeps its old interrupt write but is no longer pending.
                status, reply = self.pending(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(reply["interrupts"], [{"id": ids["right"]}])

        def test_partial_resume_lists_only_the_remaining_declared_subgraph_interrupt(self):
            # The bridge refuses to resume parallel declared-subgraph pauses, so answer one natively on the same checkpoints.
            with S.project(PARALLEL_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime)
                ids = native_ids_by_task(PARALLEL_SOURCE, root)
                self.assertEqual(set(ids), {"left", "right"})
                native_resume(PARALLEL_SOURCE, root, {ids["left"]: "left-answer"})
                self.assertEqual(native_ids(PARALLEL_SOURCE, root), [ids["right"]])
                status, reply = self.pending(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(reply["interrupts"], [{"id": ids["right"]}])

        def test_thread_without_state_answers_null_and_empty(self):
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.pending(runtime, thread="never-run"), (200, {"checkpoint_id": None, "interrupts": []}))

        def test_breakpoint_entry_still_answers_and_describes_capability(self):
            with S.project(BREAKPOINT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                self.turn(runtime)
                status, reply = self.pending(runtime)
                self.assertEqual(status, 200)
                self.assertEqual(reply["interrupts"], [])
                self.assertIsInstance(reply["checkpoint_id"], str)
                # Replay on breakpoint graphs is native now (bridge-time-travel-interrupts-subgraphs); the pending-interrupts
                # capability is described either way.
                self.assertEqual(described.get("checkpointReplay"), "idle-root-sdk-v1")
                self.assertEqual(described.get("pendingInterrupts"), "head-v1")

        def test_capability_is_described_for_a_replay_capable_entry(self):
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                entry = self.ready(runtime, ["chosen"])[0]
                self.assertEqual(entry.get("pendingInterrupts"), "head-v1")
                self.assertEqual(entry.get("checkpointReplay"), "idle-root-sdk-v1")

        def test_unknown_entry_is_404_and_bad_bodies_are_400(self):
            with S.project(ROOT_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(self.pending(runtime, entry="missing")[0], 404)
                for payload in ({}, {"entryId": "chosen"}, {"thread_id": "t"}, {"entryId": "chosen", "thread_id": 1},
                                {"entryId": "chosen", "thread_id": ""}, {"entryId": "chosen", "thread_id": "t", "extra": 1},
                                {"entryId": 1, "thread_id": "t"}):
                    self.assertEqual(raw_request(runtime, "pending-interrupts", payload)[0], 400, payload)

    return (PendingInterrupts,)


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
    spec = importlib.util.spec_from_file_location("_pending_selection", selection)
    S = importlib.util.module_from_spec(spec)
    P.bind(S)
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
    record = {"schema": "langgraph-pending-interrupts-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR pending_interrupts_fixture", flush=True)
        raise SystemExit(2)
