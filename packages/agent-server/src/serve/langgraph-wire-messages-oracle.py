"""LangGraph's own `messages` stream for scripted model pieces, for the wire tests to compare against.

Reads a JSON list of scenarios on stdin; each scenario is {"ns": [...], "pieces": [{"kind": "chunk"|"message"|"tool", ...fields}]}.
For each piece it builds the real langchain message (AIMessageChunk, AIMessage or ToolMessage), applies the bridge's own projection
of it (the `_native_frame` rules in omega_bridge/adapters/langgraph.py), and applies what langgraph-api's `messages` stream does
with the same message (running `+` over chunks of one id, `messages/metadata` once per id, `messages/partial` for a chunk and
`messages/complete` for a whole message), serialised the way langgraph-api serialises (`model_dump`). Prints
{"scenarios": [{"pieces": [<studio piece>], "expected": [[event, data], ...], "tuple": [<[message, metadata] pair>]}]}.
No model, no network, no Omega code.
"""
import json
import sys

import orjson
from langchain_core.messages import AIMessage, AIMessageChunk, ToolMessage
from langchain_core.messages.utils import message_chunk_to_message

NATIVE_MESSAGE_KEYS = ("type", "id", "name", "usage_metadata", "chunk_position", "tool_calls", "invalid_tool_calls",
                       "additional_kwargs", "tool_call_id", "status", "artifact")
NATIVE_RESPONSE_METADATA_KEYS = ("model_name", "model_provider", "finish_reason", "stop_reason", "system_fingerprint", "id")


def default(value):
    if hasattr(value, "model_dump") and callable(value.model_dump) and not isinstance(value, type):
        return value.model_dump()
    return None


def dump(value):
    return json.loads(orjson.dumps(value, default=default))


def build(piece):
    fields = {key: value for key, value in piece.items() if key not in ("kind", "metadata")}
    if piece["kind"] == "chunk":
        return AIMessageChunk(**fields)
    if piece["kind"] == "tool":
        return ToolMessage(**fields)
    return AIMessage(**fields)


def text_of(message):
    if isinstance(message.content, str):
        return message.content
    return "".join(block.get("text", "") for block in message.content if isinstance(block, dict) and block.get("type") == "text")


def bridge_piece(message):
    """What the bridge child sends for one messages part, as `_native_frame` builds it."""
    dumped = dump(message)
    chunk = {key: dumped[key] for key in NATIVE_MESSAGE_KEYS if key in dumped}
    if isinstance(dumped.get("content"), list):
        chunk["content"] = dumped["content"]
    if isinstance(dumped.get("response_metadata"), dict):
        chunk["response_metadata"] = {key: dumped["response_metadata"][key] for key in NATIVE_RESPONSE_METADATA_KEYS
                                      if key in dumped["response_metadata"]}
    chunk["tool_call_chunks"] = [{key: call[key] for key in ("type", "id", "name", "index", "args") if key in call}
                                 for call in dumped.get("tool_call_chunks") or [] if isinstance(call, dict)]
    return chunk, text_of(message)


def run(scenario):
    seen = {}
    expected = []
    studio = []
    pairs = []
    for spec in scenario["pieces"]:
        message = build(spec)
        metadata = spec.get("metadata", {"langgraph_node": "agent", "langgraph_step": 1})
        chunk, text = bridge_piece(message)
        studio.append({"text": text, "message": chunk, "metadata": metadata, "nodeId": metadata["langgraph_node"]})
        pairs.append([dump(message), metadata])
        is_chunk = isinstance(message, AIMessageChunk)
        if message.id in seen:
            seen[message.id] += message
        else:
            seen[message.id] = message
            expected.append(["messages/metadata", {message.id: {"metadata": metadata}}])
        shown = seen[message.id] if is_chunk else message_chunk_to_message(seen[message.id])
        expected.append(["messages/partial" if is_chunk else "messages/complete", [dump(shown)]])
    return {"pieces": studio, "expected": expected, "tuple": pairs}


if __name__ == "__main__":
    print(json.dumps({"scenarios": [run(scenario) for scenario in json.load(sys.stdin)]}, indent=1, sort_keys=True))
