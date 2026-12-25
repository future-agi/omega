"""Native Claude Agent SDK adapter; SDK imports and IO are deferred to execution."""

from copy import copy
from dataclasses import replace
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from types import ModuleType
from typing import AsyncGenerator

from omega_bridge.project_environment import set_by_project
from omega_bridge.registry import Found

ADAPTER_ID = "claude-agent-sdk-python"
IMPORT_ROOTS = ("claude_agent_sdk",)


def find(module: ModuleType) -> tuple[Found, ...]:
    from claude_agent_sdk import ClaudeSDKClient

    found, seen = [], set()
    for name, agent in sorted(vars(module).items()):
        if name.startswith("_") or not isinstance(agent, ClaudeSDKClient) or id(agent) in seen:
            continue
        identifier = f"{module.__name__}.{name}"
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", identifier):
            raise ValueError("Invalid adapter entry ID")
        seen.add(id(agent))
        own_key = set_by_project("ANTHROPIC_API_KEY")  # From the project's .env file: none is asked for.
        found.append(Found(agent, dict(id=identifier, label=name, framework="claude-agent-sdk",
                                      state="native", streams=["message"], interrupts=False,
                                      requiredEnv=[] if own_key else ["ANTHROPIC_API_KEY"],
                                      optionalEnv=[*(["ANTHROPIC_API_KEY"] if own_key else []), "ANTHROPIC_BASE_URL"])))
    return tuple(found)


def _json(value):
    if isinstance(value, dict):
        if any(type(key) is not str for key in value):
            raise ValueError("Invalid JSON keys")
        for item in value.values():
            _json(item)
    elif isinstance(value, list):
        for item in value:
            _json(item)
    elif value is not None and type(value) not in (str, bool, int, float):
        raise ValueError("Invalid JSON value")
    return json.dumps(value, allow_nan=False)


def _session_id(value):
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise ValueError("Invalid SDK session ID")
    return value


def _restore(root):
    try:
        fd = os.open(root / "session.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "r", encoding="utf-8") as handle:
        if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
            raise ValueError("Invalid session metadata file")
        raw = handle.read(513)
    if len(raw) > 512:
        raise ValueError("Oversize session metadata")
    metadata = json.loads(raw)
    if not isinstance(metadata, dict) or set(metadata) != {"session_id"}:
        raise ValueError("Invalid session metadata")
    return _session_id(metadata["session_id"])


def _save(root, session_id):
    fd, temporary = tempfile.mkstemp(prefix=".session-", dir=root)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            json.dump({"session_id": session_id}, handle)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, root / "session.json")
    finally:
        Path(temporary).unlink(missing_ok=True)


async def run(agent: object, input: object,
              thread_state: dict[str, object]) -> AsyncGenerator[dict[str, object], None]:
    try:
        from claude_agent_sdk import AssistantMessage, ClaudeSDKClient, ResultMessage, TextBlock

        if not isinstance(agent, ClaudeSDKClient) or thread_state["resume"] is not None:
            raise ValueError("Unsupported agent or interrupt resume")
        original = agent.options
        if (original.resume is not None or original.session_id is not None
                or original.continue_conversation or original.fork_session):
            raise ValueError("Caller-selected sessions are unsupported")
        prompt = input if isinstance(input, str) else _json(input)
        root = Path(thread_state["dataDir"])
        if not root.is_absolute() or root.is_symlink() or not root.is_dir():
            raise ValueError("Invalid native state directory")
        session_id = _restore(root)
        for name in ("home", "config"):
            directory = root / name
            if directory.is_symlink():
                raise ValueError("Invalid SDK directory")
            directory.mkdir(mode=0o700, exist_ok=True)
        # SDK options can own live streams/callbacks; preserve those opaque resources.
        options = replace(original, resume=session_id, tools=copy(original.tools), env={
            **original.env, "HOME": str(root / "home"),
            "CLAUDE_CONFIG_DIR": str(root / "config"), "XDG_CONFIG_HOME": str(root / "config")})
        client = ClaudeSDKClient(options=options)
        terminal, failed = None, False
        try:
            await client.connect()
            await client.query(prompt)
            async for message in client.receive_response():
                if terminal is not None:
                    raise ValueError("Unexpected message after terminal")
                if isinstance(message, AssistantMessage):
                    for block in message.content:
                        if isinstance(block, TextBlock):
                            if not isinstance(block.text, str):
                                raise ValueError("Invalid SDK text")
                            yield {"kind": "message", "text": block.text}
                elif isinstance(message, ResultMessage):
                    terminal = message
            if terminal is None or terminal.is_error or terminal.subtype != "success":
                raise ValueError("SDK did not finish successfully")
            output = terminal.structured_output if terminal.structured_output is not None else terminal.result
            _json(output)
            session_id = _session_id(terminal.session_id)
        except BaseException:
            failed = True
            raise
        finally:
            try:
                await client.disconnect()
            except Exception:
                if not failed:
                    raise
        _save(root, session_id)
        yield {"kind": "final", "output": output}
    except Exception:
        yield {"kind": "error", "message": "Claude Agent SDK execution failed", "code": "adapter_failed"}
