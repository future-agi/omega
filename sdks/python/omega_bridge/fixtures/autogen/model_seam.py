"""Test-only model boundary; all AgentChat agents, tools and state remain native.

No response index, conversation cache, SDK replacement, credentials or network.
The only mutable client fields are lifecycle/usage observations, never history.
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from autogen_core import Component, FunctionCall
from autogen_core.models import (
    ChatCompletionClient, CreateResult, FunctionExecutionResultMessage,
    ModelFamily, RequestUsage, UserMessage,
)
from pydantic import BaseModel

MARKER_RE = re.compile(r"Remember marker=([a-f0-9]{32});")
WEATHER = "The weather in New York is 73 degrees and Sunny."
RECALL = "What marker and weather did I ask you to remember?"


def audit(event: str, **fields: Any) -> None:
    destination = os.environ.get("P53_AUDIT_FILE")
    if not destination:
        return
    record = {"event": event, "pid": os.getpid(), "time_ns": time.monotonic_ns(), **fields}
    data = (json.dumps(record, allow_nan=False, sort_keys=True) + "\n").encode()
    fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, data)
    finally:
        os.close(fd)


def _observe_native(frame, event, arg):
    """Passive profiling only: never replace SDK methods or alter their results."""
    name = frame.f_code.co_name
    filename = frame.f_code.co_filename.replace("\\", "/")
    if filename.endswith("/autogen_agentchat/agents/_assistant_agent.py"):
        if name == "save_state" and event == "return" and isinstance(arg, dict) and "llm_context" in arg:
            audit("native_save", state=arg)
        elif name == "load_state" and event == "call":
            audit("native_load", state=frame.f_locals.get("state"))
        elif name == "on_reset" and event == "call":
            audit("native_reset")
    # FunctionTool component roundtripping may compile its exact source as <string>.
    if name == "get_weather" and event == "return" and isinstance(arg, str):
        audit("native_weather_return", city=frame.f_locals.get("city"), result=arg,
              source=filename)


def observe_native() -> None:
    sys.setprofile(_observe_native)
    threading.setprofile(_observe_native)


class HistoryModelConfig(BaseModel):
    model: str = "gpt-4o"


class HistoryModelClient(ChatCompletionClient, Component[HistoryModelConfig]):
    """A real ChatCompletionClient component, conditioned solely on native messages."""

    component_type = "model"
    component_config_schema = HistoryModelConfig
    component_provider_override = "model_seam.HistoryModelClient"

    def __init__(self, model: str = "gpt-4o"):
        self.model = model
        self.client_id = uuid.uuid4().hex
        self._loop = None
        self._closed = False
        self._usage = RequestUsage(prompt_tokens=0, completion_tokens=0)
        audit("client_init", client=self.client_id)

    @property
    def model_info(self):
        return {"vision": False, "function_calling": True, "json_output": False,
                "family": ModelFamily.UNKNOWN, "structured_output": False}

    @property
    def capabilities(self):
        return self.model_info

    def _enter(self, messages):
        loop = asyncio.get_running_loop()
        if self._closed:
            audit("closed_client_reuse", client=self.client_id)
            raise RuntimeError("Fixture client reused after close")
        if self._loop is not None and self._loop is not loop:
            audit("cross_loop_client_reuse", client=self.client_id)
            raise RuntimeError("Fixture client reused across request event loops")
        self._loop = loop
        audit("model_call", client=self.client_id, loop=id(loop),
              messages=[message.model_dump(mode="json") for message in messages])

    def _answer(self, messages, tools, tool_choice):
        users = [(i, m) for i, m in enumerate(messages) if isinstance(m, UserMessage)]
        if not users or not isinstance(users[-1][1].content, str):
            raise AssertionError("Fixture requires native textual UserMessage")
        last_index, current = users[-1]
        current_text = current.content
        if "What is the weather in New York?" in current_text:
            match = MARKER_RE.search(current_text)
            if match is None:
                raise AssertionError("Weather request needs a fresh caller marker")
            results = [m for m in messages[last_index + 1:]
                       if isinstance(m, FunctionExecutionResultMessage)]
            if not results:
                names = [t["name"] if isinstance(t, dict) else t.name for t in tools]
                if "get_weather" not in names or tool_choice == "none":
                    raise AssertionError("Native weather tool was not offered")
                return [FunctionCall(id="weather-call", name="get_weather",
                                     arguments='{"city":"New York"}')]
            result = results[-1].content
            if len(result) != 1 or result[0].name != "get_weather" or result[0].is_error:
                raise AssertionError("Native weather execution failed")
            if result[0].content != WEATHER or tool_choice != "none":
                raise AssertionError("Expected native tool result and reflection call")
            # The actual FunctionExecutionResult supplies the weather, not a canned answer.
            return result[0].content + " Remembered marker=" + match.group(1) + "."
        if current_text == RECALL:
            prior = [MARKER_RE.search(m.content) for _, m in users[:-1]
                     if isinstance(m.content, str)]
            prior = [match.group(1) for match in prior if match is not None]
            if not prior:
                return "No prior marker."
            results = [r for m in messages[:last_index]
                       if isinstance(m, FunctionExecutionResultMessage)
                       for r in m.content if r.name == "get_weather" and not r.is_error]
            if not results:
                raise AssertionError("Remembered marker lacks native tool-result history")
            return "Prior marker=" + prior[-1] + "; prior weather=" + results[-1].content
        raise AssertionError("Unexpected fixture prompt")

    def _result(self, answer):
        usage = RequestUsage(prompt_tokens=1, completion_tokens=1)
        self._usage.prompt_tokens += 1
        self._usage.completion_tokens += 1
        return CreateResult(content=answer,
                            finish_reason="stop" if isinstance(answer, str) else "function_calls",
                            usage=usage, cached=False)

    async def create(self, messages, *, tools=(), tool_choice="auto", json_output=None,
                     extra_create_args=None, cancellation_token=None):
        self._enter(messages)
        answer = self._answer(messages, tools, tool_choice)
        audit("model_result", client=self.client_id, text=isinstance(answer, str))
        return self._result(answer)

    async def create_stream(self, messages, *, tools=(), tool_choice="auto", json_output=None,
                            extra_create_args=None, cancellation_token=None):
        self._enter(messages)
        answer = self._answer(messages, tools, tool_choice)
        if isinstance(answer, str):
            split = max(1, len(answer) // 2)
            audit("model_chunk", client=self.client_id, index=0)
            yield answer[:split]
            release = os.environ.get("P53_STREAM_RELEASE")
            if release:
                deadline = time.monotonic() + 10
                while not Path(release).is_file():
                    if time.monotonic() >= deadline:
                        raise AssertionError("First wire chunk did not release the model")
                    await asyncio.sleep(0.01)
            else:
                await asyncio.sleep(0.02)
            audit("model_chunk", client=self.client_id, index=1)
            yield answer[split:]
        audit("model_result", client=self.client_id, text=isinstance(answer, str))
        yield self._result(answer)

    async def close(self):
        if self._loop is not None and self._loop is not asyncio.get_running_loop():
            audit("cross_loop_close", client=self.client_id)
            raise RuntimeError("Fixture client closed outside its owning loop")
        self._closed = True
        audit("client_close", client=self.client_id)

    def actual_usage(self):
        return self._usage

    def total_usage(self):
        return self._usage

    def count_tokens(self, messages, *, tools=()):
        return len(messages)

    def remaining_tokens(self, messages, *, tools=()):
        return 100000 - self.count_tokens(messages, tools=tools)

    def _to_config(self):
        return HistoryModelConfig(model=self.model)

    @classmethod
    def _from_config(cls, config):
        return cls(model=config.model)


def patch_model_constructor():
    # Import the real OpenAI extra before changing precisely its public constructor.
    import autogen_ext.models.openai as openai
    original = openai.OpenAIChatCompletionClient
    openai.OpenAIChatCompletionClient = HistoryModelClient
    return openai, original
