"""No `langgraph_auth_` key or identity string reaches any frame, for every stream mode (fi-security P1 guard).

`serverAuthUser` is mapped to LangGraph Platform's auth keys for one invocation. LangGraph's own `debug`, `tasks` and
`events` streams echo a node's config (`configurable`) and the checkpoint's config, so each mode could carry the keys
to the host. This suite sends `serverAuthUser` with `streamModes` [debug, tasks, events] (each alone and all together),
with `nativeStreams` + `nativeStreamModes` ["debug"], with `taskStatus`, with checkpoint identity, and through a
replay, on the content lane and off it, and asserts that no frame of any kind contains `langgraph_auth_` or any of the
identity, permission, name or email strings. Deterministic graph and real Python child HTTP only.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile

HERE = Path(__file__).resolve().parent
S = None
F = None
GRAPHS = {"echo": "./selected.py:echo"}
IDENTITY = "user-alpha-7731"
OTHER = "user-bravo-5520"
PERMISSIONS = ["assistants:read", "threads:write"]
NAME = "Alpha Person"
EMAIL = "alpha@example.test"
USER = {"identity": IDENTITY, "permissions": PERMISSIONS, "display": {"name": NAME, "email": EMAIL}}
OTHER_USER = {"identity": OTHER, "permissions": ["runs:read"]}
SECRET_WORDS = [IDENTITY, OTHER, "assistants:read", "threads:write", "runs:read", NAME, EMAIL, "langgraph_auth_"]
KEYS = ("langgraph_auth_user", "langgraph_auth_user_id", "langgraph_auth_permissions")

SOURCE = '''from typing import TypedDict
from langchain_core.runnables import RunnableConfig
from langgraph.graph import StateGraph, START, END

class Echo(TypedDict):
    prompt: str
    seen: dict

def who(state, config: RunnableConfig):
    # Reads the keys but never writes the identity into state: any leak below is the bridge's, not the graph's.
    return {"seen": {"authenticated": config["configurable"].get("langgraph_auth_user") is not None}}

def then(state, config: RunnableConfig):
    return {"prompt": state["prompt"] + "!"}

builder = StateGraph(Echo)
builder.add_node("who", who)
builder.add_node("then", then)
builder.add_edge(START, "who")
builder.add_edge("who", "then")
builder.add_edge("then", END)
echo = builder.compile()
'''


def body(entry, thread, extra=None, resume=None, input=None):
    value = {"runId": "auth-" + secrets.token_hex(12), "entryId": entry, "threadId": thread,
             "input": input if input is not None else {"prompt": "p", "seen": {}}, "previous": None, "history": [],
             "resume": resume, "traceparent": "", "contentLane": True}
    value.update(extra or {})
    return value


def send(runtime, entry, thread, extra=None, resume=None, input=None):
    return runtime.request("POST", "runs", body(entry, thread, extra, resume, input))


def post_json(runtime, endpoint, value):
    """A POST whose reply is JSON, not an event stream (thread history)."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(value).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def final_output(frames):
    return [frame for frame in frames if frame["kind"] == "final"][-1]["output"]


def everything(root, frames):
    """Every byte the host could later read: frames, the SQLite rows, and each file under the child's data dir."""
    parts = [json.dumps(frames)]
    for path in sorted((root / ".data").rglob("*")):
        if path.is_file():
            if path.suffix in (".sqlite3", ".db"):
                connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
                try:
                    for (table,) in connection.execute("select name from sqlite_master where type='table'").fetchall():
                        for row in connection.execute(f'select * from "{table}"').fetchall():
                            parts.append(repr(row))
                finally:
                    connection.close()
            else:
                parts.append(path.read_bytes().decode("utf-8", "replace"))
    return "\n".join(parts)


async def native_seen(user):
    scope = {}
    exec(compile(SOURCE, "oracle_selected.py", "exec", dont_inherit=True), scope)  # noqa: S102 - this test's own fixture
    config = {"configurable": {"thread_id": "oracle", "langgraph_auth_user": user, "langgraph_auth_user_id": user["identity"],
                               "langgraph_auth_permissions": user["permissions"]}}
    return (await scope["echo"].ainvoke({"prompt": "p", "seen": {}}, config))["seen"]



