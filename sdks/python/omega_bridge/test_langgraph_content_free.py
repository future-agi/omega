"""Native stream payloads on the metadata-only lane carry only content-free shape (owner default-on K4).

A run with `contentLane: false` and `nativeStreams` gets LangGraph's own parts as frames built from ONE positive
allowlist: mode, namespace, node names, steps, task ids and statuses, message ids and types, byte lengths and tool
names (names cut at 128 bytes). A unique sentinel is seeded in every content-bearing position (model text, tool-call
args, additional_kwargs, state, custom data, ToolMessage artifact, a node's error text, configurable) and asked for
through every stream mode (values, updates, messages, custom, debug, tasks, events, checkpoints): it must appear in
no frame the child sends. Deterministic stand-in graph and real Python child HTTP only; no live provider or Studio claim.
"""
from __future__ import annotations

import argparse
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

HERE = Path(__file__).resolve().parent
S = None
SENTINEL = "SENTINEL-K4-Q9Z7"
LONG_NODE = "n" * 200
GRAPHS = {"ok": "./selected.py:ok", "bad": "./selected.py:bad", "named": "./selected.py:named"}
SOURCE = '''from typing import Annotated, TypedDict
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langchain_core.runnables import RunnableConfig
from langgraph.config import get_stream_writer
from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages

class Caller(BaseChatModel):
    @property
    def _llm_type(self):
        return "caller"
    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content="done"))])
    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        chunks = [AIMessageChunk(content="SENTINEL-K4-Q9Z7 text", additional_kwargs={"reasoning_content": "SENTINEL-K4-Q9Z7"},
                                 response_metadata={"model_name": "m", "logprobs": {"content": [{"token": "SENTINEL-K4-Q9Z7", "logprob": -0.1, "bytes": [1], "top_logprobs": []}]}}),
                  AIMessageChunk(content="", tool_call_chunks=[{"name": "lookup", "args": '{"q": "SENTINEL-K4-Q9Z7"}', "id": "c1", "index": 0}])]
        for chunk in chunks:
            generation = ChatGenerationChunk(message=chunk)
            if run_manager is not None:
                run_manager.on_llm_new_token(chunk.content, chunk=generation)
            yield generation

class State(TypedDict):
    prompt: str
    messages: Annotated[list, add_messages]

model = Caller()

def draft(state, config: RunnableConfig):
    get_stream_writer()({"secret": "SENTINEL-K4-Q9Z7"})
    return {"messages": [model.invoke([HumanMessage(content=state["prompt"])])]}

def tools(state):
    return {"messages": [ToolMessage(content="SENTINEL-K4-Q9Z7", tool_call_id="c1", name="lookup", artifact={"rows": ["SENTINEL-K4-Q9Z7"]})]}

b = StateGraph(State)
b.add_node("draft", draft); b.add_node("tools", tools)
b.add_edge(START, "draft"); b.add_edge("draft", "tools"); b.add_edge("tools", END)
ok = b.compile()

def explode(state):
    raise ValueError("SENTINEL-K4-Q9Z7 failed")

c = StateGraph(State)
c.add_node("explode", explode)
c.add_edge(START, "explode"); c.add_edge("explode", END)
bad = c.compile()

def passthrough(state):
    return {"messages": []}

d = StateGraph(State)
d.add_node("n" * 200, passthrough)
d.add_edge(START, "n" * 200); d.add_edge("n" * 200, END)
named = d.compile()
'''
FRAME_KINDS = {"message", "update", "custom", "native", "final", "error", "interrupt", "cancelled", "checkpoint"}


def run(runtime, entry, **extra):
    body = {"runId": "k4-" + secrets.token_hex(12), "entryId": entry, "threadId": "t-" + secrets.token_hex(4),
            "input": {"prompt": SENTINEL + " prompt", "messages": []}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": False, "nativeStreams": True, "nativeStreamModes": ["debug"],
            "streamModes": ["debug", "tasks", "events"], "checkpointIdentity": True,
            "configurable": {"region_hint": SENTINEL}, **extra}
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/runs", json.dumps(body).encode(),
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
                    frames.append({"kind": event, **json.loads("\n".join(data))})
                event, data = None, []
            elif line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
        return 200, frames
    finally:
        connection.close()


_RUNS = {}


