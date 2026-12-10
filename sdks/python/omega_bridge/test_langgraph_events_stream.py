"""Task1926 RED harness: native v2 events through the real installed Python child.

Deterministic model stand-in and real tool only; no provider/network evidence.
Uses the selection suite's pinned child, transport, preflight and result helpers.
Run with Python -I -B and the same explicit installed-product SHA256 arguments as
 test_langgraph_durability_streams.py. Workspaces are cleaned under .omega/.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import sys
import tempfile
from typing import TypedDict

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
MODEL_SHA256 = "1baf018eac98b6e0176c7a03688b09cba6250003b043956e191675b703b5137e"
LIMIT = 8 * 1024 * 1024
# Documented langgraph.events frame cap (ensure_ascii JSON), below the transport guard.
CAP = LIMIT - 1024
INPUT = {"prompt": "events-private-prompt", "large": "",
         "record": {"id": "241f9f92-d317-4f85-892f-6736010d0f19",
                    "timestamp": "application timestamp", "ts": "application ts"}}
IDENTITY = {"event", "name", "run_id", "parent_ids", "tags"}
# contentLane false: graph-chosen name/tags are labels, not protocol identity.
PROTOCOL = {"event", "run_id", "parent_ids"}
S = None
MODEL_SOURCE = ""
SOURCE = '''from pathlib import Path
from typing import TypedDict
from langchain_core.callbacks.manager import adispatch_custom_event
from langchain_core.messages import HumanMessage
from langchain_core.tools import tool
from langgraph.config import get_stream_writer
from langgraph.graph import StateGraph, START, END
from model_standin import install_model_seam

class State(TypedDict):
    prompt: str
    large: str
    record: dict
    reply: str
    result: int

Model = install_model_seam()
model = Model(cache=False, verbose=False, callbacks=[])

def count(name):
    with Path(__file__).with_name("calls.txt").open("a") as sink:
        sink.write(name + "\\n")

@tool
async def fixture_tool(value: int) -> int:
    """Increment a deterministic integer."""
    count("fixture_tool")
    return value + 1

async def model_node(state, config):
    count("model_node")
    chunks = [chunk.content async for chunk in model.astream(
        [HumanMessage(content=state["prompt"])],
        config={**config, "run_name": "fixture-chat", "tags": ["fixture-model"]})]
    return {"reply": "".join(chunks)}

async def tool_node(state, config):
    count("tool_node")
    result = await fixture_tool.ainvoke({"value": 6},
        config={**config, "tags": ["fixture-tool"]})
    get_stream_writer()({"marker": "legacy-custom"})
    payload = {"reply": state["reply"], "secret": "event-private-data"}
    if state["large"]:
        payload = {"blob": "x" * (8 * 1024 * 1024 - 1100) if state["large"] == "ascii"
                   else "\\u754c" * (2 * 1024 * 1024)}
    await adispatch_custom_event("fixture-note", payload, config=config)
    return {"result": result}

builder = StateGraph(State)
builder.add_node("model_node", model_node)
builder.add_node("tool_node", tool_node)
builder.add_edge(START, "model_node")
builder.add_edge("model_node", "tool_node")
builder.add_edge("tool_node", END)
agent = builder.compile()
'''


class OracleState(TypedDict):
    prompt: str
    large: str
    record: dict
    reply: str
    result: int


def body(thread="stable", **options):
    return {"runId": "events-" + thread + "-" + secrets.token_hex(6), "entryId": "chosen", "threadId": thread,
            "input": INPUT, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True, "durability": "sync", **options}


@contextlib.contextmanager
def project(source=None):
    # S.project owns child project cleanup; additionally isolate the copied seam.
    previous = sys.modules.pop("model_standin", None)
    try:
        with S.project(SOURCE if source is None else source, {"chosen": "./selected.py:agent"},
                       extras={"model_standin.py": MODEL_SOURCE}) as root:
            yield root
    finally:
        sys.modules.pop("model_standin", None)
        if previous is not None:
            sys.modules["model_standin"] = previous


def json_data(value):
    """Native SDK messages become JSON, independently of the adapter serializer."""
    return json.loads(json.dumps(value, default=lambda obj: obj.model_dump(mode="json"),
                                 allow_nan=False))


async def saved_output(path, thread="stable", native=False):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    opened = P.saver(path) if P.is_pg() and not native else AsyncSqliteSaver.from_conn_string(str(path))
    async with opened as saver:
        saved = await saver.aget_tuple({"configurable": {"thread_id": thread}})
        if saved is None:
            raise AssertionError("terminal_checkpoint_missing")
        values = saved.checkpoint["channel_values"]
        return {key: values[key] for key in OracleState.__annotations__}


async def native_oracle(path, input_value):
    """Separate graph and SQLite saver; never imports selected or calls the adapter."""
    from langchain_core.callbacks.manager import adispatch_custom_event
    from langchain_core.messages import HumanMessage
    from langchain_core.tools import tool
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.config import get_stream_writer
    from langgraph.graph import StateGraph, START, END

    calls = []
    model = S.CONTEXT.model_type(cache=False, verbose=False, callbacks=[])

    @tool
    async def fixture_tool(value: int) -> int:
        """Increment a deterministic integer."""
        calls.append("fixture_tool")
        return value + 1

    async def model_node(state, config):
        calls.append("model_node")
        reply = ""
        async for chunk in model.astream([HumanMessage(content=state["prompt"])],
                config={**config, "run_name": "fixture-chat", "tags": ["fixture-model"]}):
            reply += chunk.content
        return {"reply": reply}

    async def tool_node(state, config):
        calls.append("tool_node")
        result = await fixture_tool.ainvoke({"value": 6},
            config={**config, "tags": ["fixture-tool"]})
        get_stream_writer()({"marker": "legacy-custom"})
        payload = {"reply": state["reply"], "secret": "event-private-data"}
        if state["large"] == "ascii":
            # Data JSON is CAP - 64 bytes: it fits the cap alone; the identity/envelope
            # overhead pushes the frame past CAP while staying below the LIMIT guard.
            payload = {"blob": "x" * (LIMIT - 1100)}
        elif state["large"] == "unicode":
            payload = {"blob": "界" * (LIMIT // 4)}
        await adispatch_custom_event("fixture-note", payload, config=config)
        return {"result": result}

    async with AsyncSqliteSaver.from_conn_string(str(path)) as saver:
        graph = StateGraph(OracleState)
        graph.add_node("model_node", model_node)
        graph.add_node("tool_node", tool_node)
        graph.add_edge(START, "model_node")
        graph.add_edge("model_node", "tool_node")
        graph.add_edge("tool_node", END)
        events = [json_data(event) async for event in graph.compile(checkpointer=saver).astream_events(
            input_value, {"configurable": {"thread_id": "stable"}}, version="v2",
            stream_mode=["messages", "updates", "values", "custom"],
            subgraphs=True, durability="sync")]
    return events, await saved_output(path, native=True), calls


def event_frames(frames):
    return [frame for frame in frames
            if frame.get("kind") == "custom" and frame.get("name") == "langgraph.events"]


def ordinary_frames(frames):
    return [frame for frame in frames
            if not (frame.get("kind") == "custom" and frame.get("name") == "langgraph.events")]


UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")


def stable_task(task):
    if isinstance(task, dict) and isinstance(task.get("id"), str) and UUID.fullmatch(task["id"]):
        return {**task, "id": "<task_id>"}
    return task


def stable_checkpoint(payload, thread):
    checkpoint = payload.copy()
    for key in ("config", "parent_config"):
        config = checkpoint.get(key)
        if isinstance(config, dict) and isinstance(config.get("configurable"), dict):
            settings = config["configurable"].copy()
            if settings.get("thread_id") == thread:
                settings["thread_id"] = "<thread_id>"
            if isinstance(settings.get("checkpoint_id"), str) and UUID.fullmatch(settings["checkpoint_id"]):
                settings["checkpoint_id"] = "<checkpoint_id>"
            checkpoint[key] = {**config, "configurable": settings}
    if isinstance(checkpoint.get("tasks"), list):
        checkpoint["tasks"] = [stable_task(task) for task in checkpoint["tasks"]]
    return checkpoint


def stable_legacy(frames, thread):
    # Only run-specific values at the known debug/tasks envelope paths vary between
    # the events run and its control; every other frame and key compares verbatim.
    stable = []
    for frame in frames:
        data = frame.get("data")
        if frame.get("kind") == "update" and isinstance(data, dict) and isinstance(data.get("payload"), dict):
            payload = data["payload"]
            if data.get("event") == "graph_task":
                frame = {**frame, "data": {**data, "payload": stable_task(payload)}}
            elif (data.get("event") == "graph_debug" and payload.get("type") in ("checkpoint", "task", "task_result")
                  and isinstance(payload.get("payload"), dict)):
                detail = payload["payload"]
                detail = stable_checkpoint(detail, thread) if payload["type"] == "checkpoint" else stable_task(detail)
                envelope = {**payload, "payload": detail}
                if isinstance(envelope.get("timestamp"), str):
                    envelope["timestamp"] = "<time>"
                frame = {**frame, "data": {**data, "payload": envelope}}
        stable.append(frame)
    return stable


def stable_payload(event):
    # In this fixture the only generated message id in start/end data is the
    # returned AIMessageChunk's id. Never walk user input, output or metadata.
    data = event["data"]
    if event["event"] == "on_chat_model_end" and isinstance(data, dict):
        output = data.get("output")
        if (isinstance(output, dict) and output.get("type") == "AIMessageChunk"
                and output.get("id") == "lc_run--" + event["run_id"]):
            return {**data, "output": {**output, "id": "lc_run--<run>"}}
    return data


def cases():
    class Checks(S.Assertions):
        def run_child(self, runtime, **options):
            try:
                status, frames = runtime.request("POST", "runs", body(**options))
            except S.HARNESS.ProductFailure:
                self.fail("child_stream_protocol_or_size_guard_violation")
            self.assertEqual(status, 200)  # RED on base: events is not an allowed mode.
            self.terminal(frames)
            for frame in frames:
                S.REGISTRY.validate_frame(frame)
            return frames

        def identities(self, events, labels=True):
            ids, rows = {}, []
            for event in events:
                self.assertTrue((IDENTITY if labels else PROTOCOL) <= event.keys())
                run_id, parents = event["run_id"], event["parent_ids"]
                self.assertIsInstance(run_id, str)
                self.assertTrue(run_id)
                self.assertIsInstance(parents, list)
                self.assertNotIn(run_id, parents)
                self.assertEqual(len(parents), len(set(parents)))
                self.assertTrue(all(parent in ids for parent in parents))
                ids.setdefault(run_id, len(ids))
                if not labels:
                    rows.append((event["event"], ids[run_id], [ids[parent] for parent in parents]))
                    continue
                self.assertIsInstance(event["tags"], list)
                self.assertTrue(all(isinstance(tag, str) for tag in event["tags"]))
                rows.append((event["event"], event["name"], ids[run_id],
                             [ids[parent] for parent in parents], event["tags"]))
            return rows

        def compare_events(self, frames, native, labels=True):
            extra = event_frames(frames)
            self.assertTrue(extra)
            for frame in extra:
                self.assertEqual(set(frame), {"kind", "name", "data"})
                self.assertLessEqual(len(json.dumps(frame, ensure_ascii=True, allow_nan=False).encode()), CAP)
            actual = [frame["data"] for frame in extra]
            # Exact native order, not a set, subsequence, or a fabricated event subset.
            key = (lambda e: (e["event"], e["name"])) if labels else (lambda e: e["event"])
            self.assertEqual([key(e) for e in actual], [key(e) for e in native])
            self.assertEqual(self.identities(actual, labels), self.identities(native, labels))
            return actual

        def persisted_once(self, root, frames, expected):
            self.assertEqual((root / "calls.txt").read_text().splitlines(),
                             ["model_node", "tool_node", "fixture_tool"])
            path = root.joinpath(".data", *S.REGISTRY.state_parts(body()), "checkpoints.sqlite3")
            self.assertTrue(P.target(path) is not None if P.is_pg() else path.is_file())
            self.assertEqual(asyncio.run(saved_output(path)), expected)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": expected})

        def oversized(self, size):
            input_value = {**INPUT, "large": size}
            with project() as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, input=input_value, streamModes=["events"])
                native, expected, _ = asyncio.run(native_oracle(root / "oracle.sqlite3", input_value))
                actual = self.compare_events(frames, native)
                truncated = 0
                for observed, event in zip(actual, native):
                    envelope = {"kind": "custom", "name": "langgraph.events",
                                "data": {key: event[key] for key in (*IDENTITY, "data")}}
                    encoded = json.dumps(envelope, ensure_ascii=True).encode()
                    if len(encoded) > CAP:
                        truncated += 1
                        self.assertEqual(event["name"], "fixture-note")
                        self.assertIsNone(observed["data"])
                        self.assertIs(observed.get("dataTruncated"), True)
                        self.assertNotIn("dataRedacted", observed)
                        self.assertEqual(set(observed), IDENTITY | {"data", "dataTruncated"})
                        if size == "unicode":
                            self.assertLess(len(json.dumps(envelope, ensure_ascii=False).encode()), CAP)
                        else:
                            # Only the production cap, not the transport guard, truncates it.
                            self.assertLess(len(json.dumps(event["data"]).encode()), CAP)
                            self.assertLess(len(encoded), LIMIT)
                    else:
                        self.assertNotIn("dataTruncated", observed)
                self.assertEqual(truncated, 1)
                self.persisted_once(root, frames, expected)

    class EventsStream(Checks):
        def test_parent_callback_run_preserves_ordinary_stream_and_final(self):
            source = SOURCE + '''
from uuid import UUID
from langchain_core.callbacks.manager import AsyncCallbackManager
agent = agent.with_config(callbacks=AsyncCallbackManager([], parent_run_id=UUID("00000000-0000-0000-0000-000000000123")))
'''
            with project(source) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, streamModes=["events"])
                self.assertTrue(event_frames(frames))
                self.assertEqual(event_frames(frames)[0]["data"]["parent_ids"],
                                 ["00000000-0000-0000-0000-000000000123"])
                control = self.run_child(runtime, thread="control")
                self.assertEqual(ordinary_frames(frames), control)

        def test_deep_callback_data_is_explicitly_unavailable_not_run_failure(self):
            source = SOURCE.replace('    await adispatch_custom_event',
                '    payload = []\n    for _ in range(10000):\n        payload = [payload]\n    await adispatch_custom_event')
            with project(source) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, streamModes=["events"])
                note = [f["data"] for f in event_frames(frames) if f["data"]["name"] == "fixture-note"]
                self.assertEqual(len(note), 1)
                self.assertIsNone(note[0]["data"])
                self.assertIs(note[0].get("dataUnavailable"), True)
                self.assertEqual(self.terminal(frames)["output"]["result"], 7)

        def test_frame_encoding_failure_marks_data_unavailable_not_run_failure(self):
            # Fault injection in the child, not a natural payload: converted data is
            # already strict JSON, so only the frame encode (two more nesting levels
            # at the recursion boundary) can still fail. Identity is left encodable.
            source = SOURCE + '''
import json as _json
_dumps = _json.dumps

def _frame_fault(value, *args, **kwargs):
    data = value.get("data") if isinstance(value, dict) and value.get("name") == "langgraph.events" else None
    if isinstance(data, dict) and data.get("name") == "fixture-note" and data.get("data") is not None:
        raise RecursionError("injected langgraph.events frame encoding failure")
    return _dumps(value, *args, **kwargs)

_json.dumps = _frame_fault
'''
            with project(source) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, streamModes=["events"])
                events = [f["data"] for f in event_frames(frames)]
                note = [e for e in events if e["name"] == "fixture-note"]
                self.assertEqual(len(note), 1)
                self.assertIsNone(note[0]["data"])
                self.assertIs(note[0].get("dataUnavailable"), True)
                self.assertNotIn("dataTruncated", note[0])
                # Only the failing event loses data; the run continues to final.
                self.assertEqual([e["data"]["output"] for e in events if e["event"] == "on_tool_end"], [7])
                self.assertEqual(self.terminal(frames)["output"]["result"], 7)

        def test_content_lane_false_omits_graph_chosen_labels_carrying_input(self):
            source = SOURCE + '''
from langchain_core.runnables import RunnableLambda

async def labelled_node(state, config):
    label = state["prompt"]
    await RunnableLambda(lambda value: value + 1).ainvoke(
        6, config={**config, "run_name": "run-" + label, "tags": ["tag-" + label]})
    await adispatch_custom_event("note-" + label, {"n": 1}, config=config)
    return {"result": 7}

builder = StateGraph(State)
builder.add_node("labelled_node", labelled_node)
builder.add_edge(START, "labelled_node")
builder.add_edge("labelled_node", END)
agent = builder.compile()
'''
            prompt = INPUT["prompt"]
            with project(source) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                # Fixture control: with the content lane on, these labels carry input.
                shown = [f["data"] for f in event_frames(
                    self.run_child(runtime, thread="shown", streamModes=["events"]))]
                self.assertIn("run-" + prompt, [e["name"] for e in shown])
                self.assertIn("note-" + prompt, [e["name"] for e in shown])
                self.assertTrue(any("tag-" + prompt in e["tags"] for e in shown))
                frames = self.run_child(runtime, contentLane=False, streamModes=["events"])
                events = event_frames(frames)
                self.assertEqual(len(events), len(shown))
                for frame in events:
                    self.assertEqual(set(frame["data"]), PROTOCOL | {"data", "dataRedacted"})
                # Only the events lane is checked; final state carries input by design.
                self.assertNotIn(prompt, json.dumps(events))
                self.assertEqual(self.terminal(frames)["output"]["result"], 7)

        def test_events_match_native_v2_model_tool_sequence_ids_parents_tags(self):
            with project() as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, streamModes=["events"])
                native, expected, _ = asyncio.run(native_oracle(root / "oracle.sqlite3", INPUT))
                actual = self.compare_events(frames, native)
                for event in actual:
                    self.assertEqual(set(event), IDENTITY | {"data"})
                # Start/end payloads match native event by event, not just order/ids.
                ends = {"on_chain_start", "on_chain_end", "on_chat_model_start",
                        "on_chat_model_end", "on_tool_start", "on_tool_end"}
                pairs = [(observed, event) for observed, event in zip(actual, native) if event["event"] in ends]
                self.assertEqual({event["event"] for _, event in pairs}, ends)
                for observed, event in pairs:
                    self.assertEqual(stable_payload(observed), stable_payload(event))
                chunks = [e["data"]["chunk"]["content"] for e in actual
                          if e["event"] == "on_chat_model_stream"]
                self.assertGreaterEqual(len(chunks), 2)
                self.assertEqual("".join(chunks), expected["reply"])
                tool_events = [e for e in actual if e["event"] in {"on_tool_start", "on_tool_end"}]
                self.assertEqual([e["event"] for e in tool_events], ["on_tool_start", "on_tool_end"])
                self.assertEqual(tool_events[0]["data"]["input"], {"value": 6})
                self.assertEqual(tool_events[1]["data"]["output"], 7)
                note = [e for e in actual if e["event"] == "on_custom_event" and e["name"] == "fixture-note"]
                self.assertEqual([e["data"] for e in note],
                                 [{"reply": expected["reply"], "secret": "event-private-data"}])
                self.persisted_once(root, frames, expected)

        def test_content_lane_false_redacts_all_native_data_but_preserves_final(self):
            with project() as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, contentLane=False, streamModes=["events"])
                native, expected, _ = asyncio.run(native_oracle(root / "oracle.sqlite3", INPUT))
                actual = self.compare_events(frames, native, labels=False)
                for event in actual:
                    self.assertIsNone(event.get("data"))
                    self.assertIs(event.get("dataRedacted"), True)
                    # Free-form graph labels (name/tags) are content, not identity.
                    self.assertEqual(set(event), PROTOCOL | {"data", "dataRedacted"})
                encoded = json.dumps(event_frames(frames))
                for private in (INPUT["prompt"], expected["reply"], "event-private-data"):
                    self.assertNotIn(private, encoded)
                self.assertFalse(any(frame["kind"] == "message" for frame in frames))
                self.persisted_once(root, frames, expected)
                control = self.run_child(runtime, thread="control", contentLane=False)
                self.assertEqual(ordinary_frames(frames), control)

        def test_oversized_event_data_truncated_without_dropping_identity(self):
            self.oversized("ascii")

        def test_unicode_ensure_ascii_overhead_counts_toward_event_frame_cap(self):
            self.oversized("unicode")

        def test_events_execute_nodes_once_and_persist_terminal_output(self):
            with project() as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                frames = self.run_child(runtime, streamModes=["events"])
                _, expected, calls = asyncio.run(native_oracle(root / "oracle.sqlite3", INPUT))
                self.assertEqual(calls, ["model_node", "tool_node", "fixture_tool"])
                self.assertTrue(event_frames(frames))
                self.persisted_once(root, frames, expected)

        def test_removing_events_keeps_default_and_existing_stream_modes_unchanged(self):
            for modes in ([], ["debug"], ["tasks"], ["debug", "tasks"]):
                with project() as root, S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    # One run id for both runs (on different threads): the SDK now reads it from the configurable and
                    # writes it into the frames, so the comparison stays verbatim.
                    run_id = "events-run-" + secrets.token_hex(6)
                    frames = self.run_child(runtime, streamModes=["events", *modes], runId=run_id)
                    self.assertTrue(event_frames(frames))
                    calls = (root / "calls.txt").read_text().splitlines()
                    self.assertEqual(calls, ["model_node", "tool_node", "fixture_tool"])  # one execution
                    # Control follows event run in the same child: no option leakage.
                    control = self.run_child(runtime, thread="control", streamModes=modes, runId=run_id)
                    self.assertFalse(event_frames(control))
                    self.assertEqual((root / "calls.txt").read_text().splitlines(), calls * 2)
                    # Each requested diagnostic mode is present (and absent unless requested)
                    # on both sides before comparing, so dropping it everywhere cannot pass.
                    for mode, name in (("debug", "graph_debug"), ("tasks", "graph_task")):
                        for observed in (frames, control):
                            seen = [f for f in observed if f["kind"] == "update"
                                    and isinstance(f.get("data"), dict) and f["data"].get("event") == name]
                            self.assertEqual(bool(seen), mode in modes)
                    if modes:
                        self.assertEqual(stable_legacy(ordinary_frames(frames), "stable"),
                                         stable_legacy(control, "control"))
                    else:
                        self.assertEqual(ordinary_frames(frames), control)

    class EventsControls(Checks):
        def test_parity_oracles_keep_application_data_verbatim(self):
            record = INPUT["record"]
            event = {"event": "on_chain_start", "run_id": record["id"], "data": {"input": record}}
            self.assertEqual(stable_payload(event), event["data"])

            def debug(kind, detail):
                return {"kind": "update", "data": {"event": "graph_debug", "payload": {
                    "type": kind, "timestamp": "now", "payload": detail}}}

            metadata = {"thread_id": "stable", "checkpoint_id": record["id"]}
            for kind, detail in (("checkpoint", {"values": record, "config": {"metadata": metadata}}),
                                 ("task_result", {"result": record}), ("unknown", record)):
                frame = debug(kind, detail)
                normalized, = stable_legacy([frame], "stable")
                self.assertEqual(normalized["data"]["payload"]["payload"], detail)
                if kind == "unknown":
                    self.assertEqual(normalized, frame)

        def test_no_events_omitted_and_empty_modes_keep_legacy_frames(self):
            with project() as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                omitted = self.run_child(runtime)
                empty = self.run_child(runtime, thread="empty", streamModes=[])
                self.assertEqual(omitted, empty)
                self.assertFalse(event_frames(omitted))
                self.assertEqual([f["node"] for f in omitted if f["kind"] == "update"],
                                 ["model_node", "tool_node"])
                self.assertEqual([f for f in omitted if f["kind"] == "custom"],
                                 [{"kind": "custom", "name": "langgraph", "data": {"marker": "legacy-custom"}}])
                _, expected, _ = asyncio.run(native_oracle(root / "oracle.sqlite3", INPUT))
                self.assertEqual(self.terminal(omitted)["output"], expected)
                self.assertEqual("".join(f["text"] for f in omitted if f["kind"] == "message"),
                                 expected["reply"])

    return EventsStream, EventsControls


def main():
    global S, MODEL_SOURCE
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_events_stream_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    scratch = Path(__file__).resolve().parents[3] / ".omega" / "task1926-events"
    scratch.mkdir(parents=True, exist_ok=True)
    previous_tempdir = tempfile.tempdir
    try:
        with tempfile.TemporaryDirectory(dir=scratch) as directory, open(os.devnull, "w") as sink, \
                contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            tempfile.tempdir = directory
            try:
                bindings, versions = S.preflight(args)
                if versions["aiosqlite"] != "0.22.1":
                    raise RuntimeError("aiosqlite_binding_failed")
                seam = Path(args.fixture) / "model_standin.py"
                if S.digest(seam) != MODEL_SHA256:
                    raise RuntimeError("model_fixture_binding_failed")
                MODEL_SOURCE = seam.read_text(encoding="utf-8")
                with project() as root:
                    native, output, calls = asyncio.run(native_oracle(root / "oracle.sqlite3", INPUT))
                    required = {"on_chain_start", "on_chain_end", "on_chat_model_start", "on_chat_model_stream",
                                "on_chat_model_end", "on_tool_start", "on_tool_end", "on_custom_event"}
                    if not required <= {e["event"] for e in native} or output != {
                            **INPUT, "reply": S.CONTEXT.seam.expected_reply(INPUT["prompt"], 1), "result": 7}:
                        raise RuntimeError("native_events_oracle_unavailable")
                    if calls != ["model_node", "tool_node", "fixture_tool"]:
                        raise RuntimeError("native_execution_count_mismatch")
            except Exception:
                for cls, name in selected:
                    result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
            else:
                for cls, name in selected:
                    cls(name).run(result)
    finally:
        tempfile.tempdir = previous_tempdir
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-events-stream-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "model_fixture_sha256": MODEL_SHA256,
              "scope": "installed Python child; deterministic real SDK/model stand-in; no live-provider or Studio claim",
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
        print("SETUP_ERROR events_stream_fixture", flush=True)
        raise SystemExit(2)
