"""Tool-call content of LangGraph `messages` parts from a Python bridge entry, against a native oracle.

Native LangGraph `astream(stream_mode="messages")` yields `(chunk, metadata)` where the chunk is the whole message:
`tool_call_chunks[].args`, `additional_kwargs`, list `content` with non-text blocks, and the ToolMessage
`tool_call_id` / `status` / `artifact`. The bridge's `native` messages frame (adapters/langgraph.py `_native_frame`)
drops them before fi-security's ruling (rows 1-6 ON, 3 and 7 in the owner default-on safe form); each parity case below failed
then and passes with the fix, and the split-secret guard passes before and after. The child sends these fields faithfully
(the host tiers and redacts them: events.ts storedPiece, lane-redaction.ts); this file pins only the fields the task's
tiering table lists, compared with the native oracle.

Run (needs `OMEGA_CLOUD_PROCESS_TESTS=1`, real Python 3.12.3, the pinned LangGraph; same arguments as
test_langgraph_stream_fidelity.py, whose harness this file reuses without editing it).
Deterministic stand-in model, native SDK oracle and real Python child HTTP only; no live provider or Studio claim.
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
import sys
import tempfile

HERE = Path(__file__).resolve().parent
SECRET = "QF4X-abcd1234efgh5678"
ARG_HALVES = ('{"q": "QF4X-abcd1234', 'efgh5678"}')
REASONING = "REASONING-8Y9U"
THINKING = "THINKING-3K4L"
ARTIFACT = {"rows": ["ARTIFACT-2M3N"]}
CALL_ID = "call-1"
GRAPHS = {"chosen": "./selected.py:agent"}
INPUT = {"prompt": "tool-call-fixture", "messages": []}
F = None  # test_langgraph_stream_fidelity, loaded in main (its harness is reused unchanged)
S = None

# A tool-calling stand-in: args split over two chunks (a secret split across them), reasoning in additional_kwargs, a
# list content with a non-text block, and a tool node that writes a ToolMessage with tool_call_id, status and artifact.
SOURCE = '''from typing import Annotated, TypedDict
from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult
from langgraph.graph import StateGraph, START, END
from langgraph.graph.message import add_messages

class Caller(BaseChatModel):
    @property
    def _llm_type(self):
        return "caller"

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        return ChatResult(generations=[ChatGeneration(message=AIMessage(content="done"))])

    def _stream(self, messages, stop=None, run_manager=None, **kwargs):
        chunks = [
            AIMessageChunk(content="do", response_metadata={"model_name": "caller-1"},
                           additional_kwargs={"reasoning_content": "REASONING-8Y9U"}),
            AIMessageChunk(content=[{"type": "text", "text": "ne", "index": 0},
                                    {"type": "thinking", "thinking": "THINKING-3K4L", "index": 1}],
                           tool_call_chunks=[{"name": "lookup", "args": '{"q": "QF4X-abcd1234', "id": "call-1", "index": 0}]),
            AIMessageChunk(content="", tool_call_chunks=[{"name": None, "args": 'efgh5678"}', "id": None, "index": 0}]),
        ]
        for chunk in chunks:
            generation = ChatGenerationChunk(message=chunk)
            if run_manager is not None:
                run_manager.on_llm_new_token(chunk.content if isinstance(chunk.content, str) else "", chunk=generation)
            yield generation

class State(TypedDict):
    prompt: str
    messages: Annotated[list, add_messages]

model = Caller()

def draft(state):
    return {"messages": [model.invoke([HumanMessage(content=state["prompt"])])]}

def tools(state):
    return {"messages": [ToolMessage(content="ok", tool_call_id="call-1", name="lookup", status="success",
                                     artifact={"rows": ["ARTIFACT-2M3N"]}, id="tool-msg-1")]}

builder = StateGraph(State)
builder.add_node("draft", draft)
builder.add_node("tools", tools)
builder.add_edge(START, "draft")
builder.add_edge("draft", "tools")
builder.add_edge("tools", END)
agent = builder.compile()
'''

# The tiered fields of the task's table that a native message part carries.
FIELDS = ("tool_call_chunks", "additional_kwargs", "content", "tool_call_id", "status", "artifact")
_RUNS = {}


def native_rows(message):
    plain = F.plain(message)
    return {"type": plain.get("type"), **{key: plain[key] for key in FIELDS if key in plain}}


async def native_oracle(database):
    """SDK only: the same graph source under LangGraph's own `messages` stream."""
    scope = {}
    exec(compile(SOURCE, "oracle_selected.py", "exec", dont_inherit=True), scope)  # noqa: S102 - this test's own fixture source
    rows = []
    stream = scope["agent"].astream(INPUT, stream_mode=["messages"], subgraphs=True, version="v1")
    try:
        async for _namespace, mode, value in stream:
            if mode == "messages":
                rows.append(native_rows(value[0]))
    finally:
        await stream.aclose()
    return rows


