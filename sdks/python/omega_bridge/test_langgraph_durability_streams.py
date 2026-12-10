"""Cloud-only per-run durability/stream modes; real pinned SDK, SQLite and child.

No model or external network: only the existing fixture's loopback transport.
The SDK-only oracle uses a separate saver and independently constructed graph.
Use the sequential-interrupt suite's CLI and explicit installed-product hashes.
This is Python bridge proof, not Studio activation or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import secrets
import sys
import uuid

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
MODES = ("exit", "async", "sync")
OUTPUT = {"total": 4, "steps": ["input", "step", "finish"]}
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE = '''from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]

def step(state):
    return {"total": 1, "steps": ["step"]}

def finish(state):
    return {"total": 1, "steps": ["finish"]}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_node("finish", finish)
builder.add_edge(START, "step")
builder.add_edge("step", "finish")
builder.add_edge("finish", END)
agent = builder.compile()
'''
DEFAULT_FRAMES = [
    {"kind": "update", "node": "step", "data": {"event": "graph_update"}},
    {"kind": "update", "node": "finish", "data": {"event": "graph_update"}},
    {"kind": "final", "output": OUTPUT},
]


def body(thread="stable", **options):
    return {"runId": "durability-" + thread + "-" + secrets.token_hex(6), "entryId": "chosen", "threadId": thread,
            "input": S.INPUT, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True, **options}


def database(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts(body(thread)), "checkpoints.sqlite3")


def sqlite_checkpoint_ids(path, thread="stable"):
    if not path.is_file():
        raise AssertionError("adapter_sqlite_missing")
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
        return {row[0] for row in connection.execute(
            "SELECT checkpoint_id FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ''",
            (thread,))}


def checkpoint_ids(path, thread="stable"):
    """Root checkpoint ids of a BRIDGE CHILD deployment (Postgres schema in PG mode; `path` only names the deployment)."""
    if P.is_pg():
        return {row["checkpoint_id"] for row in P.thread_checkpoint_rows(path, thread) if row["checkpoint_ns"] == ""}
    return sqlite_checkpoint_ids(path, thread)


async def saved_output(path, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    opened = P.saver(path) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(path))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": thread}})
        if saved is None:
            raise AssertionError("final_checkpoint_missing")
        values = saved.checkpoint["channel_values"]
        return {key: values[key] for key in OUTPUT}


NAMESPACE_GRAPH = uuid.UUID("6ba7b821-9dad-11d1-80b4-00c04fd430c8")  # langgraph-api 0.18.3 graph.py:57


def identity(run_id, entry="chosen"):
    """The platform's run identity in a run's configurable (langgraph_runtime_inmem/ops.py Runs.put)."""
    return {"run_id": run_id, "graph_id": entry, "assistant_id": str(uuid.uuid5(NAMESPACE_GRAPH, entry))}


async def native_oracle(path, durability="sync", modes=(), run_id=None):
    """No project, adapter, registry, or copied product implementation is used."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END
    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        graph = StateGraph(S.OracleState)
        graph.add_node("step", lambda state: {"total": 1, "steps": ["step"]})
        graph.add_node("finish", lambda state: {"total": 1, "steps": ["finish"]})
        graph.add_edge(START, "step")
        graph.add_edge("step", "finish")
        graph.add_edge("finish", END)
        output, events = None, []
        async for mode, value in graph.compile(checkpointer=saver).astream(
            S.INPUT, {"configurable": {"thread_id": "stable", **({} if run_id is None else identity(run_id))}},
            stream_mode=["messages", "updates", "values", "custom", *modes],
            version="v1", durability=durability,
        ):
            if mode == "values":
                output = value
            elif mode in modes:
                events.append((mode, json.loads(json.dumps(value, allow_nan=False))))
    return {"output": output, "count": len(sqlite_checkpoint_ids(path)), "events": events}


def stable_payload(value):
    # SDK-generated UUIDs/times and their config references differ across runs.
    # Keep all task input/result/name/triggers, checkpoint values/next, and steps.
    if isinstance(value, dict):
        return {key: stable_payload(item) for key, item in value.items()
                if key not in {"id", "timestamp", "ts", "config", "parent_config"}}
    if isinstance(value, list):
        return [stable_payload(item) for item in value]
    return value


