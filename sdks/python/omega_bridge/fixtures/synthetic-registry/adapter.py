"""SYNTHETIC TEST ADAPTER, never a production SDK adapter or SDK evidence."""
import asyncio
import json
from pathlib import Path
from omega_bridge.registry import Found

ADAPTER_ID = "synthetic-test-only"
IMPORT_ROOTS = ("synthetic_framework",)


def find(module):
    from synthetic_framework import NativeAgent
    found = []
    seen = set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or not isinstance(agent, NativeAgent) or id(agent) in seen:
            continue
        seen.add(id(agent))
        found.append(Found(agent, {
            "id": module.__name__ + "." + name, "label": name,
            "framework": "synthetic-test-only", "state": agent.state,
            "streams": ["message", "update", "custom"], "interrupts": agent.interrupts,
            "requiredEnv": [], "inputSchema": {"type": "object"}, "graph": {},
        }))
    return tuple(found)


async def run(agent, input, thread_state):
    directory = Path(thread_state["dataDir"])
    try:
        if input == "raise":
            raise RuntimeError("private-synthetic-exception")
        if input == "exhaust":
            return
        if isinstance(input, dict) and "frames" in input:
            for frame in input["frames"]:
                yield frame
            return
        if input == "nan":
            yield {"kind": "final", "output": float("nan")}
            return
        if input == "bad-key":
            yield {"kind": "final", "output": {1: "not-a-string-key"}}
            return
        if input == "stream":
            yield {"kind": "message", "text": "first"}
            for _ in range(500):
                if (directory / "release").exists():
                    break
                await asyncio.sleep(0.01)
            else:
                raise RuntimeError("stream-was-buffered")
            yield {"kind": "update", "node": "step", "data": {"n": 1}}
            yield {"kind": "custom", "name": "progress", "data": None}
        if input == "disconnect":
            while True:
                yield {"kind": "message", "text": "x" * 8192}
                await asyncio.sleep(0.01)
        if input == "interrupt":
            yield {"kind": "interrupt", "value": {"question": "synthetic"}}
        elif input == "error":
            yield {"kind": "error", "message": "Synthetic failure", "code": None}
        else:
            output = json.loads(json.dumps(thread_state))
            output["foundFields"] = list(Found._fields)
            output["input"] = input
            thread_state["history"].append({"role": "user", "content": "not-durable"})
            frame = {"kind": "final", "output": output}
            if isinstance(input, dict) and "save" in input:
                frame["save"] = input["save"]
            yield frame
        (directory / "consumed-after-terminal").write_text("bad")
        yield {"kind": "message", "text": "must-not-consume"}
    finally:
        (directory / "closed").write_text("closed")
