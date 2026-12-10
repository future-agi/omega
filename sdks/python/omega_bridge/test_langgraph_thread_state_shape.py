"""Cloud-only native LangGraph ThreadState rows on the bridge history route.

POST /omega-bridge/v1/threads/{id}/history with "snapshot": true answers root
checkpoints as langgraph_sdk ThreadState rows (snake_case): values, next,
checkpoint {thread_id, checkpoint_ns, checkpoint_id, checkpoint_map}, metadata,
created_at, parent_checkpoint, tasks [{id, name, path, error, interrupts,
checkpoint, state, result}] and interrupts [{value, id}]. "checkpoint_id"
starts at one exact checkpoint, "before" pages strictly older ones; an unknown
id answers no rows. Metadata passes only the closed allowlist in
omega_bridge/metadata_policy.py (source, step, parents): any other key, such as
a configurable value LangGraph copies into metadata, is dropped. A request
without "snapshot" keeps its five-key rows byte for byte. The oracle is the
pinned SDK's own aget_state_history on the SAME SQLite database, converted by
this file, never by the adapter. Real child and SQLite; no model or network.
Not built TypeScript, Studio, or deployment proof.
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
import _pg_reads as P  # noqa: E402

S = None
GRAPHS = {"chosen": "./selected.py:agent"}
METADATA_KEYS = ("source", "step", "parents")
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


def oracle_row(snapshot):
    """langgraph_sdk ThreadState of one root StateSnapshot, written out here, not imported."""
    def checkpoint(config):
        if config is None:
            return None
        configurable = config["configurable"]
        return {"thread_id": configurable["thread_id"], "checkpoint_ns": configurable.get("checkpoint_ns", ""),
                "checkpoint_id": configurable["checkpoint_id"], "checkpoint_map": None}

    def interrupts(items):
        return [{"value": item.value, "id": item.id} for item in items]

    row = {
        "values": snapshot.values, "next": list(snapshot.next), "checkpoint": checkpoint(snapshot.config),
        "metadata": {key: snapshot.metadata[key] for key in METADATA_KEYS if key in snapshot.metadata},
        "created_at": snapshot.created_at, "parent_checkpoint": checkpoint(snapshot.parent_config),
        "tasks": [{"id": task.id, "name": task.name, "path": list(task.path),
                   "error": None if task.error is None else str(task.error),
                   "interrupts": interrupts(task.interrupts), "checkpoint": None, "state": None,
                   "result": task.result} for task in snapshot.tasks],
        "interrupts": interrupts(snapshot.interrupts),
    }
    return json.loads(json.dumps(row))


async def oracle(root, **kwargs):
    """The pinned SDK's own history over the adapter's database (read only)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    import types

    module = types.ModuleType("_thread_state_shape_oracle_graph")
    sys.modules[module.__name__] = module  # get_type_hints resolves the State annotations here
    exec(compile(SOURCE, module.__name__, "exec"), module.__dict__)
    namespace = module.__dict__
    parts = S.REGISTRY.state_parts({"entryId": "chosen", "threadId": "stable"})
    database = root.joinpath(".data", *parts, "checkpoints.sqlite3")
    async with P.checkpoint_saver(database) as saver:
        graph = namespace["agent"].copy(update={"checkpointer": saver})
        config = {"configurable": {"thread_id": "stable", "checkpoint_ns": ""}}
        snapshots = [snapshot async for snapshot in graph.aget_state_history(config, **kwargs)]
    return snapshots


