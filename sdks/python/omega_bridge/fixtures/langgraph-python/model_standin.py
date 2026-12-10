"""Cloud-only model boundary; no replacement graph, saver, registry or server.

Install BEFORE importing the byte-preserved quickstart. Its unguarded demo still
invokes the real graph/model and pretty_print; the caller must suppress stdout.
No conversation cache: each reply derives only from incoming SDK HumanMessages.
"""
from __future__ import annotations

import hashlib
import ipaddress
import os
import sys

ERROR_INPUT = "p4b-model-error-fixture"
ERROR_DETAIL = "p4b-private-model-detail-never-publish"
_guard_installed = False


def disable_tracing():
    # Explicit fixture configuration, never read/copy ambient credentials.
    for name in ("LANGSMITH_TRACING", "LANGSMITH_TRACING_V2",
                 "LANGCHAIN_TRACING", "LANGCHAIN_TRACING_V2"):
        os.environ[name] = "false"


def deny_external_network():
    """Python audit guard only, NOT an OS sandbox or egress certification."""
    global _guard_installed
    if _guard_installed:
        return

    def loopback(host):
        if host == "localhost":
            return True
        try:
            return ipaddress.ip_address(host).is_loopback
        except (ValueError, TypeError):
            return False

    def audit(event, args):
        if event in ("socket.connect", "socket.sendto"):
            address = args[1]
            if not isinstance(address, tuple) or not loopback(address[0]):
                raise RuntimeError("fixture_external_network_denied")
        elif event == "socket.getaddrinfo" and not loopback(args[0]):
            raise RuntimeError("fixture_external_network_denied")
        elif event in ("socket.gethostbyname", "socket.gethostbyaddr") and not loopback(args[0]):
            raise RuntimeError("fixture_external_network_denied")

    sys.addaudithook(audit)
    _guard_installed = True


def expected_reply(first, count):
    return "first=" + hashlib.sha256(first.encode("utf-8")).hexdigest() + ";users=" + str(count)


def install_model_seam():
    """Replace ONLY the public model initializer; each call returns a new model."""
    disable_tracing()
    deny_external_network()
    import langchain.chat_models
    from langchain_core.language_models.chat_models import BaseChatModel
    from langchain_core.messages import AIMessage, AIMessageChunk, HumanMessage
    from langchain_core.outputs import ChatGeneration, ChatGenerationChunk, ChatResult

    class HistoryModel(BaseChatModel):
        @property
        def _llm_type(self):
            return "p4b-stateless-history-model"

        def bind_tools(self, tools, *, tool_choice=None, **kwargs):
            # Accept the official quickstart's real tool objects, but deliberately
            # produce no tool calls. Tool execution is not a claim of this fixture.
            return self.bind(tools=list(tools), tool_choice=tool_choice, **kwargs)

        def _reply(self, messages):
            humans = [message for message in messages if isinstance(message, HumanMessage)]
            if not humans or any(not isinstance(message.content, str) for message in humans):
                raise ValueError("fixture_requires_text_human_messages")
            if humans[-1].content == ERROR_INPUT:
                raise RuntimeError(ERROR_DETAIL)
            return expected_reply(humans[0].content, len(humans))

        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            return ChatResult(generations=[ChatGeneration(message=AIMessage(content=self._reply(messages)))])

        def _stream(self, messages, stop=None, run_manager=None, **kwargs):
            reply = self._reply(messages)
            midpoint = len(reply) // 2
            # BaseChatModel emits callback tokens; do not double-emit them here.
            yield ChatGenerationChunk(message=AIMessageChunk(content=reply[:midpoint]))
            yield ChatGenerationChunk(message=AIMessageChunk(content=reply[midpoint:]))

    def init_chat_model(*args, **kwargs):
        return HistoryModel(cache=False, verbose=False, callbacks=[])

    langchain.chat_models.init_chat_model = init_chat_model
    return HistoryModel
