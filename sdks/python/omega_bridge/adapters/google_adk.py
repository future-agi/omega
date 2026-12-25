"""Google ADK agents over omega-bridge/1, with each thread kept in ADK's own SQLite session store.

ADK is imported only inside find and run, so a project without ADK, or a module that imports some
other ``google.*`` package, yields no entry and no error.
"""
import json
import os
import re

from omega_bridge.registry import Found

ADAPTER_ID = "google-adk"
IMPORT_ROOTS = ("google",)
ANY_PROVIDER = True
# One ADK session per data directory: the runtime gives each entry and thread its own directory.
_APP, _USER, _SESSION = "omega", "omega", "thread"
# An update names its node with an entry-style name; ADK agent names may start with "_".
_NODE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
# Read by ADK's Gemini client when set. It takes either credential, GOOGLE_API_KEY (Gemini API) or the
# Vertex AI settings, so neither is required; GOOGLE_GEMINI_BASE_URL is another Gemini API address.
_GEMINI_OPTIONAL_ENV = ["GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT",
                        "GOOGLE_CLOUD_LOCATION", "GOOGLE_GEMINI_BASE_URL"]


def _base_agent():
    try:
        from google.adk.agents import BaseAgent
    except ImportError:
        return None
    return BaseAgent


def _gemini(agent, seen=()):
    """Whether the agent or a sub-agent names a Gemini model, which reads its credential from the environment."""
    if id(agent) in seen:
        return False
    model = getattr(agent, "model", None)
    if isinstance(model, str) and model.startswith("gemini"):
        return True
    return any(_gemini(child, (*seen, id(agent))) for child in getattr(agent, "sub_agents", ()))


def find(module):
    base = _base_agent()
    if base is None:
        return ()
    names = {}
    for name, value in vars(module).items():
        # Root agents only: a sub-agent runs inside its parent's tree, not as an entry of its own.
        if name.startswith("_") or not isinstance(value, base) or value.parent_agent is not None:
            continue
        if id(value) not in names or name < names[id(value)][0]:
            names[id(value)] = (name, value)
    return tuple(Found(agent, {
        "id": f"{module.__name__}.{name}",
        "label": agent.name,
        "framework": "google-adk",
        "state": "native",
        "streams": ["message", "update"],
        "interrupts": False,
        "requiredEnv": [],
        "optionalEnv": list(_GEMINI_OPTIONAL_ENV) if _gemini(agent) else [],
    }) for name, agent in sorted(names.values(), key=lambda item: item[0]))


def _text(value):
    """The user turn as text: a string, a common chat field, the last chat message, else JSON."""
    if isinstance(value, str):
        return value
    if isinstance(value, dict):
        for key in ("message", "text", "input", "content", "query"):
            if isinstance(value.get(key), str):
                return value[key]
        messages = value.get("messages")
        if isinstance(messages, list) and messages and isinstance(messages[-1], dict):
            if isinstance(messages[-1].get("content"), str):
                return messages[-1]["content"]
    return json.dumps(value, allow_nan=False)


def _json(value):
    if hasattr(value, "model_dump"):
        value = value.model_dump(mode="json")
    try:
        return json.loads(json.dumps(value, allow_nan=False, default=str))
    except ValueError:
        return None


def _node(author):
    return author if isinstance(author, str) and _NODE.fullmatch(author) else "agent"


def _step(kind, call, lane, field):
    """A tool call or result as an update. Without the content lane only its name is sent."""
    data = {"type": kind, "name": call.name}
    if lane:
        data[field] = _json(getattr(call, field, None))
    return data


async def run(agent, input, thread_state):
    from google.adk.agents.run_config import RunConfig, StreamingMode
    from google.adk.runners import Runner
    from google.adk.sessions.sqlite_session_service import SqliteSessionService
    from google.genai import types

    service = SqliteSessionService(os.path.join(thread_state["dataDir"], "adk-sessions.db"))
    runner = Runner(agent=agent, app_name=_APP, session_service=service, auto_create_session=True)
    lane = thread_state["contentLane"]
    message = types.Content(role="user", parts=[types.Part(text=_text(input))])
    final, result, pending = "", None, {}
    try:
        async for event in runner.run_async(user_id=_USER, session_id=_SESSION, new_message=message,
                                            run_config=RunConfig(streaming_mode=StreamingMode.SSE)):
            parts = (event.content.parts or []) if event.content else []
            text = "".join(part.text for part in parts if part.text and not part.thought)
            key = (event.author, event.branch)
            if event.partial:
                # Streamed chunks arrive first; ADK then repeats each agent's whole text in one event.
                if text:
                    pending[key] = pending.get(key, "") + text
                    yield {"kind": "message", "text": text}
                continue
            for part in parts:
                if part.function_call:
                    yield {"kind": "update", "node": _node(event.author),
                           "data": _step("tool_call", part.function_call, lane, "args")}
                if part.function_response:
                    yield {"kind": "update", "node": _node(event.author),
                           "data": _step("tool_result", part.function_response, lane, "response")}
            streamed = pending.pop(key, "")
            if text and event.author != "user":
                if not streamed:
                    yield {"kind": "message", "text": text}
                final = text
            elif streamed:
                final = streamed
            if getattr(event, "output", None) is not None:
                # An agent in ADK's task mode ends with the value it passed to finish_task.
                result = _json(event.output)
        yield {"kind": "final", "output": result if result is not None else final or "".join(pending.values())}
    finally:
        await runner.close()
        await service.close()
