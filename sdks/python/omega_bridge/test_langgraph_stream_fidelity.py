"""Native LangGraph stream payloads from a Python bridge entry, against a native oracle.

A run that asks for `nativeStreams` gets `native` frames carrying exactly what LangGraph's own
`astream(stream_mode=["values", "updates", "messages", "custom"], subgraphs=True)` emits: the graph's
channel values, each node's own update, each model chunk with its LangGraph metadata (the real node,
step and tags), the graph's custom data, and the namespace of the subgraph each came from. The oracle
is the same graph source run by the SDK alone inside this test (no adapter, no child). Task IDs in
namespaces and message IDs differ per run, so namespaces compare by node name and chunks by their
fields. Deterministic stand-in model and real Python child HTTP only; no provider or Studio claim.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import dataclasses
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
MODEL_SHA256 = "1baf018eac98b6e0176c7a03688b09cba6250003b043956e191675b703b5137e"
S = None
PROMPT = "stream-fidelity-fixture"
INPUT = {"prompt": PROMPT, "draft": "", "review": ""}
GRAPHS = {"chosen": "./selected.py:agent"}
MODES = ("values", "updates", "messages", "custom")
SOURCE = '''from typing import TypedDict
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from langgraph.config import get_stream_writer
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    prompt: str
    draft: str
    review: str

model = init_chat_model("fixture-model")

def draft(state):
    get_stream_writer()({"stage": "draft"})
    return {"draft": model.invoke([HumanMessage(content=state["prompt"])]).content}

def check(state):
    get_stream_writer()({"stage": "check"})
    return {"review": model.invoke([HumanMessage(content=state["prompt"] + ":check")]).content}

inner = StateGraph(State)
inner.add_node("check", check)
inner.add_edge(START, "check")
inner.add_edge("check", END)

builder = StateGraph(State)
builder.add_node("draft", draft)
builder.add_node("review", inner.compile())
builder.add_edge(START, "draft")
builder.add_edge("draft", "review")
builder.add_edge("review", END)
agent = builder.compile()
'''
# The LangGraph metadata a messages part carries that does not depend on the run's task IDs. A bridge frame keeps
# only LangGraph's own position keys and the run, thread and checkpoint ids (never config or configurable values).
METADATA_KEYS = ("langgraph_node", "langgraph_step", "langgraph_triggers", "tags")
KEPT_METADATA = {"langgraph_node", "langgraph_step", "langgraph_path", "langgraph_triggers", "langgraph_checkpoint_ns",
                 "checkpoint_ns", "tags", "run_id", "thread_id", "checkpoint_id"}
KEPT_RESPONSE_METADATA = {"model_name", "model_provider", "finish_reason", "stop_reason", "system_fingerprint", "id", "logprobs"}
SECRET_CONFIG = "sk-test-0f9e8d7c6b5a4932"
LOGPROB_TOKEN = "LOGPROB-7Q2W"
TOOL_ARGS = "TOOLARG-5R6T"
REASONING = "REASONING-8Y9U"
# A model whose streamed chunks carry token log probabilities, tool-call arguments and reasoning: text that must not
# leave the child outside the redacted text lane.
LEAKY_SOURCE = '''from typing import TypedDict
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langgraph.graph import StateGraph, START, END

class Leaky(BaseChatModel):
    @property
    def _llm_type(self):
        return "leaky"

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content="done"))])

    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        chunks = [
            AIMessageChunk(content="do", response_metadata={"model_name": "leaky-1", "logprobs": {"content": [
                {"token": "LOGPROB-7Q2W", "logprob": -0.1, "bytes": [76, 79], "top_logprobs": [{"token": "LOGPROB-7Q2W", "logprob": -0.1, "bytes": [76]}]}]}},
                additional_kwargs={"reasoning_content": "REASONING-8Y9U"}),
            AIMessageChunk(content="ne", tool_call_chunks=[{"name": "lookup", "args": '{"q": "TOOLARG-5R6T"}', "id": "call-1", "index": 0}]),
        ]
        for chunk in chunks:
            generation = ChatGenerationChunk(message=chunk)
            if run_manager is not None:
                run_manager.on_llm_new_token(chunk.content, chunk=generation)
            yield generation

class State(TypedDict):
    prompt: str
    draft: str

model = Leaky()

def draft(state):
    return {"draft": model.invoke([HumanMessage(content=state["prompt"])]).content}

builder = StateGraph(State)
builder.add_node("draft", draft)
builder.add_edge(START, "draft")
builder.add_edge("draft", END)
agent = builder.compile()
'''


def plain(value):
    """The oracle's own JSON form: pydantic models and dataclasses (Interrupt) as their fields."""
    from pydantic import BaseModel

    def fields(item):
        if isinstance(item, BaseModel):
            return item.model_dump(mode="json")
        if dataclasses.is_dataclass(item) and not isinstance(item, type):
            return {field.name: getattr(item, field.name) for field in dataclasses.fields(item)}
        raise TypeError("not JSON")
    return json.loads(json.dumps(value, default=fields, allow_nan=False))


