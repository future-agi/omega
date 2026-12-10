"""Deterministic synthetic controls; not an SDK adapter or provider simulation."""
import asyncio
import json
import time
from pathlib import Path
from omega_bridge.registry import Found

ADAPTER_ID = "synthetic-controls"
IMPORT_ROOTS = ("synthetic_controls",)


def find(module):
    return tuple(Found(agent, {"id": module.__name__ + "." + name, "label": name,
                              "framework": "synthetic-controls", "state": "replay",
                              "streams": ["message"], "interrupts": True, "requiredEnv": [],
                              "optionalEnv": ["SYNTHETIC_OPTIONAL"]})
                 for name, agent in sorted(vars(module).items()) if name in ("alpha", "beta"))


async def wait_for(file):
    for _ in range(1500):
        if file.exists():
            return
        await asyncio.sleep(0.01)
    raise RuntimeError("Synthetic barrier timed out")


async def run(agent, input, state):
    signal = Path(".signals") / state["runId"]
    signal.mkdir(parents=True, exist_ok=True)
    directory = Path(state["dataDir"])
    (directory / "owned").write_text("synthetic state")
    (signal / "started").touch()
    try:
        yield {"kind": "message", "text": "started"}
        mode = input.get("mode", "normal")
        if mode == "blocking":
            deadline = time.monotonic() + 15
            while not (signal / "release-run").exists():
                if time.monotonic() > deadline:
                    raise RuntimeError("Synthetic blocking barrier timed out")
                time.sleep(0.01)
        elif mode in ("wait", "suppress"):
            try:
                await wait_for(signal / "release-run")
            except asyncio.CancelledError:
                if mode != "suppress":
                    raise
                (signal / "suppressed").touch()
                await wait_for(signal / "release-run")
        yield {"kind": "final", "output": "done", "save": {"mustNotSaveOnCancel": True}}
        (signal / "after-terminal").touch()
    finally:
        (signal / "cleanup-start").touch()
        if input.get("holdCleanup"):
            await wait_for(signal / "release-cleanup")
        if input.get("cleanupFailure"):
            raise RuntimeError("private-synthetic-cleanup-detail")
        (signal / "closed").touch()


async def forget(agent, thread_id, data_dir):
    signals = Path(".signals")
    signals.mkdir(exist_ok=True)
    directory = Path(data_dir)
    with (signals / "forget-order").open("a") as output:
        output.write(json.dumps({"agent": agent, "exists": directory.exists()}) + "\n")
    (signals / "forget-entered").touch()
    if (signals / "hold-forget").exists():
        await wait_for(signals / "release-forget")
    if (signals / "fail-forget").exists():
        raise RuntimeError("private-synthetic-forget-detail")
    if (signals / "bad-return").exists():
        return False
    if (signals / "swap-scope").exists():
        directory.rename(directory.with_name(directory.name + "-kept"))
        directory.symlink_to(signals.resolve() / "neighbor", target_is_directory=True)
