"""Native OpenAI Agents SDK exports; optional SDK imports stay behind discovery/run."""
import os
import sys
from pathlib import Path
from types import ModuleType
from urllib.parse import urlsplit

from omega_bridge.project_environment import set_by_project
from omega_bridge.registry import Found

ADAPTER_ID = "openai-agents"
IMPORT_ROOTS = ("agents",)
_TRACES = ("The OpenAI Agents SDK also sends its traces, with your key, to OpenAI. "
           "To stop: OPENAI_AGENTS_DISABLE_TRACING=1")
_traces_said = False


def _own_key() -> bool:
    """Whether the project has a key or a client of its own: from a .env file, or given to the SDK in code. None is asked for then."""
    if set_by_project("OPENAI_API_KEY"):
        return True
    try:
        from agents.models import _openai_shared as shared

        return bool(shared.get_default_openai_key() or shared.get_default_openai_client())
    except Exception:  # Another version of the SDK: the key is asked for, as before.
        return False


def _say_where_traces_go() -> None:
    """One line, once, for a project whose calls go to another host than OpenAI's: the SDK's traces do not follow them."""
    global _traces_said
    if _traces_said or not os.environ.get("OPENAI_API_KEY"):
        return
    try:
        host = urlsplit(os.environ.get("OPENAI_BASE_URL", "").strip()).hostname
        if host is None or host == "api.openai.com" or not _traces_go_to_openai():
            return
    except Exception:  # A changed SDK or an address that cannot be read: nothing certain to say.
        return
    _traces_said = True
    print(_TRACES, file=sys.stderr, flush=True)


def _traces_go_to_openai() -> bool:
    """Whether the SDK's own exporter runs with the project's key. Reads its state only: asking the SDK for its provider would start it."""
    from agents.tracing import processors, setup

    provider = setup.GLOBAL_TRACE_PROVIDER
    disabled = getattr(provider, "_manual_disabled", None)
    if disabled is None:
        disabled = os.environ.get("OPENAI_AGENTS_DISABLE_TRACING", "false").lower() in ("true", "1")
    own_key = getattr(processors._global_exporter, "_api_key", None)
    if disabled or own_key not in (None, os.environ["OPENAI_API_KEY"]):
        return False
    # None yet: the SDK makes its default one at the first run. Else the project may have put processors of its own in its place.
    return provider is None or processors._global_processor in provider._multi_processor._processors


def find(module: ModuleType) -> tuple[Found, ...]:
    from agents import Agent

    found, seen = [], set()
    own_key = _own_key()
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
            "requiredEnv": ["OPENAI_API_KEY"] if default_openai and not own_key else [],
            **({"optionalEnv": ["OPENAI_API_KEY"]} if default_openai and own_key else {}),
            "inputSchema": {"oneOf": [{"type": "string"}, {"type": "array", "items": {"type": "object"}}]},
        }))
    if found:
        _say_where_traces_go()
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