def names(namespace):
    return [part.partition(":")[0] for part in namespace]


def task_free(value):
    """A checkpoint namespace without its task IDs: `review:<task>|check:<task>` is `review|check`."""
    return "|".join(part.partition(":")[0] for part in value.split("|")) if isinstance(value, str) else value


def message_row(chunk, text, metadata):
    return {"type": chunk.get("type"), "text": text, "tool_call_chunks": chunk.get("tool_call_chunks", []),
            "metadata": plain({key: metadata.get(key) for key in METADATA_KEYS}),
            "checkpoint_ns": task_free(metadata.get("langgraph_checkpoint_ns"))}


async def native_oracle(database):
    """SDK only: the same graph source, run by LangGraph's own stream."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    scope = {}
    exec(compile(SOURCE, "oracle_selected.py", "exec"), scope)  # noqa: S102 - this test's own fixture source
    parts = {mode: [] for mode in MODES}
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = scope["agent"].copy(update={"checkpointer": saver})
        config = {"configurable": {"thread_id": "stable"}}
        stream = graph.astream(INPUT, config=config, stream_mode=list(MODES), subgraphs=True,
                               version="v1", durability="sync")
        try:
            async for namespace, mode, value in stream:
                if mode == "messages":
                    message, metadata = value
                    content = message.content
                    if not isinstance(content, str):
                        raise RuntimeError("native_fixture_requires_string_chunks")
                    data = message_row(plain(message), content, metadata)
                else:
                    data = plain(value)
                parts[mode].append({"ns": names(namespace), "data": data})
        finally:
            await stream.aclose()
        output = (await graph.aget_state(config)).values
    return {"parts": parts, "output": plain(output)}


CONFIGURABLE_KEEP = {"thread_id", "checkpoint_ns", "checkpoint_id", "checkpoint_map"}
CHECKPOINT_METADATA_KEEP = {"source", "step", "parents"}
DEBUG_TYPES = {"checkpoint", "task", "task_result"}
SECRET_CONFIGURABLE = {"openai_api_key": SECRET_CONFIG, "region_hint": SECRET_CONFIG}


def sdk_masked(payload, kind):
    """The test's own statement of what a kept debug payload is: the SDK's payload with only the keep-lists applied."""
    payload = json.loads(json.dumps(payload))

    def config(value):
        if isinstance(value, dict) and isinstance(value.get("configurable"), dict):
            value["configurable"] = {key: item for key, item in value["configurable"].items() if key in CONFIGURABLE_KEEP}
        return value
    if kind == "checkpoint":
        config(payload.get("config"))
        config(payload.get("parent_config"))
        payload["metadata"] = {key: item for key, item in payload["metadata"].items() if key in CHECKPOINT_METADATA_KEEP}
        for task in payload["tasks"]:
            config(task.get("state"))
    elif kind == "task":
        payload["metadata"] = {}
    return payload


UUID = __import__("re").compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def scrub(value):
    """Drops only what differs per run: timestamps and ids (every UUID is one, in a value or in a key such as a checkpoint_map's, and so is a checkpoint id's value)."""
    if isinstance(value, dict):
        return {UUID.sub("<id>", key): scrub(item) for key, item in value.items() if key != "timestamp"}
    if isinstance(value, list):
        return [scrub(item) for item in value]
    return UUID.sub("<id>", value) if isinstance(value, str) else value


async def sdk_stream(database, mode):
    """SDK only: the fixture graph's own stream for one mode, with the same configurable a bridge run is given."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    scope = {}
    exec(compile(SOURCE, "oracle_selected.py", "exec"), scope)  # noqa: S102 - this test's own fixture source
    rows = []
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = scope["agent"].copy(update={"checkpointer": saver})
        config = {"configurable": {"thread_id": "stable", **SECRET_CONFIGURABLE}}
        stream = graph.astream(INPUT, config=config, stream_mode=[mode], subgraphs=True, version="v1", durability="sync")
        try:
            async for namespace, got, value in stream:
                rows.append({"ns": names(namespace), "data": plain(value)})
        finally:
            await stream.aclose()
    return rows


