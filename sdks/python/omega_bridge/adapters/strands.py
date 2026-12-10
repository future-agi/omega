"""Strands 1.65 native snapshots; original Agent configuration is never cloned."""
from copy import deepcopy
from pathlib import Path
import re
from threading import Lock
from weakref import WeakKeyDictionary

from omega_bridge.registry import Found, json_value

ADAPTER_ID = "strands"
IMPORT_ROOTS = ("strands",)
_slots = WeakKeyDictionary()
_slots_lock = Lock()


def _validate(agent):
    from strands.hooks import AfterInvocationEvent
    from strands.session import SnapshotSessionManager

    callbacks = agent.hooks.get_callbacks_for(AfterInvocationEvent(agent=agent, invocation_state={}))
    if any(isinstance(getattr(callback, "__self__", None), SnapshotSessionManager) for callback in callbacks):
        raise ValueError("Unsupported Strands session persistence hook")
    if not isinstance(agent.agent_id, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}", agent.agent_id):
        raise ValueError("Unsupported Strands agent ID")
    # No public session-manager getter in the pinned SDK; inspect, never rewire.
    if (agent._session_manager is not None or agent.model.stateful or agent.aux_model.stateful
            or agent.context_manager is not None or agent.memory_manager is not None
            or agent.storage is not None):
        raise ValueError("Unsupported Strands external session or stateful configuration")


def find(module):
    from strands import Agent

    found, seen = [], set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or not isinstance(agent, Agent) or id(agent) in seen:
            continue
        _validate(agent)
        seen.add(id(agent))
        found.append(Found(agent, {"id": module.__name__ + "." + name, "label": name,
                                  "framework": "strands-agents", "state": "native",
                                  "streams": ["message"], "interrupts": False, "requiredEnv": []}))
    return tuple(found)


async def run(agent, input, thread_state):
    from strands import Agent
    from strands.agent.agent_result import AgentResult
    from strands.session import SnapshotSessionManager
    from strands.storage import LocalFileStorage

    if not isinstance(agent, Agent) or thread_state["resume"] is not None:
        raise ValueError("Unsupported Strands invocation")
    # Registration never captures snapshots; all state access is under this lock.
    with _slots_lock:
        slot = _slots.setdefault(agent, [Lock(), None])
    lock = slot[0]
    if not lock.acquire(blocking=False):
        raise RuntimeError("Strands agent is already in use")
    stream, baseline = None, None
    try:
        _validate(agent)
        directory = Path(thread_state["dataDir"])
        if not directory.is_absolute() or directory.is_symlink():
            raise ValueError("Invalid Strands state directory")
        root = directory.resolve()
        target = root
        for part in ("session", "bridge", "scopes", "agent", agent.agent_id, "snapshots", "snapshot_latest.json"):
            target = target / part
            if target.is_symlink() or not target.resolve().is_relative_to(root):
                raise ValueError("Invalid Strands snapshot path")
        if slot[1] is None:
            slot[1] = deepcopy(agent.take_snapshot(preset="session", include=["system_prompt"]))
        baseline = slot[1]
        agent.load_snapshot(deepcopy(baseline))
        manager = SnapshotSessionManager("bridge", storage=LocalFileStorage(str(root)))
        await manager.restore_snapshot(agent)
        stream = agent.stream_async(input)
        result = None
        async for event in stream:
            if event.get("interrupts"):
                raise RuntimeError("Strands interrupts are unsupported")
            if isinstance(event.get("data"), str):
                yield {"kind": "message", "text": event["data"]}
            if "result" in event:
                if result is not None or not isinstance(event["result"], AgentResult):
                    raise RuntimeError("Invalid Strands result")
                result = event["result"]
        await stream.aclose()
        stream = None
        if result is None or result.interrupts or result.stop_reason in ("interrupt", "cancelled", "checkpoint"):
            raise RuntimeError("Strands did not complete a supported turn")
        output = json_value(result.to_dict())
        await manager.save_snapshot(agent, is_latest=True)
        yield {"kind": "final", "output": output}
    finally:
        try:
            if stream is not None:
                await stream.aclose()
        finally:
            try:
                if baseline is not None:
                    agent.load_snapshot(deepcopy(baseline))
            finally:
                lock.release()
