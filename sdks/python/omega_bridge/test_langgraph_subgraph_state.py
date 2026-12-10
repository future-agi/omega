"""Past subgraph state for Python LangGraph bridge entries, against a native oracle.

The bridge answers the read-only route threads/<id>/subgraphs with the declared child states of one ROOT
checkpoint. The oracle is the SDK's own get_state(config, subgraphs=True).tasks[].state, read from the same
SQLite file by an independently executed copy of the graph source. Real SQLite and the existing loopback
child; no model/external network.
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
import types
from urllib.parse import quote

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
HEAD = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list, operator.add]
    note: str

def sa(state):
    return {"steps": ["sa"]}

def sb(state):
    answer = interrupt({"question": "Inner?"})
    return {"steps": ["sb:" + str(answer)]}

def last(state):
    return {"steps": ["last"]}

def before(state):
    return {"steps": ["before"]}

inner = StateGraph(State)
inner.add_node("sa", sa)
inner.add_node("sb", sb)
inner.add_edge(START, "sa")
inner.add_edge("sa", "sb")
inner.add_edge("sb", END)
'''
SUBGRAPH_SOURCE = HEAD + '''
outer = StateGraph(State)
outer.add_node("before", before)
outer.add_node("sub", inner.compile())
outer.add_node("last", last)
outer.add_edge(START, "before")
outer.add_edge("before", "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
NESTED_SOURCE = HEAD + '''
middle = StateGraph(State)
middle.add_node("mid", inner.compile())
middle.add_edge(START, "mid")
middle.add_edge("mid", END)
outer = StateGraph(State)
outer.add_node("sub", middle.compile())
outer.add_node("last", last)
outer.add_edge(START, "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
READ_VALUE_SOURCE = NESTED_SOURCE + '''
from pathlib import Path

original_get_state = type(agent).aget_state
read_case = Path(__file__).with_name("nested-read-case")

async def get_state_with_grandchild_field(self, config, **options):
    snapshot = await original_get_state(self, config, **options)
    if (not read_case.is_file() or not options.get("subgraphs")
            or config["configurable"].get("checkpoint_ns")):
        return snapshot
    sub, = snapshot.tasks
    mid, = sub.state.tasks
    inner = mid.state
    task, = inner.tasks
    case = read_case.read_text()
    if case == "interrupt":
        pause, = inner.interrupts
        inner = inner._replace(interrupts=(type(pause)(value=object(), id=pause.id),))
    else:
        result = object() if case == "result" else {"nested": [1, True, None]}
        inner = inner._replace(tasks=(task._replace(result=result),))
    return snapshot._replace(tasks=(sub._replace(state=sub.state._replace(tasks=(mid._replace(state=inner),))),))

type(agent).aget_state = get_state_with_grandchild_field
'''
RUNTIME_SOURCE = HEAD + '''
async def hidden(state):
    return await inner.compile().ainvoke(state)

outer = StateGraph(State)
outer.add_node("sub", hidden)
outer.add_node("last", last)
outer.add_edge(START, "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
BEFORE_SOURCE = HEAD + '''
outer = StateGraph(State)
outer.add_node("before", before)
outer.add_node("sub", inner.compile(interrupt_before=["sb"]))
outer.add_node("last", last)
outer.add_edge(START, "before")
outer.add_edge("before", "sub")
outer.add_edge("sub", "last")
outer.add_edge("last", END)
agent = outer.compile()
'''
INPUT = {"total": 2, "steps": ["input"]}


def run(runtime, thread="stable"):
    body = {"runId": "state-" + secrets.token_hex(12), "entryId": "chosen", "threadId": thread,
            "input": INPUT, "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": True}
    return runtime.request("POST", "runs", body)


def post(runtime, route, body, thread="stable"):
    # RuntimeChild.request treats every successful POST as SSE; these routes answer bounded JSON.
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=15)
    try:
        connection.request("POST", "/omega-bridge/v1/threads/" + quote(thread, safe="") + "/" + route,
                           json.dumps(body).encode(), {"Authorization": "Bearer " + runtime.token,
                                                       "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def subgraphs(runtime, checkpoint_id, depth=4, thread="stable"):
    return post(runtime, "subgraphs", {"entryId": "chosen", "checkpointId": checkpoint_id, "depth": depth}, thread)


def root_checkpoints(runtime, thread="stable"):
    status, body = post(runtime, "history", {"entryId": "chosen", "limit": 100}, thread)
    assert status == 200, status
    return body["checkpoints"]


def database(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread}), "checkpoints.sqlite3")


def interrupts(items):
    return [{"value": item.value, "id": item.id} for item in items]


def task_checkpoint(state):
    if not hasattr(state, "config"):
        return None
    configurable = state.config.get("configurable", {})
    return {"thread_id": configurable.get("thread_id"), "checkpoint_ns": configurable.get("checkpoint_ns", ""),
            "checkpoint_id": configurable.get("checkpoint_id"), "checkpoint_map": configurable.get("checkpoint_map")}


def shape(snapshot, depth):
    """The native snapshot nesting in the wire shape (a task whose state is not a StateSnapshot is not declared)."""
    from omega_bridge.metadata_policy import allowed_metadata

    found = []
    for task in snapshot.tasks:
        nested = task.state
        if nested is None or not hasattr(nested, "tasks"):
            continue
        config = nested.config["configurable"]
        found.append({
            "node": task.name, "namespace": config["checkpoint_ns"], "checkpoint_id": config["checkpoint_id"],
            "parent_checkpoint_id": None if nested.parent_config is None else nested.parent_config["configurable"]["checkpoint_id"],
            "next": list(nested.next), "values": nested.values,
            "tasks": [{"id": item.id, "name": item.name, "path": list(item.path), "error": None if item.error is None else str(item.error),
                       "interrupts": interrupts(item.interrupts), "checkpoint": task_checkpoint(item.state), "state": None, "result": item.result}
                      for item in nested.tasks],
            "interrupts": interrupts(nested.interrupts), "metadata": allowed_metadata(nested.metadata), "created_at": nested.created_at,
            "subgraphs": shape(nested, depth - 1) if depth > 1 else [],
            "cut": depth <= 1 and any(item.state is not None and hasattr(item.state, "tasks") for item in nested.tasks)})
    return found


async def native(db, source, checkpoint_id, depth, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    agent = holder.__dict__["agent"]
    opened = P.saver(db) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(db))
    async with opened as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state({"configurable": {
            "thread_id": thread, "checkpoint_ns": "", "checkpoint_id": checkpoint_id}}, subgraphs=True)
        return json.loads(json.dumps(shape(snapshot, depth), allow_nan=False, default=str))


async def raw_child_metadata(db, source, checkpoint_id, thread="stable"):
    """The native child snapshot's unfiltered metadata keys: what the allow-list has to cut."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    holder = types.ModuleType("oracle_" + secrets.token_hex(4))
    sys.modules[holder.__name__] = holder
    exec(compile(source, "<oracle>", "exec"), holder.__dict__)
    agent = holder.__dict__["agent"]
    opened = P.saver(db) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(db))
    async with opened as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        snapshot = await graph.aget_state({"configurable": {
            "thread_id": thread, "checkpoint_ns": "", "checkpoint_id": checkpoint_id}}, subgraphs=True)
        return [sorted(task.state.metadata) for task in snapshot.tasks if hasattr(task.state, "tasks")]


