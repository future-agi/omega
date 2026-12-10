"""Per-run stream options on a checkpoint replay; real pinned SDK, SQLite and child.

A replay takes the options an ordinary run takes: `durability` (exit/async/sync), `interruptBefore`/`interruptAfter`,
`streamModes` (debug/tasks/events) and `nativeStreams`. The independent oracle runs a native LangGraph graph with
`graph.astream(None, {thread_id, checkpoint_id}, ..., durability=..., interrupt_before=[...], subgraphs=True)` on its own
SQLite file, and the bridge replay with the same options is compared with it: stream parts, checkpoints written and the
pause node. Absent options keep the previous frames. No model or external network; HTTP is the loopback child fixture.
This is Python bridge proof, not Studio activation, built TypeScript, Docker or deployment proof.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import http.client
import json
import operator
import os
from pathlib import Path
import secrets
import sqlite3
import sys
from typing import Annotated, TypedDict

import _pg_reads as P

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
SELECTED = "second"


def counts(root):
    return {name: len((root / (name + "-count")).read_text())
            if (root / (name + "-count")).is_file() else 0 for name in NODES}


def run_body(thread="stable", **options):
    return {"runId": "replay-options-" + secrets.token_hex(8), "entryId": "chosen", "threadId": thread, "input": S.INPUT,
            "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": True, **options}


def replay_body(checkpoint, **options):
    return {"entryId": "chosen", "runId": "replay-options-" + secrets.token_hex(8), "checkpointId": checkpoint,
            "traceparent": "", "contentLane": True, **options}


def database(root, thread="stable"):
    return root.joinpath(".data", *S.REGISTRY.state_parts({"entryId": "chosen", "threadId": thread}), "checkpoints.sqlite3")


def checkpoint_count(path, thread="stable"):
    if P.is_pg() and path.name == "checkpoints.sqlite3":
        with P.sync_conn(path) as connection:
            return connection.execute(
                "SELECT count(*) AS n FROM checkpoints WHERE thread_id = %s AND checkpoint_ns = ''", (thread,)).fetchone()["n"]
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as connection:
        return len(list(connection.execute(
            "SELECT checkpoint_id FROM checkpoints WHERE thread_id = ? AND checkpoint_ns = ''", (thread,))))


async def selected_checkpoint(path, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    opened = P.saver(path) if P.is_pg() else AsyncSqliteSaver.from_conn_string(str(path))
    async with opened as saver:
        rows = [row async for row in saver.alist({"configurable": {"thread_id": thread, "checkpoint_ns": ""}})]
    # The checkpoint after `first`: the one the replay starts from, so `second` and `last` run again.
    chosen = [row.config["configurable"]["checkpoint_id"] for row in rows
              if row.checkpoint["channel_values"].get("steps") == ["input", "first"]]
    if len(chosen) != 1:
        raise AssertionError("replay_checkpoint_missing")
    return chosen[0]


class State(TypedDict):
    total: Annotated[int, operator.add]
    steps: Annotated[list[str], operator.add]


FRAME_KINDS = {"message", "update", "custom", "native", "checkpoint", "final", "error", "interrupt", "cancelled"}


def post(runtime, endpoint, body):
    """POST and read every SSE frame to EOF (the shared reader refuses `native` and `checkpoint` frames)."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(body, allow_nan=False).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            return response.status, json.loads(response.read(1048577))
        frames, event, data = [], None, []
        while True:
            raw = response.readline(1048577)
            if not raw:
                break
            line = raw.decode("utf-8").rstrip("\r\n")
            if not line:
                if data:
                    payload = json.loads("\n".join(data))
                    if not isinstance(payload, dict) or "kind" in payload or event not in FRAME_KINDS:
                        raise AssertionError("unexpected frame " + repr(event))
                    frames.append({"kind": event, **payload})
                event, data = None, []
            elif line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
            elif not line.startswith(":"):
                raise AssertionError("unexpected SSE field")
        return 200, frames
    finally:
        connection.close()


