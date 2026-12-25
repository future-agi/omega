"""Native CrewAI Crew and Flow execution; optional SDK imports stay lazy."""
import asyncio
import copy
import json

from omega_bridge.project_environment import set_by_project
from omega_bridge.registry import Found

ADAPTER_ID = "crewai"
IMPORT_ROOTS = ("crewai",)
# The keys that CrewAI's own clients read, each with its address. None is required: a project may load its own, from a
# .env file or in code, and which models a flow uses is not known before it runs.
_CONTROLS = ("CREWAI_DISABLE_VERSION_CHECK", "CREWAI_DISABLE_TELEMETRY", "CREWAI_DISABLE_TRACKING", "OTEL_SDK_DISABLED")
_KEYS = (
    ("OPENAI_API_KEY", "OPENAI_BASE_URL"), ("ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"),
    ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL"), ("AZURE_API_KEY", "AZURE_API_BASE"),
    ("OPENROUTER_API_KEY", "OPENROUTER_BASE_URL"), ("DEEPSEEK_API_KEY", "DEEPSEEK_BASE_URL"),
    ("CEREBRAS_API_KEY", "CEREBRAS_BASE_URL"), ("DASHSCOPE_API_KEY", "DASHSCOPE_BASE_URL"),
    ("DEEPINFRA_API_KEY", "DEEPINFRA_BASE_URL"),
)


def _optional_env():
    """Without the names of a provider for which the project loaded a key itself: that key stays the one that is used, where it was used.
    An address that the project loaded itself stays as well, also for a key from the host."""
    names = list(_CONTROLS)
    for *keys, address in _KEYS:
        if not any(set_by_project(key) for key in keys):
            names += [name for name in (*keys, address) if not set_by_project(name)]
    return names


_FLOW_EVENTS = frozenset(("flow_started", "flow_finished", "method_execution_started", "method_execution_finished"))


def find(module):
    from crewai import Crew
    from crewai.flow import Flow

    found, seen = [], set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or id(agent) in seen:
            continue
        flow = isinstance(agent, type) and agent is not Flow and issubclass(agent, Flow)
        if not flow and not isinstance(agent, Crew):
            continue
        seen.add(id(agent))
        found.append(Found(agent, {"id": module.__name__ + "." + name, "label": name,
                                  "framework": "crewai", "state": "save" if flow else "replay",
                                  "streams": ["message", "update"] if flow else [],
                                  "interrupts": False, "requiredEnv": [],
                                  "optionalEnv": _optional_env()}))
    return tuple(found)


def _json(value):
    return json.loads(json.dumps(value, allow_nan=False))


async def run(agent, input, thread_state):
    from crewai import Crew
    from crewai.flow import Flow

    if not isinstance(input, dict) or thread_state["resume"] is not None:
        raise ValueError("CrewAI expects object input without resume")
    inputs = copy.deepcopy(input)
    if isinstance(agent, type) and agent is not Flow and issubclass(agent, Flow):
        previous = thread_state["previous"]
        if previous is not None and not isinstance(previous, dict):
            raise ValueError("Flow state must be an object")
        inputs = {**copy.deepcopy(previous or {}), **inputs}
        flow = agent()
        session = None
        completed = False
        memory_field = agent.model_fields.get("memory")
        owns_memory = (agent.__init__ is Flow.__init__ and memory_field is not None
                       and memory_field.default is None and memory_field.default_factory is None)
        try:
            session = flow.astream(inputs=inputs)
            async for frame in session:
                if frame.type == "llm_stream_chunk":
                    call_type = getattr(frame.data.get("call_type"), "value", frame.data.get("call_type"))
                    if (thread_state["contentLane"] and not frame.data.get("tool_call")
                            and call_type != "tool_call" and isinstance(frame.data.get("chunk"), str)):
                        yield {"kind": "message", "text": frame.data["chunk"]}
                elif frame.type in _FLOW_EVENTS:
                    data = {"type": frame.type}
                    method = frame.data.get("method_name")
                    if isinstance(method, str) and method.isidentifier():
                        data["method_name"] = method
                    yield {"kind": "update", "node": thread_state["entryId"], "data": data}
            output = session.result
            if hasattr(output, "model_dump"):
                output = output.model_dump(mode="json")
            saved = flow.state.model_dump(mode="json") if hasattr(flow.state, "model_dump") else flow.state
            final = {"kind": "final", "output": _json(output), "save": _json(saved)}
            completed = True
        finally:
            if session is not None:
                await session.aclose()
            # Closing a stream need not stop synchronous SDK work; close owned memory only after completion.
            if completed and owns_memory and callable(getattr(flow.memory, "close", None)):
                await asyncio.to_thread(flow.memory.close)
        yield final
    elif isinstance(agent, Crew):
        crew = agent.copy()
        crew.stream = False
        history = copy.deepcopy(thread_state["history"])
        for turn in history:
            if not isinstance(turn["content"], str):
                turn["content"] = json.dumps(turn["content"], allow_nan=False)
        inputs["crew_chat_messages"] = json.dumps(history, allow_nan=False)
        result = await asyncio.to_thread(crew.kickoff, inputs=inputs)
        yield {"kind": "final", "output": _json(result.raw)}
    else:
        raise TypeError("Unsupported CrewAI export")