def stream(runtime, endpoint, value):
    """POST and read every SSE frame to EOF, admitting any event name (native, task, checkpoint, thread, ...)."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=30)
    try:
        connection.request("POST", "/omega-bridge/v1/" + endpoint, json.dumps(value, allow_nan=False).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        if response.status != 200:
            return response.status, json.loads(response.read(1048577))
        frames, event, data = [], None, []
        while True:
            raw = response.readline(1048577)
            if not raw:
                break
            line = raw.decode("utf-8").rstrip("\r\n")
            if not line:
                if data:
                    frames.append({"kind": event, **json.loads("\n".join(data))})
                event, data = None, []
            elif line.startswith("event:"):
                event = line[6:].lstrip()
            elif line.startswith("data:"):
                data.append(line[5:].lstrip())
        return 200, frames
    finally:
        connection.close()


MODES = [["debug"], ["tasks"], ["events"], ["debug", "tasks", "events"]]


def leaks(frames):
    text = json.dumps(frames)
    return [word for word in SECRET_WORDS if word in text]


def cases():
    class AuthStreamModes(S.Assertions):
        def run_once(self, runtime, thread, extra, content_lane):
            value = body("echo", thread, {"serverAuthUser": USER, **extra})
            value["contentLane"] = content_lane
            status, frames = stream(runtime, "runs", value)
            self.assertEqual(status, 200, repr(extra))
            self.assertEqual(frames[-1]["kind"], "final", repr(extra))
            return frames

        def test_1_no_auth_key_in_any_frame_for_every_stream_mode_alone_and_together(self):
            for content_lane in (True, False):
                with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                    for index, modes in enumerate(MODES):
                        for native in ({}, {"nativeStreams": True, "nativeStreamModes": ["debug"]}):
                            frames = self.run_once(runtime, f"m{index}{len(native)}", {"streamModes": modes, **native}, content_lane)
                            self.assertEqual(leaks(frames), [], repr((content_lane, modes, native)))

        def test_2_no_auth_key_with_native_debug_task_status_and_checkpoint_identity(self):
            for content_lane in (True, False):
                with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                    for index, extra in enumerate(({"nativeStreams": True, "nativeStreamModes": ["debug"]}, {"taskStatus": True},
                                                   {"checkpointIdentity": True},
                                                   {"nativeStreams": True, "nativeStreamModes": ["debug"], "taskStatus": True,
                                                    "checkpointIdentity": True, "streamModes": ["debug", "tasks", "events"]})):
                        frames = self.run_once(runtime, f"x{index}", extra, content_lane)
                        self.assertEqual(leaks(frames), [], repr((content_lane, extra)))

        def test_3_no_auth_key_in_a_replay_for_every_stream_mode(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                thread = "replayed"
                frames = self.run_once(runtime, thread, {"checkpointIdentity": True}, True)
                status, history = post_json(runtime, f"threads/{thread}/history", {"entryId": "echo", "limit": 20})
                self.assertEqual(status, 200)
                ids = [item["checkpoint_id"] for item in history["checkpoints"]]
                self.assertTrue(ids)
                self.assertEqual(leaks([frames, history]), [])
                for content_lane in (True, False):
                    for modes in MODES:
                        status, replayed = stream(runtime, f"threads/{thread}/replay", {
                            "entryId": "echo", "runId": "replay-" + secrets.token_hex(8), "checkpointId": ids[-1], "traceparent": "",
                            "contentLane": content_lane, "serverAuthUser": USER, "streamModes": modes, "checkpointIdentity": True,
                            "nativeStreams": True})
                        self.assertEqual(status, 200, repr(modes))
                        self.assertEqual(leaks(replayed if isinstance(replayed, list) else [replayed]), [], repr((content_lane, modes)))

    return (AuthStreamModes,)


def main():
    global F, S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    spec = importlib.util.spec_from_file_location("_auth_stream_modes_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result = S.Result()
    workspace = HERE.parents[2] / ".omega" / "langgraph-auth-stream-modes"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    S.preflight(args)
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
        finally:
            tempfile.tempdir = old_tempdir
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    Path(args.out).resolve().write_text(json.dumps({"schema": "langgraph-auth-stream-modes-tests/1", "cases": result.rows}, indent=2) + "\n", encoding="utf-8")
    return 2 if any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR auth_stream_modes_fixture", flush=True)
        raise SystemExit(2)