def debug_rows(frames):
    return [{"ns": names(frame["ns"]), "data": frame["data"]} for frame in frames if frame.get("kind") == "native" and frame["mode"] == "debug"]


def debug_pair():
    """The SDK's tasks, checkpoints and debug streams, and one bridge run that asked for the native debug stream."""
    if "debug" not in _RUNS:
        with S.project(SOURCE, GRAPHS) as root:
            oracle = {mode: asyncio.run(sdk_stream(root / (mode + ".sqlite3"), mode)) for mode in ("tasks", "checkpoints", "debug")}
            with S.child(root) as runtime:
                status, frames = request(runtime, configurable=SECRET_CONFIGURABLE, native_modes=["debug"])
        _RUNS["debug"] = (oracle, status, frames)
    return _RUNS["debug"]


def bridge_parts(frames):
    """The native frames of one bridge run, per mode, in the oracle's form."""
    parts = {mode: [] for mode in MODES}
    for frame in frames:
        if frame.get("kind") != "native":
            continue
        data = frame["data"]
        if frame["mode"] == "messages":
            chunk, metadata = data
            data = message_row(chunk, frame["text"], metadata)
        parts[frame["mode"]].append({"ns": names(frame["ns"]), "data": data})
    return parts


FRAME_KINDS = {"message", "update", "custom", "native", "final", "error", "interrupt", "cancelled"}


def request(runtime, native=True, content=True, configurable=None, input=INPUT, native_modes=None, stream_modes=None):
    """POST a run and read every SSE frame to EOF: the shared harness reader, with `native` frames admitted."""
    body = {"runId": "stream-fidelity-" + secrets.token_hex(12), "entryId": "chosen", "threadId": "stable",
            "input": input, "previous": None, "history": [], "resume": None, "traceparent": "", "contentLane": content}
    if native:
        body["nativeStreams"] = True
    if configurable is not None:
        body["configurable"] = configurable
    if native_modes is not None:
        body["nativeStreamModes"] = native_modes
    if stream_modes is not None:
        body["streamModes"] = stream_modes
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/runs", json.dumps(body, allow_nan=False).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            return response.status, json.loads(response.read(1048577))
        if not response.getheader("Content-Type", "").startswith("text/event-stream"):
            raise AssertionError("not an event stream")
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
        if data or event is not None:
            raise AssertionError("truncated frame")
        return 200, frames
    finally:
        connection.close()


_RUNS = {}


def compared():
    """One oracle run and one bridge run of the fixture, shared by the cases that compare them."""
    if "pair" not in _RUNS:
        with S.project(SOURCE, GRAPHS) as root:
            oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
            with S.child(root) as runtime:
                status, frames = request(runtime)
        _RUNS["pair"] = (oracle, status, frames)
    return _RUNS["pair"]


def leaky():
    """One bridge run of the leaky-model graph, started with configurable values that must not be copied."""
    if "leaky" not in _RUNS:
        with S.project(LEAKY_SOURCE, GRAPHS) as root:
            with S.child(root) as runtime:
                _RUNS["leaky"] = request(runtime, configurable={"openai_api_key": SECRET_CONFIG, "region_hint": SECRET_CONFIG},
                                         input={"prompt": PROMPT, "draft": ""})
    return _RUNS["leaky"]


