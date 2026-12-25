"""Native Pydantic AI execution with caller-mediated, SDK-serialized history."""
import json

from omega_bridge.project_environment import missing
from omega_bridge.registry import Found

ADAPTER_ID = "pydantic-ai"
IMPORT_ROOTS = ("pydantic_ai",)
ANY_PROVIDER = True


# A model that is only named is made at the first run, with the key of the environment and with no other.
_NAMED = {"openai": "OPENAI_API_KEY", "openai-chat": "OPENAI_API_KEY", "openai-responses": "OPENAI_API_KEY",
          "anthropic": "ANTHROPIC_API_KEY"}


def find(module):
    from pydantic_ai import Agent

    found, seen = [], set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or not isinstance(agent, Agent) or id(agent) in seen:
            continue
        seen.add(id(agent))
        found.append(Found(agent, {
            "id": module.__name__ + "." + name, "label": name,
            "framework": "pydantic-ai", "state": "save", "streams": [],
            "interrupts": False, "requiredEnv": [], "inputSchema": {"type": "string"},
            "optionalEnv": ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
            **missing(_NAMED.get(agent.model.partition(":")[0]) if isinstance(agent.model, str) else None),
        }))
    if found:
        from omega_bridge._tracing import initialize_tracing

        initialize_tracing()
    return tuple(found)


async def run(agent, input, thread_state):
    from pydantic_ai.messages import ModelMessagesTypeAdapter
    from pydantic_core import to_jsonable_python

    if not isinstance(input, str):
        raise ValueError("Pydantic AI input must be text")
    previous = thread_state["previous"]
    history = None
    if previous is not None:
        if not isinstance(previous, str):
            raise ValueError("Pydantic AI save must be a JSON string")
        # Refuse non-finite JSON before SDK validation or any model invocation.
        json.dumps(json.loads(previous), allow_nan=False)
        history = ModelMessagesTypeAdapter.validate_json(previous)
    from omega_bridge._tracing import pydantic_trace

    async with pydantic_trace(thread_state.get("traceparent", "")):
        result = await agent.run(input, message_history=history)
    output = to_jsonable_python(result.output, inf_nan_mode="constants")
    json.dumps(output, allow_nan=False)
    save = result.all_messages_json().decode("utf-8")
    json.dumps(json.loads(save), allow_nan=False)
    yield {"kind": "final", "output": output, "save": save}
