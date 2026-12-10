"""Native OpenAI Agents SDK exports; optional SDK imports stay behind discovery/run."""
from pathlib import Path
from types import ModuleType

from omega_bridge.registry import Found

ADAPTER_ID = "openai-agents"
IMPORT_ROOTS = ("agents",)


def find(module: ModuleType) -> tuple[Found, ...]:
    from agents import Agent

    found, seen = [], set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or not isinstance(agent, Agent) or id(agent) in seen:
            continue
        seen.add(id(agent))
        label = agent.name
        model = agent.model
        default_openai = model is None or (
            isinstance(model, str) and ("/" not in model or model.startswith("openai/"))
        )
        found.append(Found(agent, {
            "id": module.__name__ + "." + name,
            "label": label if isinstance(label, str) and label.strip() else name,
            "framework": "openai-agents",
            "state": "native",
            "streams": ["message", "update"],
            "interrupts": False,
            "requiredEnv": ["OPENAI_API_KEY"] if default_openai else [],
            "inputSchema": {"oneOf": [{"type": "string"}, {"type": "array", "items": {"type": "object"}}]},
        }))
    return tuple(found)


async def run(agent: object, input: object, thread_state: dict[str, object]):
    from agents import Runner, SQLiteSession
    from openai.types.responses import ResponseTextDeltaEvent
    from pydantic import BaseModel

    if thread_state.get("resume") is not None:
        yield {"kind": "error", "message": "OpenAI agent resume is unsupported", "code": "unsupported_resume"}
        return
    if not isinstance(input, (str, list)):
        raise TypeError("Expected native SDK text or input items")
    directory = Path(thread_state["dataDir"])
    if not directory.is_absolute() or not directory.is_dir():
        raise ValueError("Invalid adapter state directory")
    database = directory / "session.sqlite3"
    if database.is_symlink():
        raise ValueError("Invalid adapter session file")
    # P3 supplies a separate stable namespace for every entry/thread (or unthreaded run).
    # Native history belongs only to SQLiteSession; never inject previous/history or emit save.
    session = SQLiteSession("omega-thread", db_path=database)
    stream = events = None
    exhausted = False
    emitted_text = False
    try:
        stream = Runner.run_streamed(agent, input, session=session)
        events = stream.stream_events()
        async for event in events:
            if event.type == "raw_response_event" and isinstance(event.data, ResponseTextDeltaEvent):
                if event.data.delta and thread_state["contentLane"]:
                    emitted_text = True
                    yield {"kind": "message", "text": event.data.delta}
            elif event.type in ("run_item_stream_event", "agent_updated_stream_event"):
                # Fixed SDK event kinds only: no item bodies, tool output or message-text side channel.
                name = event.name if event.type == "run_item_stream_event" else "agent_updated"
                yield {"kind": "update", "node": thread_state["entryId"], "data": {"event": name}}
        exhausted = True  # The SDK finishes session persistence when its iterator finishes.
        if stream.interruptions:
            yield {"kind": "error", "message": "OpenAI tool approvals are unsupported", "code": "unsupported_approval"}
            return
        if not stream.is_complete:
            raise RuntimeError("SDK run ended without completion")
        output = stream.final_output
        if isinstance(output, BaseModel):
            output = output.model_dump(mode="json")
        if not emitted_text and isinstance(output, str) and output and thread_state["contentLane"]:
            yield {"kind": "message", "text": output}
        yield {"kind": "final", "output": output}
    finally:
        try:
            if stream is not None:
                if not exhausted:
                    stream.cancel()
                if events is not None:
                    await events.aclose()
                if not exhausted:
                    async for _ in stream.stream_events():
                        pass
        finally:
            session.close()