def bridge_rows(frames):
    """The bridge's `native` messages frames in the oracle's form: the chunk as sent, `text` as the content if the
    chunk carries no `content` of its own (today it never does)."""
    rows = []
    for frame in frames:
        if frame.get("kind") == "native" and frame["mode"] == "messages":
            chunk = frame["data"][0]
            row = {"type": chunk.get("type"), **{key: chunk[key] for key in FIELDS if key in chunk}}
            row.setdefault("content", frame["text"])
            rows.append(row)
    return rows


def compared():
    if "pair" not in _RUNS:
        with S.project(SOURCE, GRAPHS) as root:
            oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
            with S.child(root) as runtime:
                status, frames = F.request(runtime, input=INPUT)
        _RUNS["pair"] = (oracle, status, frames)
    return _RUNS["pair"]


def cases():
    class ToolCallFidelity(S.Assertions):
        def pair(self):
            oracle, status, frames = compared()
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames)["kind"], "final")
            bridge = bridge_rows(frames)
            self.assertTrue(oracle and bridge)
            return oracle, bridge

        def column(self, key):
            oracle, bridge = self.pair()
            # AI chunks only: a ToolMessage has no chunk fields natively (the bridge sends an empty tool_call_chunks for it).
            return ([row.get(key) for row in oracle if key in row and row["type"] != "tool"],
                    [row.get(key) for row in bridge if key in row and row["type"] != "tool"])

        def test_tool_call_chunk_args_match_native(self):
            native, bridge = self.column("tool_call_chunks")
            self.assertEqual([call["args"] for calls in native for call in calls], list(ARG_HALVES))  # the oracle really streamed args in pieces
            self.assertEqual(bridge, native)

        def test_additional_kwargs_match_native(self):
            native, bridge = self.column("additional_kwargs")
            self.assertIn(REASONING, json.dumps(native))
            self.assertEqual(bridge, native)

        def test_non_text_content_blocks_match_native(self):
            native, bridge = self.column("content")
            self.assertIn(THINKING, json.dumps(native))
            self.assertEqual(bridge, native)

        def test_tool_message_fields_match_native(self):
            oracle, bridge = self.pair()
            native = [row for row in oracle if row["type"] == "tool"]
            sent = [row for row in bridge if row["type"] == "tool"]
            self.assertEqual([row.get("tool_call_id") for row in native], [CALL_ID])
            for key in ("tool_call_id", "status", "artifact"):
                self.assertEqual([row.get(key) for row in sent], [row.get(key) for row in native], key)

    class SplitSecretGuard(S.Assertions):
        def test_a_secret_split_across_two_arg_pieces_is_whole_in_no_frame(self):
            # Must PASS now (no args are sent) and after a fix (the pieces are separate frames; the host holds the
            # first half back until the second arrives or the message completes: see the Studio guard test).
            status, frames = compared()[1:]
            self.assertEqual(status, 200)
            for frame in frames:
                if frame.get("kind") == "native" and frame["mode"] == "messages":
                    self.assertNotIn(SECRET, json.dumps(frame))

    return ToolCallFidelity, SplitSecretGuard


def main():
    global F, S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    spec = importlib.util.spec_from_file_location("_fidelity_harness", HERE / "test_langgraph_stream_fidelity.py")
    F = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = F
    spec.loader.exec_module(F)
    selection = HERE / "test_langgraph_selection.py"
    if hashlib.sha256(selection.read_bytes()).hexdigest() != F.SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_tool_calls_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    F.S = S
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result = S.Result()
    workspace = HERE.parents[2] / ".omega" / "langgraph-messages-tool-calls"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    bindings, versions = S.preflight(args)
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
        finally:
            tempfile.tempdir = old_tempdir
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    Path(args.out).resolve().write_text(json.dumps({"schema": "langgraph-messages-tool-calls-tests/1", "cases": result.rows}, indent=2) + "\n",
                                        encoding="utf-8")
    return 2 if any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR messages_tool_calls_fixture", flush=True)
        raise SystemExit(2)