async def row_count(db):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    opened = P.saver(db) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(db))
    async with opened as saver:
        return len([row async for row in saver.alist({"configurable": {"thread_id": "stable"}})])


def cases():
    class SubgraphState(S.Assertions):
        def seed(self, runtime, expect="interrupt"):
            self.ready(runtime, ["chosen"])
            status, frames = run(runtime)
            self.assertEqual(self.terminal(frames, expect)["value"], {"question": "Inner?"})

        def test_every_root_checkpoint_matches_native_get_state_subgraphs(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                history = root_checkpoints(runtime)
                self.assertGreaterEqual(len(history), 3)
                seen_child = False
                for row in history:
                    status, body = subgraphs(runtime, row["checkpoint_id"])
                    self.assertEqual(status, 200, "subgraph_state_refused")
                    expected = asyncio.run(native(database(root), SUBGRAPH_SOURCE, row["checkpoint_id"], 4))
                    self.assertEqual(body, {"entryId": "chosen", "threadId": "stable",
                                            "checkpointId": row["checkpoint_id"], "subgraphs": expected})
                    seen_child = seen_child or any(item["node"] == "sub" and item["next"] == ["sb"] for item in body["subgraphs"])
                self.assertTrue(seen_child, "no pending subgraph state was reported at any checkpoint")

        def test_nested_declared_subgraphs_nest_to_depth_and_cut_below_it(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                head = root_checkpoints(runtime)[0]["checkpoint_id"]
                for depth in (1, 2, 4):
                    status, body = subgraphs(runtime, head, depth)
                    self.assertEqual(status, 200)
                    expected = asyncio.run(native(database(root), NESTED_SOURCE, head, depth))
                    self.assertEqual(body["subgraphs"], expected)
                status, shallow = subgraphs(runtime, head, 1)
                self.assertEqual(status, 200)
                self.assertTrue(shallow["subgraphs"][0]["cut"])
                self.assertEqual(shallow["subgraphs"][0]["subgraphs"], [])
                status, deep = subgraphs(runtime, head, 2)
                self.assertEqual(status, 200)
                self.assertEqual(deep["subgraphs"][0]["subgraphs"][0]["node"], "mid")

        def test_child_tasks_interrupts_and_metadata_match_native_for_interrupt_and_interrupt_before(self):
            for source, expect in ((SUBGRAPH_SOURCE, "interrupt"), (BEFORE_SOURCE, "interrupt_before")):
                with S.project(source, GRAPHS) as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = run(runtime)
                    self.assertEqual(status, 200)
                    head = root_checkpoints(runtime)[0]["checkpoint_id"]
                    status, body = subgraphs(runtime, head)
                    self.assertEqual(status, 200)
                    expected = asyncio.run(native(database(root), source, head, 4))
                    self.assertEqual(body["subgraphs"], expected, expect)
                    child = body["subgraphs"][0]
                    self.assertEqual(child["next"], ["sb"], expect)
                    self.assertEqual([task["name"] for task in child["tasks"]], ["sb"], expect)
                    if source is SUBGRAPH_SOURCE:
                        self.assertEqual([item["value"] for item in child["tasks"][0]["interrupts"]], [{"question": "Inner?"}])
                        self.assertEqual([item["value"] for item in child["interrupts"]], [{"question": "Inner?"}])
                    else:
                        self.assertEqual(child["tasks"][0]["interrupts"], [])

        def test_nested_child_carries_tasks_at_every_level(self):
            with S.project(NESTED_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                head = root_checkpoints(runtime)[0]["checkpoint_id"]
                status, body = subgraphs(runtime, head, 4)
                self.assertEqual(status, 200)
                expected = asyncio.run(native(database(root), NESTED_SOURCE, head, 4))
                self.assertEqual(body["subgraphs"], expected)
                middle = body["subgraphs"][0]
                self.assertEqual([task["name"] for task in middle["tasks"]], ["mid"])
                inner = middle["subgraphs"][0]
                self.assertEqual([task["name"] for task in inner["tasks"]], ["sb"])
                self.assertEqual([item["value"] for item in inner["tasks"][0]["interrupts"]], [{"question": "Inner?"}])

        def test_C157_nested_read_refuses_non_json_interrupt_or_task_result(self):
            with S.project(READ_VALUE_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                head = root_checkpoints(runtime)[0]["checkpoint_id"]
                mode = root / "nested-read-case"
                for case in ("json", "interrupt", "result"):
                    with self.subTest(grandchild_field=case):
                        mode.write_text(case, encoding="utf-8")
                        shallow_status, shallow = subgraphs(runtime, head, depth=1)
                        self.assertEqual(shallow_status, 200)
                        self.assertTrue(shallow["subgraphs"][0]["cut"])
                        status, body = subgraphs(runtime, head, depth=2)
                        if case == "json":
                            self.assertEqual(status, 200)
                            inner = body["subgraphs"][0]["subgraphs"][0]
                            self.assertEqual(inner["tasks"][0]["result"], {"nested": [1, True, None]})
                            self.assertEqual([item["value"] for item in inner["interrupts"]], [{"question": "Inner?"}])
                        else:
                            self.assertEqual((status, body), (500, {"error": "subgraph_state_failed"}))

        def test_child_metadata_keeps_only_the_allow_list_like_the_root(self):
            from omega_bridge.metadata_policy import ALLOWED_METADATA_KEYS

            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                head = root_checkpoints(runtime)[0]["checkpoint_id"]
                status, body = subgraphs(runtime, head)
                self.assertEqual(status, 200)
                raw = asyncio.run(raw_child_metadata(database(root), SUBGRAPH_SOURCE, head))
                self.assertTrue(any(set(keys) - set(ALLOWED_METADATA_KEYS) for keys in raw), "the native child metadata has keys beyond the allow-list")
                for child in body["subgraphs"]:
                    self.assertIn("metadata", child)
                    self.assertLessEqual(set(child["metadata"]), set(ALLOWED_METADATA_KEYS))

        def test_route_is_read_only(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                before = asyncio.run(row_count(database(root)))
                for row in root_checkpoints(runtime):
                    self.assertEqual(subgraphs(runtime, row["checkpoint_id"])[0], 200)
                self.assertEqual(asyncio.run(row_count(database(root))), before)

        def test_runtime_created_child_is_not_reported(self):
            with S.project(RUNTIME_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                for row in root_checkpoints(runtime):
                    status, body = subgraphs(runtime, row["checkpoint_id"])
                    self.assertEqual(status, 200)
                    self.assertEqual(body["subgraphs"], [])

        def test_refusals(self):
            with S.project(SUBGRAPH_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                head = root_checkpoints(runtime)[0]["checkpoint_id"]
                valid = {"entryId": "chosen", "checkpointId": head, "depth": 2}
                for body in [{**valid, "depth": value} for value in (0, 9, True, "2", None)] + [
                        {**valid, "checkpointId": value} for value in ("", "  ", 3, None, "x\n")] + [
                        {**valid, "entryId": "other"}, {**valid, "dataDir": "/tmp"}, {"entryId": "chosen", "depth": 2}]:
                    self.assertEqual(post(runtime, "subgraphs", body), (400, {"error": "subgraph_state_invalid_request"}), body)
                self.assertEqual(subgraphs(runtime, "no-such-checkpoint"), (500, {"error": "subgraph_state_failed"}))
                self.assertEqual(subgraphs(runtime, head, thread="never-run"), (500, {"error": "subgraph_state_failed"}))
                self.assertEqual(subgraphs(runtime, head)[0], 200)

    return (SubgraphState,)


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
    spec = importlib.util.spec_from_file_location("_subgraph_state_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    selected = [(cls, name) for cls in cases() for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-subgraph-state-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__),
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
        print("SETUP_ERROR subgraph_state_fixture", flush=True)
        raise SystemExit(2)