def cases():
    class Checks(S.Assertions):
        def paused(self, root, runtime, configurable=None):
            self.ready(runtime, ["chosen"])
            status, frames = run(runtime, configurable=configurable)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames, "interrupt")["value"], {"question": "Approve?"})

        def rows(self, runtime, **fields):
            status, body = history(runtime, snapshot=True, **fields)
            self.assertEqual(status, 200)
            self.assertEqual(set(body), {"entryId", "threadId", "checkpoints"})
            return body["checkpoints"]

    class ThreadStateShape(Checks):
        def test_paused_thread_rows_match_native_thread_state(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(root, runtime)
                expected = [oracle_row(item) for item in asyncio.run(oracle(root, limit=10))]
                self.assertEqual(self.rows(runtime, limit=10), expected)
                head = expected[0]
                self.assertEqual(head["next"], ["ask"])
                self.assertEqual([task["name"] for task in head["tasks"]], ["ask"])
                self.assertEqual(head["tasks"][0]["interrupts"][0]["value"], {"question": "Approve?"})
                self.assertEqual(head["interrupts"], head["tasks"][0]["interrupts"])
                self.assertEqual(head["parent_checkpoint"]["checkpoint_id"], expected[1]["checkpoint"]["checkpoint_id"])
                self.assertIsInstance(head["created_at"], str)

        def test_finished_thread_rows_match_native_thread_state(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(root, runtime)
                status, frames = run(runtime, resume="yes")
                self.assertEqual(status, 200)
                self.terminal(frames, "final")
                expected = [oracle_row(item) for item in asyncio.run(oracle(root, limit=20))]
                self.assertEqual(self.rows(runtime, limit=20), expected)
                self.assertEqual((expected[0]["next"], expected[0]["tasks"]), ([], []))
                self.assertEqual(expected[-1]["parent_checkpoint"], None)

        def test_exact_checkpoint_and_before_pages(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(root, runtime)
                expected = [oracle_row(item) for item in asyncio.run(oracle(root, limit=10))]
                middle = expected[1]["checkpoint"]["checkpoint_id"]
                self.assertEqual(self.rows(runtime, limit=1, checkpoint_id=middle), [expected[1]])
                self.assertEqual(self.rows(runtime, limit=10, checkpoint_id=middle), expected[1:])
                self.assertEqual(self.rows(runtime, limit=10, before=middle), expected[2:])
                self.assertEqual(self.rows(runtime, limit=10, checkpoint_id="1f000000-0000-6000-8000-000000000000"), [])
                self.assertEqual(self.rows(runtime, limit=10, before="1f000000-0000-6000-8000-000000000000"), [])

        def test_unknown_metadata_keys_are_dropped(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(root, runtime, configurable={"tenant_note": "visible-to-langgraph", "plan": 3})
                native = asyncio.run(oracle(root, limit=10))
                # The SDK copies scalar configurable values into checkpoint metadata; the bridge passes none of them.
                self.assertEqual(native[0].metadata.get("tenant_note"), "visible-to-langgraph")
                rows = self.rows(runtime, limit=10)
                self.assertEqual(len(rows), len(native))
                for row in rows:
                    self.assertLessEqual(set(row["metadata"]), set(METADATA_KEYS))
                    self.assertNotIn("visible-to-langgraph", json.dumps(row))
                self.assertEqual(rows, [oracle_row(item) for item in native])

        def test_default_request_keeps_five_key_rows(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(root, runtime)
                status, body = history(runtime, limit=10)
                self.assertEqual(status, 200)
                native = asyncio.run(oracle(root, limit=10))
                self.assertEqual(body["checkpoints"], [{
                    "checkpoint_id": item.config["configurable"]["checkpoint_id"],
                    "parent_checkpoint_id": None if item.parent_config is None else item.parent_config["configurable"]["checkpoint_id"],
                    "checkpoint_ns": "", "next": list(item.next), "values": item.values} for item in native])

        def test_invalid_snapshot_requests_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.paused(root, runtime)
                for fields in ({"snapshot": False}, {"snapshot": "yes"}, {"snapshot": 1},
                               {"checkpoint_id": "x"}, {"before": "x"},
                               {"snapshot": True, "checkpoint_id": ""}, {"snapshot": True, "checkpoint_id": 17},
                               {"snapshot": True, "before": None}, {"snapshot": True, "before": "a/b"},
                               {"snapshot": True, "checkpoint_ns": "ask:1"}, {"snapshot": True, "extra": 1},
                               {"snapshot": True, "checkpoint_id": "a", "before": "b"}):
                    status, body = history(runtime, limit=5, **fields)
                    self.assertEqual((status, body), (400, {"error": "checkpoint_history_invalid_request"}), fields)

    class Controls(Checks):
        def test_empty_thread_default_history_answers_no_rows(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(history(runtime, limit=5), (200, {"entryId": "chosen", "threadId": "stable", "checkpoints": []}))

    return ThreadStateShape, Controls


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
    spec = importlib.util.spec_from_file_location("_thread_state_shape_selection", selection)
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
    record = {"schema": "langgraph-thread-state-shape-tests/1", "cases": result.rows,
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
        print("SETUP_ERROR thread_state_shape_fixture", flush=True)
        raise SystemExit(2)
