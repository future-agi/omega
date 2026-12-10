"""Drives the official langgraph_sdk client against Omega agent entries: what a stock LangGraph chat client reads.

usage: agent-driver.py URL API_KEY FLAVOR ASSISTANT      (FLAVOR: sync | async; ASSISTANT: an agent entry's id)
Prints one line `ROWS:{json}`: {row name: {outcome: pass | error, status, detail, ...}}.
"""
import asyncio
import inspect
import json
import sys
import time

import httpx
from langgraph_sdk import get_client, get_sync_client

URL, KEY, FLAVOR, ASSISTANT = sys.argv[1:5]
INPUT = {"messages": [{"role": "user", "content": "hello world"}]}
ROWS: dict = {}


async def call(value):
    return await value if inspect.isawaitable(value) else value


async def collect(stream):
    out = []
    if hasattr(stream, "__aiter__"):
        async for part in stream:
            out.append((time.monotonic(), part))
    else:
        for part in stream:
            out.append((time.monotonic(), part))
    return out


def check(condition, message):
    if not condition:
        raise AssertionError(message)


async def row(name, fn):
    try:
        ROWS[name] = {"outcome": "pass", "status": None, "detail": str(await fn() or "")[:300]}
    except httpx.HTTPStatusError as error:
        ROWS[name] = {"outcome": "error", "status": error.response.status_code, "detail": error.response.text[:300]}
    except Exception as error:  # noqa: BLE001 - a row records any failure of the call
        ROWS[name] = {"outcome": "error", "status": None, "detail": f"{type(error).__name__}: {error}"[:300]}


async def answer_of(c, thread_id):
    state = await call(c.threads.get_state(thread_id))
    check("final" in state["values"].get("nodes", {}), json.dumps(state)[:400])
    return state["values"]["nodes"]["final"]


async def main():
    c = get_sync_client(url=URL, api_key=KEY) if FLAVOR == "sync" else get_client(url=URL, api_key=KEY)

    async def tuple_stream():
        thread = await call(c.threads.create())
        started = time.monotonic()
        parts = await collect(c.runs.stream(thread["thread_id"], ASSISTANT, input=INPUT, stream_mode="messages-tuple"))
        chunks = [(at, p) for at, p in parts if p.event == "messages"]
        check(len(chunks) >= 1, f"no message chunk: {[p.event for _, p in parts]}")
        for _, p in chunks:
            message, metadata = p.data
            check(message["type"] == "AIMessageChunk" and isinstance(message["content"], str) and message["id"], message)
            check(metadata["langgraph_node"] == ASSISTANT, metadata)
        text = "".join(p.data[0]["content"] for _, p in chunks)
        final = await answer_of(c, thread["thread_id"])
        check(text == final, f"{text!r} != {final!r}")
        last = parts[-1][0]
        return json.dumps({"chunks": len(chunks), "first_chunk_ms": round((chunks[0][0] - started) * 1000), "last_chunk_ms": round((chunks[-1][0] - started) * 1000),
                           "stream_end_ms": round((last - started) * 1000)})
    await row("runs.stream[messages-tuple]", tuple_stream)

    async def messages_stream():
        thread = await call(c.threads.create())
        parts = [p for _, p in await collect(c.runs.stream(thread["thread_id"], ASSISTANT, input=INPUT, stream_mode="messages"))]
        names = [p.event for p in parts]
        check("messages/metadata" in names, names)
        shown = [p for p in parts if p.event in ("messages/partial", "messages/complete")]
        check(len(shown) >= 1, names)
        final = await answer_of(c, thread["thread_id"])
        check(shown[-1].data[0]["content"] == final, f"{shown[-1].data!r} != {final!r}")
        check(shown[-1].data[0]["type"] == "ai", shown[-1].data)
        return f"{len(shown)} frames"
    await row("runs.stream[messages]", messages_stream)

    async def state_messages():
        thread = await call(c.threads.create())
        await call(c.runs.wait(thread["thread_id"], ASSISTANT, input=INPUT))
        state = await call(c.threads.get_state(thread["thread_id"]))
        values = state["values"]
        messages = values.get("messages")
        check(isinstance(messages, list) and len(messages) == 2, values)
        check([m["type"] for m in messages] == ["human", "ai"], messages)
        check(messages[0]["content"] == "hello world" and messages[1]["content"] == values["nodes"]["final"], messages)
        check(all(m["id"] for m in messages), messages)
        check({"input", "nodes", "steps"} <= set(values), sorted(values))
        return "human + ai, Omega fields kept"
    await row("threads.get_state[messages]", state_messages)

    async def values_stream():
        thread = await call(c.threads.create())
        parts = [p for _, p in await collect(c.runs.stream(thread["thread_id"], ASSISTANT, input=INPUT, stream_mode="values"))]
        last = [p for p in parts if p.event == "values"][-1].data
        check([m["type"] for m in last["messages"]] == ["human", "ai"], last)
        return "values frames carry messages"
    await row("runs.stream[values][messages]", values_stream)

    close = getattr(c, "close", None)
    if close is not None:
        await call(close())
    print("ROWS:" + json.dumps(ROWS))


asyncio.run(main())
