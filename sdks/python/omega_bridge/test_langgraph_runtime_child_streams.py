"""Streams of a graph built inside a running node, against the pinned SDK's own subgraph stream.

LangGraph `astream(..., subgraphs=True)` streams a graph compiled at call time with namespace
`("node:<task>", ...)`. The oracle here is that SDK stream on the same project; the bridge must carry the same
frames in namespace, order and text. Deterministic stand-in model and real Python child over HTTP; no live
provider, Studio or deployment claim. Workspaces live under the repository's .omega tree.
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
import tempfile

import _pg_reads as P

HERE = Path(__file__).resolve().parent
SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None  # test_langgraph_selection helper
M = None  # test_langgraph_subgraph_messages helpers (project sources, native oracle, request builders)


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def custom_source(declared=False):
    """runtime_source whose runtime-built child also writes a custom stream event."""
    text = M.runtime_source(declared)
    return text.replace(
        "    def answer(state):\n",
        "    def answer(state):\n        from langgraph.config import get_stream_writer\n"
        "        get_stream_writer()({\"child\": \"custom\"})\n")


async def native_frames(graph, modes):
    rows = []
    stream = graph.astream(M.INPUT, subgraphs=True, stream_mode=modes, version="v1")
    try:
        async for namespace, mode, value in stream:
            row = {"ns": [part.partition(":")[0] for part in namespace], "mode": mode}
            if mode == "messages":
                row["text"] = value[0].content
            elif mode == "custom":
                row["data"] = value
            rows.append(row)
    finally:
        await stream.aclose()
    return rows


def bridge_native(frames):
    rows = []
    for frame in frames:
        if frame["kind"] != "native":
            continue
        row = {"ns": [part.partition(":")[0] for part in frame["ns"]], "mode": frame["mode"]}
        if frame["mode"] == "messages":
            row["text"] = frame["text"]
        elif frame["mode"] == "custom":
            row["data"] = frame["data"]
        rows.append(row)
    return rows


FRAME_KINDS = {"message", "update", "custom", "native", "final", "error", "interrupt", "cancelled"}


def native_request(runtime):
    """POST a nativeStreams run and read every SSE frame to EOF (the shared reader admits no native frames)."""
    body = {"runId": "runtime-child-" + secrets.token_hex(8), "entryId": "chosen", "threadId": "stable",
            "input": M.INPUT, "previous": None, "history": [], "resume": None, "traceparent": "",
            "contentLane": True, "nativeStreams": True}
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/runs", json.dumps(body, allow_nan=False).encode(),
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


async def pg_selected_checkpoint(database, graph, node):
    """Postgres twin of M.selected_checkpoint: the same history walk on the deployment's AsyncPostgresSaver."""
    async with P.saver(database) as saver:
        graph = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        history = graph.aget_state_history({"configurable": {"thread_id": "stable"}})
        try:
            ids = [row.config["configurable"]["checkpoint_id"] async for row in history if row.next == (node,)]
        finally:
            await history.aclose()
    if len(ids) != 1:
        raise AssertionError("subgraph_message_replay_checkpoint_missing")
    return ids[0]


def selected_checkpoint(database, graph, node):
    return (pg_selected_checkpoint if P.is_pg() else M.selected_checkpoint)(database, graph, node)


def cases():
    class RuntimeChildStreams(S.Assertions):
        def check_messages(self, declared=False, replay=False):
            with S.project(M.runtime_source(declared), M.GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                native = asyncio.run(M.native_runtime_messages(graph))
                path = ["nested", "runtime"] if declared else ["runtime"]
                self.assertEqual(M.normalized(native), [
                    {"namespace": path, "text": token} for token in M.chunks(M.PROMPT)])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = M.request(runtime)
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                    if replay:
                        checkpoint = asyncio.run(selected_checkpoint(
                            M.database(root), graph, "nested" if declared else "runtime"))
                        status, frames = M.replay_request(runtime, checkpoint)
                        self.assertEqual(status, 200)
                    self.terminal(frames)
                rows = [{"namespace": frame.get("namespace", []), "text": frame["text"]}
                        for frame in frames if frame["kind"] == "message"]
                self.assertEqual(M.normalized(rows), M.normalized(native), "runtime child tokens differ from the SDK stream")
                for row in rows:
                    self.assertEqual(len(row["namespace"]), len(path))
                    self.assertTrue(all(part.partition(":")[2] for part in row["namespace"]))
                # The text is published with its namespace, so the root-state fallback must not repeat it.
                self.assertFalse(any(frame["kind"] == "message" and "namespace" not in frame for frame in frames),
                                 "root fallback duplicated published child text")
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)

        def test_runtime_child_tokens_match_native_namespace_order_and_text(self):
            self.check_messages()

        def test_runtime_child_inside_declared_subgraph_tokens_match_native(self):
            self.check_messages(declared=True)

        def test_replay_runtime_child_tokens_match_native(self):
            self.check_messages(replay=True)

        def test_replay_runtime_child_inside_declared_subgraph_tokens_match_native(self):
            self.check_messages(declared=True, replay=True)

        def test_published_child_text_suppresses_root_fallback_exactly_once(self):
            with S.project(M.runtime_source(), M.GRAPHS) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = M.request(runtime)
                    self.assertEqual(status, 200)
                texts = [frame["text"] for frame in frames if frame["kind"] == "message"]
                self.assertEqual(texts, M.chunks(M.PROMPT), "child text must appear once, as its own chunks")

        def check_native(self, declared, source=None):
            modes = ["values", "updates", "messages", "custom"]
            with S.project(source or M.runtime_source(declared), M.GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                oracle = asyncio.run(native_frames(graph, modes))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = native_request(runtime)
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                actual = bridge_native(frames)
                # The bridge adds no frames of its own on this lane: same frames, same order as the SDK.
                self.assertEqual(actual, oracle)
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)

        def test_native_streams_carry_runtime_child_values_updates_messages(self):
            self.check_native(False)

        def test_native_streams_carry_runtime_child_inside_declared_subgraph(self):
            self.check_native(True)

        def test_native_streams_carry_runtime_child_custom(self):
            self.check_native(False, custom_source())

    return (RuntimeChildStreams,)


def main():
    global S, M
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    S = load("_runtime_child_streams_selection", selection)
    M = load("_runtime_child_streams_messages", HERE / "test_langgraph_subgraph_messages.py")
    M.S = S
    P.bind(S)
    (cls,) = cases()
    selected = [(cls, name) for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    workspace = HERE.parents[2] / ".omega" / "langgraph-runtime-child-streams"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    if S.digest(Path(args.fixture) / "model_standin.py") != M.MODEL_SHA256:
                        raise RuntimeError("model_standin_binding_failed")
                    bindings, versions = S.preflight(args)
                    if versions["aiosqlite"] != "0.22.1":
                        raise RuntimeError("aiosqlite_binding_failed")
                except Exception:
                    for c, name in selected:
                        result.row(c(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for c, name in selected:
                        c(name).run(result)
        finally:
            tempfile.tempdir = old_tempdir
    valid = [row["id"] for row in result.rows] == [c.__name__ + "." + name for c, name in selected]
    record = {"schema": "langgraph-runtime-child-stream-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__),
              "scope": "deterministic stand-in, native SDK and real Python child HTTP; no live provider or Studio claim",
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
    except SystemExit:
        raise