def cases():
    class StreamPayloadLimits(S.Assertions):
        def messages(self):
            status, frames = leaky()
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames)["kind"], "final")
            rows = [frame for frame in frames if frame.get("kind") == "native" and frame["mode"] == "messages"]
            self.assertTrue(rows)
            return frames, rows

        def test_logprobs_keep_values_and_token_text_but_never_bytes(self):
            # fi-security ruling row 7 (owner default-on safe form): the host replaces token text with the redacted lane's
            # slice; the child never sends `bytes`, which would rebuild the raw text.
            frames, rows = self.messages()
            encoded = json.dumps(frames)
            self.assertNotIn('"bytes"', encoded)
            for row in rows:
                self.assertLessEqual(set(row["data"][0].get("response_metadata", {})), KEPT_RESPONSE_METADATA)
            logprobs = [row["data"][0]["response_metadata"]["logprobs"] for row in rows if "logprobs" in row["data"][0].get("response_metadata", {})]
            self.assertEqual(logprobs, [{"content": [{"token": LOGPROB_TOKEN, "logprob": -0.1,
                                                      "top_logprobs": [{"token": LOGPROB_TOKEN, "logprob": -0.1}]}]}])
            self.assertIn("leaky-1", [row["data"][0].get("response_metadata", {}).get("model_name") for row in rows])

        def test_message_metadata_keeps_no_config_or_configurable_values(self):
            frames, rows = self.messages()
            self.assertNotIn(SECRET_CONFIG, json.dumps(frames))
            for row in rows:
                self.assertLessEqual(set(row["data"][1]), KEPT_METADATA)
                self.assertEqual(row["data"][1]["langgraph_node"], "draft")

        def test_kept_chunks_carry_tool_call_args_and_reasoning_for_the_host_to_redact(self):
            # fi-security ruling rows 1 and 3: the child sends these fields faithfully; the host redacts them across pieces
            # (lane-redaction.ts) before anything is stored or served, so no redaction is lost by sending them.
            frames, rows = self.messages()
            calls = [call for row in rows for call in row["data"][0]["tool_call_chunks"]]
            self.assertEqual(calls, [{"type": "tool_call_chunk", "id": "call-1", "name": "lookup", "index": 0, "args": '{"q": "' + TOOL_ARGS + '"}'}])
            self.assertIn({"reasoning_content": REASONING}, [row["data"][0].get("additional_kwargs") for row in rows])
            for row in rows:
                self.assertNotIn("lc_kwargs", row["data"][0])

    class StreamFidelity(S.Assertions):
        def pair(self):
            oracle, status, frames = compared()
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})
            return oracle["parts"], bridge_parts(frames)

        def test_values_frames_are_the_graph_channel_values(self):
            native, bridge = self.pair()
            self.assertTrue(native["values"])
            self.assertEqual(bridge["values"], native["values"])

        def test_updates_frames_are_each_node_own_update(self):
            native, bridge = self.pair()
            self.assertIn({"ns": [], "data": {"draft": {"draft": bridge["updates"][0]["data"]["draft"]["draft"]}}},
                          native["updates"])
            self.assertEqual(bridge["updates"], native["updates"])

        def test_messages_frames_are_the_chunk_and_its_langgraph_metadata(self):
            native, bridge = self.pair()
            self.assertEqual({row["data"]["metadata"]["langgraph_node"] for row in native["messages"]}, {"draft", "check"})
            self.assertEqual(bridge["messages"], native["messages"])

        def test_custom_frames_are_the_graph_own_data_with_its_namespace(self):
            native, bridge = self.pair()
            self.assertEqual(native["custom"], [{"ns": [], "data": {"stage": "draft"}},
                                                {"ns": ["review"], "data": {"stage": "check"}}])
            self.assertEqual(bridge["custom"], native["custom"])

        def test_subgraph_parts_carry_the_subgraph_namespace(self):
            native, bridge = self.pair()
            for mode in MODES:
                self.assertEqual([row["ns"] for row in bridge[mode]], [row["ns"] for row in native[mode]], mode)
                self.assertIn(["review"], [row["ns"] for row in bridge[mode]], mode)

        def test_registry_accepts_native_frames_and_refuses_malformed_ones(self):
            for frame in ({"kind": "native", "mode": "values", "ns": [], "data": {"a": 1}},
                          {"kind": "native", "mode": "updates", "ns": ["review:task"], "data": {"check": {}}},
                          {"kind": "native", "mode": "custom", "ns": [], "data": None},
                          {"kind": "native", "mode": "messages", "ns": [], "text": "t", "data": [{}, {}]}):
                self.assertEqual(S.REGISTRY.validate_frame(frame)[0], "native")
            for frame in ({"kind": "native", "mode": "tasks", "ns": [], "data": {}},
                          {"kind": "native", "mode": "values", "ns": ["review"], "data": {}},
                          {"kind": "native", "mode": "values", "ns": "review:task", "data": {}},
                          {"kind": "native", "mode": "values", "ns": []},
                          {"kind": "native", "mode": "values", "ns": [], "data": {}, "text": "x"},
                          {"kind": "native", "mode": "messages", "ns": [], "text": "t", "data": [{}]},
                          {"kind": "native", "mode": "messages", "ns": [], "data": [{}, {}]},
                          {"kind": "native", "mode": "values", "ns": [], "data": {}, "extra": 1}):
                with self.assertRaises((KeyError, TypeError, ValueError)):
                    S.REGISTRY.validate_frame(frame)

    class StreamFidelityControls(S.Assertions):
        def test_without_native_streams_the_frames_are_unchanged(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = request(runtime, native=False)
            self.assertEqual(status, 200)
            self.assertNotIn("native", [frame["kind"] for frame in frames])
            self.assertEqual([frame for frame in frames if frame["kind"] == "update"],
                             [{"kind": "update", "node": "draft", "data": {"event": "graph_update"}},
                              {"kind": "update", "node": frames_node(frames, "review.check"), "data": {"event": "graph_update"}},
                              {"kind": "update", "node": "review", "data": {"event": "graph_update"}}])
            self.assertEqual([frame for frame in frames if frame["kind"] == "custom"],
                             [{"kind": "custom", "name": "langgraph", "data": {"stage": "draft"}},
                              {"kind": "custom", "name": "langgraph", "data": {"stage": "check"}}])
            self.assertTrue([frame for frame in frames if frame["kind"] == "message"])

        def test_the_metadata_only_lane_sends_no_content_in_native_frames(self):
            # Replaces "sends no native frames": K4 (owner default-on, fi-security safe form) sends content-free shape instead
            # (test_langgraph_content_free.py has the sentinel proof); here: no text, and only the allowlisted fields.
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = request(runtime, native=True, content=False)
            self.assertEqual(status, 200)
            self.assertEqual([frame["kind"] for frame in frames if frame["kind"] == "message"], [])
            native = [frame for frame in frames if frame["kind"] == "native"]
            self.assertTrue(native)
            for frame in native:
                self.assertTrue(S.REGISTRY.content_free_native({key: value for key, value in frame.items() if key != "kind"}), frame)
            self.assertNotIn(PROMPT + ":check", json.dumps(native))
            self.assertEqual(self.terminal(frames)["kind"], "final")

    class StreamDebugFrames(S.Assertions):
        def pair(self):
            oracle, status, frames = debug_pair()
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames)["kind"], "final")
            return oracle, frames

        def test_debug_frames_equal_the_sdk_debug_stream_in_namespace_order_and_payload(self):
            oracle, frames = self.pair()
            expected = [{"ns": row["ns"], "data": {**row["data"], "payload": sdk_masked(row["data"]["payload"], row["data"]["type"])}}
                        for row in oracle["debug"]]
            got = debug_rows(frames)
            self.assertEqual(len(expected), 13)
            self.assertEqual(scrub(got), scrub(expected))
            self.assertIn(["review"], [row["ns"] for row in got])

        def test_tasks_and_checkpoints_payloads_are_the_debug_payloads_by_type(self):
            oracle, frames = self.pair()
            got = debug_rows(frames)
            tasks = [{"ns": row["ns"], "data": sdk_masked(row["data"]["payload"], "task" if "input" in row["data"]["payload"] else "task_result")}
                     for row in got if row["data"]["type"] in ("task", "task_result")]
            checkpoints = [{"ns": row["ns"], "data": sdk_masked(row["data"]["payload"], "checkpoint")} for row in got if row["data"]["type"] == "checkpoint"]
            expected_tasks = [{"ns": row["ns"], "data": sdk_masked(row["data"], "task" if "input" in row["data"] else "task_result")} for row in oracle["tasks"]]
            expected_checkpoints = [{"ns": row["ns"], "data": sdk_masked(row["data"], "checkpoint")} for row in oracle["checkpoints"]]
            self.assertEqual(scrub(tasks), scrub(expected_tasks))
            self.assertEqual(scrub(checkpoints), scrub(expected_checkpoints))

        def test_debug_frames_keep_no_configurable_or_config_metadata_values(self):
            _oracle, frames = self.pair()
            rows = debug_rows(frames)
            self.assertNotIn(SECRET_CONFIG, json.dumps(frames))
            for row in rows:
                payload, kind = row["data"]["payload"], row["data"]["type"]
                self.assertIn(kind, DEBUG_TYPES)
                self.assertEqual(set(row["data"]), {"type", "step", "timestamp", "payload"})
                if kind == "checkpoint":
                    for key in ("config", "parent_config"):
                        if isinstance(payload.get(key), dict):
                            self.assertLessEqual(set(payload[key]["configurable"]), CONFIGURABLE_KEEP)
                    self.assertLessEqual(set(payload["metadata"]), CHECKPOINT_METADATA_KEEP)
                    for task in payload["tasks"]:
                        self.assertLessEqual(set((task.get("state") or {}).get("configurable", {})), CONFIGURABLE_KEEP)
                if kind == "task":
                    self.assertEqual(payload["metadata"], {})
            self.assertTrue(any(row["data"]["type"] == "checkpoint" and row["data"]["payload"]["config"]["configurable"].get("thread_id") == "stable" for row in rows))

        def test_debug_frames_drop_every_config_key_but_configurable_sentinels_never_appear(self):
            # fi-security B0 (P2-1 on part A): config metadata, tags and run_name echoed by the SDK's own debug parts
            # (real parts from a real run, plus synthetic extra keys on every masked object) are never published.
            from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

            sentinels = ("SENTINEL-METADATA-8573", "SENTINEL-TAG-8573", "SENTINEL-NAME-8573", "SENTINEL-EXTRA-8573")

            async def real_parts(root):
                scope = {}
                exec(compile(SOURCE, "oracle_selected.py", "exec"), scope)  # noqa: S102 - this test's own fixture source
                parts = []
                async with AsyncSqliteSaver.from_conn_string(str(root / "sentinel.sqlite3")) as saver:
                    graph = scope["agent"].copy(update={"checkpointer": saver})
                    config = {"configurable": {"thread_id": "stable"}, "metadata": {"fisec_sentinel": sentinels[0]},
                              "tags": [sentinels[1]], "run_name": sentinels[2]}
                    stream = graph.astream(INPUT, config=config, stream_mode=["debug"], subgraphs=True, version="v1", durability="sync")
                    try:
                        async for namespace, _mode, value in stream:
                            parts.append((namespace, value))
                    finally:
                        await stream.aclose()
                return parts

            def tainted(config):
                return {**config, "metadata": {"x": sentinels[0]}, "tags": [sentinels[1]], "run_name": sentinels[2],
                        "callbacks": [sentinels[3]], "recursion_limit": 7}

            with S.project(SOURCE, GRAPHS) as root:
                parts = asyncio.run(real_parts(root))
            self.assertTrue(parts)
            frames = []
            for namespace, value in parts:
                value = json.loads(json.dumps(value, default=str))
                payload = value["payload"]
                if value["type"] == "checkpoint":
                    for key in ("config", "parent_config"):
                        if isinstance(payload.get(key), dict):
                            payload[key] = tainted(payload[key])
                    for task in payload.get("tasks") or []:
                        if isinstance(task.get("state"), dict):
                            task["state"] = tainted(task["state"])
                frame = S.ADAPTER._debug_native_frame(tuple(namespace), value)
                self.assertIsNotNone(frame)
                frames.append(frame)
                if value["type"] == "checkpoint":
                    for key in ("config", "parent_config"):
                        if isinstance(frame["data"]["payload"].get(key), dict):
                            self.assertEqual(set(frame["data"]["payload"][key]), {"configurable"})
                    for task in frame["data"]["payload"].get("tasks") or []:
                        if isinstance(task.get("state"), dict):
                            self.assertEqual(set(task["state"]), {"configurable"})
            dumped = json.dumps(frames)
            for sentinel in sentinels:
                self.assertNotIn(sentinel, dumped)

        def test_registry_accepts_debug_frames_and_still_refuses_bogus_modes(self):
            good = {"kind": "native", "mode": "debug", "ns": [], "data": {"type": "task", "step": 1, "timestamp": "t", "payload": {}}}
            try:
                accepted = S.REGISTRY.validate_frame(good)[0]
            except (KeyError, TypeError, ValueError):
                accepted = "refused"
            self.assertEqual(accepted, "native")
            for bad in ({**good, "mode": "tasks"}, {**good, "mode": "checkpoints"}, {**good, "mode": "events"},
                        {**good, "data": {}}, {**good, "data": {"type": "event", "payload": {}}},
                        {**good, "data": {"type": "task", "payload": []}}, {**good, "data": {"type": "task", "payload": {}, "extra": 1}},
                        {**good, "text": "x"}):
                with self.assertRaises((KeyError, TypeError, ValueError)):
                    S.REGISTRY.validate_frame(bad)

    class StreamDebugLeaks(S.Assertions):
        """fi-security B0b/B0c: a runtime-created subgraph's debug parts, with sentinels in configurable, metadata and tags."""
        SENTINELS = ("SENTINEL-METADATA-8573", "SENTINEL-TAG-8573", "SENTINEL-NAME-8573", SECRET_CONFIG)
        SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int
    steps: list

