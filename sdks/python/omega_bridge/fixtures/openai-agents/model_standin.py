"""Cloud-only model seam. Real Agents SDK types, runner and SQLite remain untouched.

No conversation cache: the reply is a pure function of the user items actually
supplied to Model.stream_response by the SDK. get_response deliberately fails so
an adapter silently switching to Runner.run cannot satisfy the streaming proof.
"""
from __future__ import annotations

import asyncio
import hashlib
import sys

from agents import set_tracing_disabled
from agents.models.interface import Model
from agents.models.openai_provider import OpenAIProvider
from openai.types.responses.response import Response
from openai.types.responses.response_completed_event import ResponseCompletedEvent
from openai.types.responses.response_created_event import ResponseCreatedEvent
from openai.types.responses.response_output_message import ResponseOutputMessage
from openai.types.responses.response_output_text import ResponseOutputText
from openai.types.responses.response_text_delta_event import ResponseTextDeltaEvent
from openai.types.responses.response_usage import (
    InputTokensDetails, OutputTokensDetails, ResponseUsage,
)

ERROR_INPUT = "fixture-request-model-error"
ERROR_DETAIL = "fixture-private-provider-detail-not-for-public-output"


def expected_reply(first_user: str, user_count: int) -> str:
    digest = hashlib.sha256(first_user.encode("utf-8")).hexdigest()
    return f"fixture:first={digest};users={user_count}"


def _user_texts(input):
    if isinstance(input, str):
        return [input]
    result = []
    for item in input:
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        content = item.get("content", "")
        if isinstance(content, str):
            result.append(content)
        elif isinstance(content, list):
            result.append("".join(
                part["text"] for part in content
                if isinstance(part, dict) and part.get("type") == "input_text"
                and isinstance(part.get("text"), str)
            ))
        else:
            raise TypeError("fixture_unsupported_user_content")
    return result


class HistoryModel(Model):
    """Stateless implementation of the pinned SDK's actual Model interface."""

    async def get_response(
        self, system_instructions, input, model_settings, tools, output_schema,
        handoffs, tracing, *, previous_response_id, conversation_id, prompt,
    ):
        raise RuntimeError("fixture_requires_real_streamed_runner")

    async def stream_response(
        self, system_instructions, input, model_settings, tools, output_schema,
        handoffs, tracing, *, previous_response_id, conversation_id, prompt,
    ):
        users = _user_texts(input)
        if not users:
            raise ValueError("fixture_missing_user_history")
        if users[-1] == ERROR_INPUT:
            raise RuntimeError(ERROR_DETAIL)
        text = expected_reply(users[0], len(users))
        response_id = "resp_fixture_" + hashlib.sha256(text.encode()).hexdigest()[:24]
        message = ResponseOutputMessage(
            id="msg_" + response_id, role="assistant", type="message",
            status="completed",
            content=[ResponseOutputText(type="output_text", text=text, annotations=[])],
        )
        usage = ResponseUsage(
            input_tokens=0, output_tokens=0, total_tokens=0,
            input_tokens_details=InputTokensDetails(cache_write_tokens=0, cached_tokens=0),
            output_tokens_details=OutputTokensDetails(reasoning_tokens=0),
        )
        common = dict(
            id=response_id, created_at=0.0, model="fixture-history-model",
            object="response", parallel_tool_calls=False, tool_choice="none",
            tools=[], usage=usage,
        )
        yield ResponseCreatedEvent(
            type="response.created", sequence_number=0,
            response=Response(**common, output=[], status="in_progress"),
        )
        midpoint = len(text) // 2
        for sequence, delta in enumerate((text[:midpoint], text[midpoint:]), 1):
            yield ResponseTextDeltaEvent(
                type="response.output_text.delta", content_index=0, delta=delta,
                item_id=message.id, output_index=0, sequence_number=sequence, logprobs=[],
            )
            await asyncio.sleep(0)
        yield ResponseCompletedEvent(
            type="response.completed", sequence_number=3,
            response=Response(**common, output=[message], status="completed"),
        )


def install_model_seam():
    """The only replaced SDK method is provider.get_model; each call is fresh."""
    original = OpenAIProvider.get_model

    def get_model(self, model_name):
        return HistoryModel()

    set_tracing_disabled(True)
    OpenAIProvider.get_model = get_model
    return original


def deny_external_network():
    """Process-local guard, not a network sandbox; cloud must also deny egress."""
    def audit(event, args):
        if event == "socket.connect":
            address = args[1]
            if not isinstance(address, tuple) or address[0] not in ("127.0.0.1", "::1"):
                raise RuntimeError("fixture_external_network_forbidden")
        elif event == "socket.getaddrinfo" and args[0] not in ("127.0.0.1", "::1", None):
            raise RuntimeError("fixture_external_network_forbidden")
    sys.addaudithook(audit)
