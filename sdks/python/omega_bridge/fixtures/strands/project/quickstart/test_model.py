"""A real SDK Model; never substitutes Agent, its loop, or session/storage APIs.

Only counts are written to the audit file. Responses use exclusively the messages
supplied by Strands, never that file, previous calls, or an external history.
The Python guards are observations/denials, not complete egress certification.
"""
import importlib
import importlib.metadata
import ipaddress
import json
import os
from pathlib import Path
import sys
import threading

from strands.models import Model

_AUDIT = None
_LOCK = threading.Lock()
_COUNTS = {}
_INSTALLED = False


def record(name):
    with _LOCK:
        _COUNTS[name] = _COUNTS.get(name, 0) + 1
        if _AUDIT is not None:
            _AUDIT.write_text(json.dumps(_COUNTS, sort_keys=True))


def install(audit_path=None):
    global _AUDIT, _INSTALLED
    if _INSTALLED:
        return
    _INSTALLED = True
    _AUDIT = Path(audit_path) if audit_path else Path.cwd() / '.proof-audit.json'
    _COUNTS.update(provider_constructions=0, credential_sessions=0, non_loopback=0,
                   factories=0, streams=0, closed=0, quickstart_calls=0,
                   sdk_version=importlib.metadata.version('strands-agents'),
                   isolated=sys.flags.isolated, no_bytecode=sys.dont_write_bytecode)

    def audit(event, args):
        if event not in ('socket.connect', 'socket.sendto', 'socket.getaddrinfo'):
            return
        address = args[0] if event == 'socket.getaddrinfo' else args[1]
        host = address[0] if isinstance(address, tuple) else address
        # No hostname resolution, metadata endpoint, or non-loopback destination.
        try:
            allowed = ipaddress.ip_address(host).is_loopback
        except (ValueError, TypeError):
            allowed = False
        if not allowed:
            record('non_loopback')
            raise RuntimeError('proof denies non-loopback network')

    sys.addaudithook(audit)
    import boto3
    from strands.models.bedrock import BedrockModel

    def deny_provider(*args, **kwargs):
        record('provider_constructions')
        raise RuntimeError('proof denies real provider construction')

    def deny_credentials(*args, **kwargs):
        record('credential_sessions')
        raise RuntimeError('proof denies credential session construction')

    # Denial guards, not successful fake provider implementations.
    BedrockModel.__init__ = deny_provider
    boto3.Session = deny_credentials
    boto3.session.Session = deny_credentials
    importlib.import_module('strands.agent.agent').BedrockModel = ProofModel
    record('installed')


class ProofModel(Model):
    def __init__(self, **model_config):
        self.config = {'model_id': 'proof-text-model', **model_config}
        record('factories')

    def update_config(self, **model_config):
        self.config.update(model_config)

    def get_config(self):
        return dict(self.config)

    async def structured_output(self, output_model, prompt, system_prompt=None, **kwargs):
        raise NotImplementedError('structured output is outside this fixture')
        yield  # Implements the real abstract async-iterator API.

    async def stream(self, messages, tool_specs=None, system_prompt=None, *,
                     tool_choice=None, system_prompt_content=None,
                     invocation_state=None, cancel_signal=None,
                     agent_metadata=None, structured_output_model=None, **kwargs):
        users = [''.join(block.get('text', '') for block in m['content'])
                 for m in messages if m['role'] == 'user']
        current = users[-1] if users else ''
        remembered = [text.removeprefix('remember:') for text in users
                      if text.startswith('remember:')]
        if current == 'What is an agent harness, in one sentence?':
            record('quickstart_calls')
        record('streams')
        try:
            yield {'messageStart': {'role': 'assistant'}}
            if current == 'interrupt':
                yield {'contentBlockStart': {'contentBlockIndex': 0,
                       'start': {'toolUse': {'toolUseId': 'approval-call', 'name': 'approval_tool'}}}}
                yield {'contentBlockDelta': {'contentBlockIndex': 0, 'delta': {'toolUse': {'input': '{}'}}}}
                yield {'contentBlockStop': {'contentBlockIndex': 0}}
                yield {'messageStop': {'stopReason': 'tool_use'}}
            else:
                yield {'contentBlockStart': {'contentBlockIndex': 0, 'start': {}}}
                yield {'contentBlockDelta': {'contentBlockIndex': 0, 'delta': {'text': 'memory='}}}
                if current == 'fail':
                    raise RuntimeError('proof model failed without provider activity')
                yield {'contentBlockDelta': {'contentBlockIndex': 0,
                       'delta': {'text': '|'.join(remembered) or '(empty)'}}}
                yield {'contentBlockStop': {'contentBlockIndex': 0}}
                yield {'messageStop': {'stopReason': 'end_turn'}}
            yield {'metadata': {'usage': {'inputTokens': 0, 'outputTokens': 0, 'totalTokens': 0},
                                'metrics': {'latencyMs': 0}}}
        finally:
            record('closed')