def inner_node(state):
    return {"steps": state["steps"] + ["inner"]}

async def host(state, config):
    builder = StateGraph(State)
    builder.add_node("inner", inner_node)
    builder.add_edge(START, "inner")
    builder.add_edge("inner", END)
    # Created at runtime, never declared: its namespace is not a declared subgraph. Sentinels ride its config.
    return await builder.compile().ainvoke(state, {**config, "metadata": {"fisec_sentinel": "SENTINEL-METADATA-8573"},
                                                   "tags": ["SENTINEL-TAG-8573"], "run_name": "SENTINEL-NAME-8573"})

builder = StateGraph(State)
builder.add_node("host", host)
builder.add_edge(START, "host")
builder.add_edge("host", END)
agent = builder.compile()
'''

        def start(self, **options):
            with S.project(self.SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = request(runtime, configurable={"region_hint": SECRET_CONFIG}, input={"total": 1, "steps": []}, **options)
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames)["kind"], "final")
            return frames

        def no_sentinel(self, frames):
            dumped = json.dumps(frames)
            for sentinel in self.SENTINELS:
                self.assertNotIn(sentinel, dumped)

        def test_native_debug_without_stream_modes_debug_sends_no_legacy_graph_debug_and_no_sentinel(self):
            frames = self.start(native_modes=["debug"])
            self.assertEqual([frame for frame in frames if frame["kind"] == "update" and frame["data"].get("event") in ("graph_debug", "graph_task")], [])
            self.assertTrue([frame for frame in frames if frame["kind"] == "native" and frame["mode"] == "debug"])
            self.no_sentinel(frames)

        def test_native_debug_with_stream_modes_debug_masks_the_legacy_graph_debug_payload_too(self):
            frames = self.start(native_modes=["debug"], stream_modes=["debug"])
            legacy = [frame for frame in frames if frame["kind"] == "update" and frame["data"].get("event") == "graph_debug"]
            self.assertTrue(legacy)
            for frame in legacy:
                payload = frame["data"]["payload"]
                self.assertEqual(set(payload), {"type", "step", "timestamp", "payload"})
                for config in (payload["payload"].get("config"), payload["payload"].get("parent_config")):
                    if isinstance(config, dict):
                        self.assertEqual(set(config), {"configurable"})
                        self.assertLessEqual(set(config["configurable"]), CONFIGURABLE_KEEP)
                if payload["type"] == "task":
                    self.assertEqual(payload["payload"]["metadata"], {})
            self.no_sentinel(frames)

        def test_stream_modes_debug_alone_is_masked_as_well(self):
            frames = self.start(stream_modes=["debug"])
            self.assertTrue([frame for frame in frames if frame["kind"] == "update" and frame["data"].get("event") == "graph_debug"])
            self.no_sentinel(frames)

    class StreamDebugControls(S.Assertions):
        def test_debug_checkpoint_metadata_goes_through_the_allowed_metadata_policy(self):
            # X1 (fi-security P3): a non-allowlisted metadata key (and a wrong-typed allowed one) is absent from a debug part,
            # native or masked legacy, because _masked_debug_part uses metadata_policy.allowed_metadata like ThreadState rows.
            from omega_bridge.metadata_policy import allowed_metadata
            metadata = {"source": "loop", "step": 3, "parents": {"": "p1"}, "run_id": "caller-run", "thread_id": "t",
                        "secret_key": SECRET_CONFIG, "writes": {"node": 1}}
            part = {"type": "checkpoint", "step": 3, "timestamp": "2026-01-01T00:00:00+00:00",
                    "payload": {"config": {"configurable": {"thread_id": "t"}}, "parent_config": None, "values": {},
                                "metadata": metadata, "next": [], "tasks": []}}
            masked = S.ADAPTER._masked_debug_part(part)
            self.assertEqual(masked["payload"]["metadata"], allowed_metadata(metadata))
            self.assertEqual(set(masked["payload"]["metadata"]), {"source", "step", "parents"})
            self.assertNotIn(SECRET_CONFIG, json.dumps(masked))
            odd = S.ADAPTER._masked_debug_part({**part, "payload": {**part["payload"], "metadata": {"source": "bogus", "step": "3"}}})
            self.assertEqual(odd["payload"]["metadata"], {})

        def test_describe_advertises_the_native_stream_modes_capability_for_langgraph_entries(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, description = runtime.get("describe")
            self.assertEqual(status, 200)
            self.assertEqual([entry.get("nativeStreamModes") for entry in description["entries"]], ["debug-v1"])

        def test_native_streams_without_the_new_request_key_send_no_debug_frames(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = request(runtime)
                    asked, asked_frames = request(runtime, native_modes=[])
            self.assertEqual((status, asked), (200, 200))
            self.assertEqual([frame for frame in frames if frame.get("mode") == "debug"], [])
            self.assertEqual([frame for frame in asked_frames if frame.get("mode") == "debug"], [])
            self.assertEqual(len(frames), len(asked_frames))

        def test_the_native_debug_request_key_is_refused_unless_it_is_exactly_debug_with_native_streams(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    for modes in (["tasks"], ["debug", "events"], "debug", [1]):
                        status, _ = request(runtime, native_modes=modes)
                        self.assertEqual(status, 400, repr(modes))
                    status, _ = request(runtime, native=False, native_modes=["debug"])
                    self.assertEqual(status, 400)

        def test_the_metadata_only_lane_sends_debug_as_shape_only_when_asked(self):
            # Replaces "sends no debug frames": the metadata-only lane gets ids, node names, steps and statuses only.
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    status, frames = request(runtime, content=False, native_modes=["debug"])
            self.assertEqual(status, 200)
            debug = [frame for frame in frames if frame.get("kind") == "native" and frame["mode"] == "debug"]
            self.assertTrue(debug)
            for frame in debug:
                self.assertTrue(S.REGISTRY.content_free_native({key: value for key, value in frame.items() if key != "kind"}), frame)

    return StreamFidelity, StreamFidelityControls, StreamPayloadLimits, StreamDebugFrames, StreamDebugLeaks, StreamDebugControls


def frames_node(frames, prefix):
    """The bridge's namespaced node id for a subgraph node (a readable path plus a task-specific digest)."""
    found = [frame["node"] for frame in frames if frame["kind"] == "update" and frame["node"].startswith(prefix + ".")]
    return found[0] if len(found) == 1 else prefix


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
    spec = importlib.util.spec_from_file_location("_stream_fidelity_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls, limits, debug, leaks, debug_controls = cases()
    classes = (red, limits, debug, leaks) if args.suite == "red" else (controls, debug_controls) if args.suite == "controls" else (controls, debug_controls, red, limits, debug, leaks)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    workspace = Path(__file__).resolve().parents[3] / ".omega" / "langgraph-stream-fidelity"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    if S.digest(Path(args.fixture) / "model_standin.py") != MODEL_SHA256:
                        raise RuntimeError("model_standin_binding_failed")
                    bindings, versions = S.preflight(args)
                    if versions["aiosqlite"] != "0.22.1":
                        raise RuntimeError("aiosqlite_binding_failed")
                    with S.project() as root:
                        oracle = asyncio.run(native_oracle(root / "native-preflight.sqlite3"))
                    if (not all(oracle["parts"][mode] for mode in MODES)
                            or oracle["output"]["draft"] == "" or oracle["output"]["review"] == ""):
                        raise RuntimeError("native_stream_modes_unavailable")
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
        finally:
            tempfile.tempdir = old_tempdir
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-stream-fidelity-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "model_standin_sha256": MODEL_SHA256,
              "scope": "deterministic stand-in, native SDK oracle and real Python child HTTP; no live provider or Studio claim",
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
        print("SETUP_ERROR stream_fidelity_fixture", flush=True)
        raise SystemExit(2)