def runs():
    if not _RUNS:
        with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
            for entry in GRAPHS:
                _RUNS[entry] = run(runtime, entry)
            status, described = runtime.get("describe")
            _RUNS["described"] = described
    return _RUNS


# Frames that are the run's own protocol data (the answer, an interrupt's value, a bounded error line), not stream parts.
PROTOCOL = {"final", "interrupt", "error", "cancelled"}


def cases():
    class ContentFree(S.Assertions):
        def stream_frames(self, entry):
            status, frames = runs()[entry]
            self.assertEqual(status, 200)
            return [frame for frame in frames if frame["kind"] not in PROTOCOL]

        def test_the_child_advertises_debug_so_every_mode_is_exercised(self):
            entry = [item for item in runs()["described"]["entries"] if item["id"] == "ok"][0]
            self.assertEqual(entry.get("nativeStreamModes"), "debug-v1")

        def test_no_sentinel_in_any_metadata_lane_stream_frame(self):
            for entry in ("ok", "bad"):
                encoded = json.dumps(self.stream_frames(entry))
                self.assertNotIn("SENTINEL", encoded, entry)
                self.assertNotIn("SENTINEL", json.dumps([f for f in runs()[entry][1] if f["kind"] == "checkpoint"]))

        def test_every_native_mode_arrives_as_shape(self):
            modes = {frame["mode"] for frame in self.stream_frames("ok") if frame["kind"] == "native"}
            self.assertEqual(modes, {"values", "updates", "messages", "custom", "debug"})
            for frame in self.stream_frames("ok"):
                if frame["kind"] == "native" and frame["mode"] in ("values", "custom"):
                    self.assertEqual(set(frame["data"]), {"bytes"})
                if frame["kind"] == "native" and frame["mode"] == "messages":
                    self.assertEqual(frame["text"], "")
                    self.assertLessEqual(set(frame["data"][0]), {"type", "id", "bytes", "tool_names"})
            names = [name for frame in self.stream_frames("ok") if frame["kind"] == "native" and frame["mode"] == "messages"
                     for name in frame["data"][0]["tool_names"]]
            self.assertIn("lookup", names)

        def test_debug_and_task_parts_carry_ids_names_steps_and_statuses_only(self):
            for entry in ("ok", "bad"):
                parts = [frame["data"] for frame in self.stream_frames(entry) if frame["kind"] == "native" and frame["mode"] == "debug"]
                self.assertTrue(parts)
                for part in parts:
                    self.assertEqual(set(part), {"type", "step", "timestamp", "payload"})
                    self.assertLessEqual(set(part["payload"]), {"id", "name", "status", "step", "next", "tasks"})
                for frame in self.stream_frames(entry):
                    if frame["kind"] == "update" and frame["data"].get("event") in ("graph_debug", "graph_task"):
                        self.assertLessEqual(set(frame["data"]["payload"]), {"type", "step", "timestamp", "payload", "id", "name", "status"})
            # A node that fails: its error text is nowhere in the stream, and no task_result claims success.
            results = [frame["data"]["payload"]["status"] for frame in self.stream_frames("bad")
                       if frame["kind"] == "native" and frame["mode"] == "debug" and frame["data"]["type"] == "task_result"]
            self.assertNotIn("ok", results)

        def test_node_names_are_cut_at_128_bytes(self):
            status, frames = runs()["named"]
            names = [item["node"] for frame in frames if frame["kind"] == "native" and frame["mode"] == "updates" for item in frame["data"]["nodes"]]
            self.assertTrue(names)
            self.assertTrue(all(len(name.encode()) <= 128 for name in names))
            self.assertIn("n" * 128, names)

    return (ContentFree,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location("_content_free_selection", HERE / "test_langgraph_selection.py")
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result = S.Result()
    workspace = HERE.parents[2] / ".omega" / "langgraph-content-free"
    workspace.mkdir(parents=True, exist_ok=True)
    old = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    S.preflight(args)
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
        finally:
            tempfile.tempdir = old
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    Path(args.out).resolve().write_text(json.dumps({"schema": "langgraph-content-free-tests/1", "cases": result.rows}, indent=2) + "\n", encoding="utf-8")
    return 2 if any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR content_free_fixture", flush=True)
        raise SystemExit(2)