def masked_debug(part):
    """The test's own statement of the fi-security mask the legacy graph_debug payload now shares with the native debug
    frames: configurable keeps only the SDK identity keys, every other config key goes, checkpoint metadata keeps
    source/step/parents and a task's metadata is empty."""
    part = json.loads(json.dumps(part))
    keep = {"thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map"}

    def config(value):
        if not isinstance(value, dict):
            return value
        configurable = value.get("configurable")
        return {"configurable": {key: item for key, item in configurable.items() if key in keep}} if isinstance(configurable, dict) else {}
    payload = part["payload"]
    if part["type"] == "checkpoint":
        for key in ("config", "parent_config"):
            if key in payload:
                payload[key] = config(payload[key])
        payload["metadata"] = {key: item for key, item in (payload.get("metadata") or {}).items() if key in {"source", "step", "parents"}}
        for task in payload.get("tasks") or []:
            if "state" in task:
                task["state"] = config(task["state"])
    elif part["type"] == "task":
        payload["metadata"] = {}
    return part


def cases():
    class Checks(S.Assertions):
        def run_mode(self, mode):
            with S.project(SOURCE, GRAPHS) as root:
                run_id = "durability-run-" + secrets.token_hex(6)
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", mode, run_id=run_id))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = runtime.request("POST", "runs", body(durability=mode, runId=run_id))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})
                    self.assertEqual(oracle["output"], OUTPUT)
                    self.assertEqual(len(checkpoint_ids(database(root))), oracle["count"])
                    self.assertEqual(asyncio.run(saved_output(database(root))), OUTPUT)
                return oracle["count"]

        def streams(self, modes):
            with S.project(SOURCE, GRAPHS) as root:
                run_id = "durability-run-" + secrets.token_hex(6)
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", modes=modes, run_id=run_id))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = runtime.request("POST", "runs", body(streamModes=modes, runId=run_id))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                    extra = []
                    ordinary = []
                    for frame in frames:
                        S.REGISTRY.validate_frame(frame)
                        event = frame.get("data", {}).get("event")
                        if event in ("graph_debug", "graph_task"):
                            extra.append(("debug" if event == "graph_debug" else "tasks", frame["data"]["payload"]))
                        else:
                            ordinary.append(frame)
                    self.assertTrue(extra)
                    self.assertEqual({mode for mode, _ in extra}, set(modes))
                    for mode in modes:
                        actual = [stable_payload(value) for name, value in extra if name == mode]
                        # The legacy debug payload is masked like the native debug frames; tasks carry no config.
                        expected = [stable_payload(masked_debug(value) if mode == "debug" else value)
                                    for name, value in oracle["events"] if name == mode]
                        self.assertTrue(expected)
                        self.assertEqual(actual, expected)
                    self.assertEqual(ordinary, DEFAULT_FRAMES)
                    # Options belong to the run, never the process or the next thread.
                    status, control = runtime.request("POST", "runs", body("control"))
                    self.assertEqual(status, 200)
                    self.assertEqual(control, DEFAULT_FRAMES)

    class DurabilityStreams(Checks):
        def test_exit_persists_only_final_checkpoint_matches_native(self):
            self.assertEqual(self.run_mode("exit"), 1)

        def test_run_options_reach_registry_and_native_sdk(self):
            with S.project(SOURCE, GRAPHS) as root:
                module = importlib.import_module("selected")
                from langgraph.pregel import Pregel
                seen = []

                def observe(frame, event, arg):
                    if event == "call" and frame.f_code is Pregel.astream.__code__:
                        seen.append((frame.f_locals.get("durability"), frame.f_locals.get("stream_mode")))

                for mode in MODES:
                    options = {"durability": mode, "streamModes": ["tasks", "debug"]}
                    state = S.REGISTRY.thread_state(body(mode, **options), root)
                    self.assertEqual({key: state.get(key) for key in options}, options)
                    seen.clear()
                    previous = sys.getprofile()
                    try:
                        sys.setprofile(observe)
                        frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, module.agent, S.INPUT, state))
                    finally:
                        sys.setprofile(previous)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                    self.assertTrue(seen)
                    self.assertTrue(all(value == mode and {"debug", "tasks"} <= set(streams)
                                        for value, streams in seen))

        def test_invalid_durability_is_400_before_state_creation(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for invalid in ("", "SYNC", "eventual", None, True, 1, [], {}, ["sync"]):
                    status, payload = runtime.request("POST", "runs", body(durability=invalid))
                    self.assertEqual(status, 400)
                    self.assertEqual(payload, {"error": "Invalid run request"})
                    self.assertFalse(database(root).parent.exists())

        def test_debug_stream_matches_native(self):
            self.streams(["debug"])

        def test_tasks_stream_matches_native(self):
            self.streams(["tasks"])

        def test_both_stream_modes_match_native(self):
            self.streams(["debug", "tasks"])

        def test_invalid_stream_modes_is_400_before_state_creation(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                for invalid in ("debug", None, True, 1, {}, ["values"], ["DEBUG"], [None], [[]]):
                    status, payload = runtime.request("POST", "runs", body(streamModes=invalid))
                    self.assertEqual(status, 400)
                    self.assertEqual(payload, {"error": "Invalid run request"})
                    self.assertFalse(database(root).parent.exists())

        def test_checkpoint_identity_names_only_persisted_checkpoints(self):
            with S.project(SOURCE, GRAPHS) as root:
                module = importlib.import_module("selected")
                for mode in MODES:
                    directory = root / mode
                    directory.mkdir()
                    state = {**S.HARNESS.thread_state(directory), "durability": mode, "checkpointIdentity": True}
                    frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, module.agent, S.INPUT, state))
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})
                    persisted = sqlite_checkpoint_ids(directory / "checkpoints.sqlite3", "unit-thread")
                    self.assertEqual(len(persisted), 1 if mode == "exit" else 4)
                    identities = [frame["checkpointId"] for frame in frames if frame["kind"] == "checkpoint"]
                    self.assertEqual(len(identities), len(set(identities)))
                    self.assertEqual(set(identities), persisted)

    class DurabilityControls(Checks):
        def test_sync_and_async_write_per_step_checkpoints_matching_native(self):
            for mode in ("sync", "async"):
                self.assertEqual(self.run_mode(mode), 4)  # Input, start, step, finish.

        def test_omitted_options_keep_byte_identical_default_frames(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                encoded = []
                for thread, options in (("omitted", {}), ("sync", {"durability": "sync"}),
                                        ("empty", {"streamModes": []})):
                    status, frames = runtime.request("POST", "runs", body(thread, **options))
                    self.assertEqual(status, 200)
                    encoded.append(json.dumps(frames, allow_nan=False).encode())
                    self.assertEqual(len(checkpoint_ids(database(root, thread), thread)), 4)
                self.assertEqual(encoded, [json.dumps(DEFAULT_FRAMES, allow_nan=False).encode()] * 3)
                state = S.REGISTRY.thread_state(body("no-options"), root)
                self.assertNotIn("durability", state)
                self.assertNotIn("streamModes", state)

    return DurabilityStreams, DurabilityControls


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
    spec = importlib.util.spec_from_file_location("_durability_stream_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, oracle_counts = S.Result(), {}, {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                for mode in MODES:
                    oracle = asyncio.run(native_oracle(root / (mode + ".sqlite3"), mode, ("debug", "tasks")))
                    oracle_counts[mode] = oracle["count"]
                    if oracle["output"] != OUTPUT or {name for name, _ in oracle["events"]} != {"debug", "tasks"}:
                        raise RuntimeError("native_durability_streams_unavailable")
            if oracle_counts != {"exit": 1, "async": 4, "sync": 4}:
                raise RuntimeError("native_durability_counts_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-durability-streams-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_checkpoint_counts": oracle_counts,
              "scope": "installed Python child and direct adapter; real SDK; no Studio/deployment claim",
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
        print("SETUP_ERROR durability_streams_fixture", flush=True)
        raise SystemExit(2)
