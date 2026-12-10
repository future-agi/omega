"""Deterministic async callable sample; no SDK, model, or zero-wrap claim."""
import asyncio


async def answer(request):
    await asyncio.sleep(0)
    users = [turn["content"] for turn in request["history"] if turn["role"] == "user"]
    return {"first": users[0] if users else request["input"], "current": request["input"]}
