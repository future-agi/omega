"""AgentChat 0.7.5 serializable AssistantAgents with caller-mediated save."""
from copy import deepcopy
from types import ModuleType
from typing import AsyncGenerator

from omega_bridge.registry import Found, json_value

ADAPTER_ID = "autogen-agentchat"
IMPORT_ROOTS = ("autogen_agentchat",)
ANY_PROVIDER = True


def find(module: ModuleType) -> tuple[Found, ...]:
    from autogen_agentchat.agents import AssistantAgent

    found = []
    seen = set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or not isinstance(agent, AssistantAgent):
            continue
        if id(agent) in seen:
            continue
        seen.add(id(agent))
        found.append(Found(agent, {
            "id": module.__name__ + "." + name,
            "label": agent.name,
            "framework": "autogen-agentchat",
            "state": "save",
            "streams": ["message"],
            "interrupts": False,
            # Configured components do not expose reliable environment requirements.
            "requiredEnv": [],
            "inputSchema": {"type": "string"},
        }))
    return tuple(found)


async def run(agent: object, input: object,
              thread_state: dict[str, object]) -> AsyncGenerator[dict[str, object], None]:
    owned = None
    stream = None
    output = None
    saved = None
    streamed = False
    failed = False
    try:
        from autogen_agentchat.agents import AssistantAgent
        from autogen_agentchat.base import TaskResult
        from autogen_agentchat.messages import (
            ModelClientStreamingChunkEvent, TextMessage, ToolCallSummaryMessage,
        )
        from autogen_core import CancellationToken

        if not isinstance(agent, AssistantAgent) or not isinstance(input, str):
            raise ValueError("Unsupported agent or input")
        if thread_state["resume"] is not None:
            raise ValueError("Resume is unsupported")
        # Never run or close the module-global template's live model client.
        owned = AssistantAgent.load_component(agent.dump_component())
        if type(owned) is not type(agent):
            raise ValueError("Component reconstruction changed the agent class")
        if thread_state["previous"] is None:
            await owned.on_reset(CancellationToken())
        else:
            await owned.load_state(deepcopy(thread_state["previous"]))
        stream = owned.run_stream(task=input, output_task_messages=False)
        async for event in stream:
            if output is not None:
                raise ValueError("Unexpected event after result")
            if isinstance(event, ModelClientStreamingChunkEvent):
                if event.source != owned.name or not isinstance(event.content, str):
                    raise ValueError("Unsupported streaming output")
                streamed = True
                yield {"kind": "message", "text": event.content}
            elif isinstance(event, TaskResult):
                if not event.messages:
                    raise ValueError("Missing assistant output")
                message = event.messages[-1]
                if (not isinstance(message, (TextMessage, ToolCallSummaryMessage))
                        or message.source != owned.name or not isinstance(message.content, str)):
                    raise ValueError("Unsupported assistant output")
                output = message.content
        if output is None:
            raise ValueError("Missing assistant output")
        saved = json_value(await owned.save_state())
    except Exception:
        failed = True
    finally:
        # Keep cleanup outside error yielding so GeneratorExit cannot yield a frame.
        try:
            try:
                if stream is not None:
                    await stream.aclose()
            finally:
                if owned is not None:
                    # Pinned 0.7.5: no public accessor; BaseChatAgent.close is a no-op.
                    await owned._model_client.close()
        except Exception:
            failed = True
    if failed:
        yield {"kind": "error", "message": "Adapter execution failed", "code": "adapter_failed"}
        return
    if not streamed:
        yield {"kind": "message", "text": output}
    yield {"kind": "final", "output": output, "save": saved}
