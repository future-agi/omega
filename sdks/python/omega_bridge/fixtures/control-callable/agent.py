"""Explicit deterministic served sample; no model, SDK, or native cleanup claim."""
import asyncio
import hashlib
import os
import time
from pathlib import Path

ROOT = Path(os.environ["OMEGA_BRIDGE_DATA"])


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def scope(thread):
    return ROOT / "adapters" / digest("agent") / "threads" / digest(thread)


def signals(thread):
    return ROOT / "control-sample" / digest(thread)


def prepare(request):
    value = request["input"]
    if isinstance(value, dict) and "probe" in value:
        target = value["probe"]
        return {"exists": scope(target).exists(), "started": (signals(target) / "started").exists(),
                "closed": (signals(target) / "closed").exists()}
    directory = scope(request["threadId"])
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "owned").write_text("synthetic scoped state")
    marker = signals(request["threadId"])
    marker.mkdir(parents=True, exist_ok=True)
    (marker / "started").touch()
    return None


def answer(request):
    probe = prepare(request)
    if probe is not None:
        return probe
    try:
        if request["input"] == "slow":
            time.sleep(4)  # Intentionally bounded and NOT preemptible by Task.cancel.
        return {"first": next((turn["content"] for turn in request["history"] if turn["role"] == "user"), request["input"])}
    finally:
        (signals(request["threadId"]) / "closed").touch()


async def answer_async(request):
    probe = prepare(request)
    if probe is not None:
        return probe
    try:
        if request["input"] == "slow":
            await asyncio.sleep(30)
        return {"first": next((turn["content"] for turn in request["history"] if turn["role"] == "user"), request["input"])}
    finally:
        await asyncio.sleep(0.05)
        (signals(request["threadId"]) / "closed").touch()