def oracle_graph(saver):
    from langgraph.graph import StateGraph, START, END

    def step(name):
        return lambda state: {"total": 1, "steps": [name]}

    builder = StateGraph(State)
    for name in NODES:
        builder.add_node(name, step(name))
    for left, right in ((START, "first"), ("first", "second"), ("second", "last"), ("last", END)):
        builder.add_edge(left, right)
    return builder.compile(checkpointer=saver)


def stable(value):
    if isinstance(value, dict):
        # The platform run identity (run_id, graph_id, assistant_id) rides in config metadata on bridge runs only.
        kept = {key: stable(item) for key, item in value.items()
                if key not in {"id", "timestamp", "ts", "config", "parent_config", "run_id", "graph_id", "assistant_id", "parent_ids", "tags"}}
        if kept.get("metadata") == {}:
            del kept["metadata"]
        return kept
    if isinstance(value, (list, tuple)):
        return [stable(item) for item in value]
    return value


async def native_oracle(path, modes=(), durability="sync", resume=False, **breakpoints):
    """The SDK alone: seed a thread, then replay its checkpoint before `second` with the same options."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    thread = {"configurable": {"thread_id": "stable"}}
    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        graph = oracle_graph(saver)
        await graph.ainvoke(S.INPUT, thread, durability="sync")
        history = graph.aget_state_history(thread)
        try:
            candidates = [row.config async for row in history if row.next == (SELECTED,)]
        finally:
            await history.aclose()
        assert len(candidates) == 1
        parts, output, interrupted = [], None, False
        async for namespace, mode, value in graph.astream(
                None, candidates[0], stream_mode=["messages", "updates", "values", "custom", *modes], version="v1",
                durability=durability, subgraphs=True, **breakpoints):
            if mode == "values" and not namespace:
                output = value
            elif mode == "updates" and "__interrupt__" in value:
                interrupted = True
            elif mode in modes:
                parts.append((mode, stable(json.loads(json.dumps(value, default=str)))))
        head = await graph.aget_state(thread)
        paused = {"next": list(head.next), "tasks": [task.name for task in head.tasks], "output": output,
                  "count": checkpoint_count(path)}
        resumed = None
        if resume:
            # Resume the paused thread: `astream(None, thread)` runs the node the breakpoint held back.
            ran, final = [], None
            async for namespace, mode, value in graph.astream(None, thread, stream_mode=["updates", "values"], version="v1",
                                                              durability=durability, subgraphs=True):
                if mode == "updates" and not namespace:
                    ran.extend(value)
                elif mode == "values" and not namespace:
                    final = value
            tail = await graph.aget_state(thread)
            resumed = {"ran": ran, "output": final, "next": list(tail.next), "count": checkpoint_count(path)}
    return {"output": output, "parts": parts, "interrupted": interrupted, "next": list(head.next),
            "count": checkpoint_count(path), "paused": paused, "resumed": resumed}


def cases():
    class ReplayOptions(S.Assertions):
        def seeded(self, root, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = post(runtime, "runs", run_body())
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames)["output"], OUTPUT)
            checkpoint = asyncio.run(selected_checkpoint(database(root)))
            for name in NODES:
                (root / (name + "-count")).unlink()
            return checkpoint

        def replayed(self, runtime, checkpoint, **options):
            status, frames = post(runtime, "threads/stable/replay", replay_body(checkpoint, **options))
            self.assertEqual(status, 200)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return frames

        def test_replay_durability_writes_the_checkpoints_native_langgraph_writes(self):
            written = {}
            for mode in ("exit", "async", "sync"):
                with S.project(SOURCE, GRAPHS) as root:
                    oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", durability=mode))
                    with S.child(root) as runtime:
                        checkpoint = self.seeded(root, runtime)
                        frames = self.replayed(runtime, checkpoint, durability=mode)
                        self.assertEqual(self.terminal(frames)["output"], OUTPUT)
                        self.assertEqual(checkpoint_count(database(root)), oracle["count"], mode)
                        written[mode] = oracle["count"]
            # The option has an effect: replaying with exit writes fewer checkpoints than sync.
            self.assertLess(written["exit"], written["sync"])

        def test_replay_stream_modes_debug_and_tasks_match_native(self):
            for modes in (["debug"], ["tasks"], ["debug", "tasks"]):
                with S.project(SOURCE, GRAPHS) as root:
                    oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", modes))
                    with S.child(root) as runtime:
                        checkpoint = self.seeded(root, runtime)
                        frames = self.replayed(runtime, checkpoint, streamModes=modes)
                        self.assertEqual(self.terminal(frames)["output"], OUTPUT)
                        for mode, event in (("debug", "graph_debug"), ("tasks", "graph_task")):
                            native = [part for kind, part in oracle["parts"] if kind == mode]
                            got = [stable(frame["data"]["payload"]) for frame in frames
                                   if frame["kind"] == "update" and frame["data"].get("event") == event]
                            self.assertEqual(got, native if mode in modes else [], (modes, mode))
                            if mode in modes:
                                self.assertTrue(native)

        def test_replay_stream_modes_events_match_native_event_names(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                checkpoint = self.seeded(root, runtime)
                frames = self.replayed(runtime, checkpoint, streamModes=["events"])
                events = [frame["data"] for frame in frames if frame["kind"] == "custom" and frame["name"] == "langgraph.events"]
                self.assertTrue(events)
                names = {(event["event"], event.get("name")) for event in events}
                self.assertIn(("on_chain_start", "second"), names)
                self.assertIn(("on_chain_end", "last"), names)
                # The nodes before the checkpoint are not re-run.
                self.assertNotIn(("on_chain_start", "first"), names)
                self.assertEqual(self.terminal(frames)["output"], OUTPUT)

        def test_replay_interrupt_before_pauses_at_the_node_and_resumes(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", interrupt_before=["last"]))
                self.assertEqual(oracle["next"], ["last"])
                with S.child(root) as runtime:
                    checkpoint = self.seeded(root, runtime)
                    frames = self.replayed(runtime, checkpoint, interruptBefore=["last"], pauseMarker=True)
                    # A marked breakpoint frame names its namespace and held-back nodes (`_pause_path_fields`).
                    self.assertEqual(self.terminal(frames, "interrupt"),
                                     {"kind": "interrupt", "value": {"breakpoint": "before", "node": "last"}, "pause": "breakpoint",
                                      "ns": [], "nodes": ["last"]})
                    self.assertEqual(counts(root), {"first": 0, "second": 1, "last": 0})
                    status, frames = post(runtime, "runs", run_body(resume=True))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], OUTPUT)
                    self.assertEqual(counts(root), {"first": 0, "second": 1, "last": 1})

        def test_replay_interrupt_before_matches_native_pause_resume_and_deltas(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", interrupt_before=["last"], resume=True))
                paused, resumed = oracle["paused"], oracle["resumed"]
                # Native: the replay stops before `last`, which is the pending task; resume runs only `last`.
                self.assertEqual((paused["next"], paused["tasks"]), (["last"], ["last"]))
                self.assertTrue(oracle["interrupted"])
                self.assertEqual(resumed["ran"], ["last"])
                self.assertEqual(resumed["next"], [])
                with S.child(root) as runtime:
                    checkpoint = self.seeded(root, runtime)
                    frames = self.replayed(runtime, checkpoint, interruptBefore=["last"], pauseMarker=True, checkpointIdentity=True)
                    stop = self.terminal(frames, "interrupt")
                    self.assertEqual(stop["value"], {"breakpoint": "before", "node": paused["next"][0]})
                    self.assertEqual(stop["nodes"], paused["tasks"])
                    # Steps before the pause: the same node results native streamed (`second` only; `first` is not re-run).
                    self.assertEqual([frame["node"] for frame in frames if frame["kind"] == "update"], ["second"])
                    self.assertEqual(counts(root), {"first": 0, "second": 1, "last": 0})
                    paused_checkpoints = checkpoint_count(database(root))
                    status, frames = post(runtime, "runs", run_body(resume=True))
                    self.assertEqual(status, 200)
                    self.assertEqual([frame["node"] for frame in frames if frame["kind"] == "update"], resumed["ran"])
                    self.assertEqual(self.terminal(frames)["output"], resumed["output"])
                    # Call delta: resume runs `last` once and nothing before it.
                    self.assertEqual(counts(root), {"first": 0, "second": 1, "last": 1})
                    # Checkpoint delta: resume writes what native wrote on top of the pause.
                    self.assertEqual(checkpoint_count(database(root)) - paused_checkpoints, resumed["count"] - paused["count"])

        def test_replay_interrupt_after_pauses_after_the_node_and_resume_survives_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", interrupt_after=["second"]))
                self.assertEqual(oracle["next"], ["last"])
                with S.child(root) as runtime:
                    checkpoint = self.seeded(root, runtime)
                    frames = self.replayed(runtime, checkpoint, interruptAfter=["second"])
                    self.assertEqual(self.terminal(frames, "interrupt"),
                                     {"kind": "interrupt", "value": {"breakpoint": "after", "node": "second"}})
                    self.assertEqual(counts(root), {"first": 0, "second": 1, "last": 0})
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = post(runtime, "runs", run_body(resume=True))
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames)["output"], OUTPUT)
                    self.assertEqual(counts(root), {"first": 0, "second": 1, "last": 1})

        def test_replay_native_streams_keep_checkpoint_and_step_frames(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                checkpoint = self.seeded(root, runtime)
                frames = self.replayed(runtime, checkpoint, nativeStreams=True, checkpointIdentity=True)
                kinds = [frame["kind"] for frame in frames]
                native = [frame for frame in frames if frame["kind"] == "native"]
                self.assertTrue(native)
                self.assertIn("values", {frame["mode"] for frame in native})
                self.assertIn("updates", {frame["mode"] for frame in native})
                # The derived frames stay: a step result per node and a checkpoint per persisted root checkpoint.
                self.assertEqual([frame["node"] for frame in frames if frame["kind"] == "update"], ["second", "last"])
                self.assertEqual(kinds.count("checkpoint"), 3)
                self.assertEqual(self.terminal(frames)["output"], OUTPUT)

        def test_replay_without_the_new_options_is_unchanged(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                checkpoint = self.seeded(root, runtime)
                frames = self.replayed(runtime, checkpoint, checkpointIdentity=True)
                shape = [(frame["kind"], frame.get("node")) for frame in frames]
                self.assertEqual(shape, [("checkpoint", None), ("update", "second"), ("checkpoint", None),
                                         ("update", "last"), ("checkpoint", None), ("final", None)])
                self.assertEqual(frames[-1]["output"], OUTPUT)
                self.assertTrue(all(frame["data"] == {"event": "graph_update"} for frame in frames if frame["kind"] == "update"))

        def test_invalid_replay_options_are_refused_before_execution(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                checkpoint = self.seeded(root, runtime)
                for options in ({"durability": "later"}, {"durability": None}, {"streamModes": ["values"]}, {"streamModes": "debug"},
                                {"interruptBefore": "second"}, {"interruptBefore": []}, {"interruptAfter": [1]},
                                {"interruptBefore": ["second", "second"]}, {"interruptAfter": None}, {"nativeStreams": False}):
                    status, body = post(runtime, "threads/stable/replay", replay_body(checkpoint, **options))
                    self.assertEqual(status, 400, options)
                    self.assertEqual(body, {"error": "checkpoint_replay_invalid_request"})
                self.assertEqual(counts(root), dict.fromkeys(NODES, 0))
                for options in ({"interruptBefore": ["missing"]}, {"interruptAfter": ["second", "__start__"]}, {"interruptBefore": ["__end__"]}):
                    frames = self.replayed(runtime, checkpoint, **options)
                    self.assertEqual(self.terminal(frames, "error")["code"], "invalid_breakpoint")
                self.assertEqual(counts(root), dict.fromkeys(NODES, 0))
                frames = self.replayed(runtime, checkpoint)
                self.assertEqual(self.terminal(frames)["output"], OUTPUT)

    return (ReplayOptions,)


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
    spec = importlib.util.spec_from_file_location("_replay_options_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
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
    record = {"schema": "langgraph-replay-option-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"] + ("" if row["status"] == "PASS" else "  " + str(row.get("reason", ""))), flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR replay_options_fixture", flush=True)
        raise SystemExit(2)
