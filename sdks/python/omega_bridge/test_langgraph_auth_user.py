"""`serverAuthUser` on a bridge run request reaches a Python LangGraph graph as LangGraph Platform's auth keys.

Native LangGraph Platform nodes read `config["configurable"]["langgraph_auth_user"]` (dict access, `.identity`),
`langgraph_auth_user_id` and `langgraph_auth_permissions`; clients cannot set them. The bridge maps the server-only
`serverAuthUser` field to the three keys for that invocation only: ON by default, absent field means a run
byte-identical to before. The identity is never persisted: it is stripped from the config the checkpoint saver sees
(LangGraph's `get_checkpoint_metadata` would otherwise copy `langgraph_auth_user_id` into checkpoint metadata) and
never stored in any bridge file. Deterministic graph, native SDK oracle and real Python child HTTP only; no live
provider, Studio or serve claim. Needs OMEGA_CLOUD_PROCESS_TESTS=1-style real-child execution like the other suites.

Cases 1 and 4-8 are RED before the change; cases 2 and 3 are guards that pass before and after.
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
GRAPHS = {"echo": "./selected.py:echo", "probe": "./selected.py:probe"}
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
from langgraph.types import interrupt

class Echo(TypedDict):
    prompt: str
    seen: dict

def who(state, config: RunnableConfig):
    conf = config["configurable"]
    user = conf.get("langgraph_auth_user")
    seen = {"keys": sorted(key for key in conf if key.startswith("langgraph_auth_")),
            "identity": user["identity"] if user is not None else None,
            "permissions": user.get("permissions") if user is not None else None,
            "attr_identity": getattr(user, "identity", None), "attr_permissions": getattr(user, "permissions", None),
            "display_name": getattr(user, "display_name", None), "is_authenticated": getattr(user, "is_authenticated", None),
            "user_id": conf.get("langgraph_auth_user_id"), "perms": conf.get("langgraph_auth_permissions"),
            "extra": sorted(user) if user is not None else None,
            "repr": repr(user), "str": str(user)}
    return {"seen": seen}

builder = StateGraph(Echo)
builder.add_node("who", who)
builder.add_edge(START, "who")
builder.add_edge("who", END)
echo = builder.compile()

class Probe(TypedDict):
    prompt: str
    first: str
    answer: str
    last: str

def label(config):
    user = config["configurable"].get("langgraph_auth_user")
    return "none" if user is None else "X" if user["identity"] == "user-alpha-7731" else "Y" if user["identity"] == "user-bravo-5520" else "?"

def first(state, config: RunnableConfig):
    return {"first": label(config)}

def ask(state, config: RunnableConfig):
    return {"answer": interrupt("question?")}

def last(state, config: RunnableConfig):
    return {"last": label(config)}

probe_builder = StateGraph(Probe)
for name, node in (("first", first), ("ask", ask), ("last", last)):
    probe_builder.add_node(name, node)
probe_builder.add_edge(START, "first")
probe_builder.add_edge("first", "ask")
probe_builder.add_edge("ask", "last")
probe_builder.add_edge("last", END)
probe = probe_builder.compile()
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


def cases():
    class AuthUser(S.Assertions):
        def seen(self, runtime, extra, thread="t"):
            status, frames = send(runtime, "echo", thread, extra)
            self.assertEqual(status, 200)
            return final_output(frames)["seen"]

        def test_1_mapping_matches_native_keys(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                seen = self.seen(runtime, {"serverAuthUser": USER})
            native = asyncio.run(native_seen({"identity": IDENTITY, "permissions": PERMISSIONS}))
            for key in ("identity", "permissions", "user_id", "perms", "keys"):
                self.assertEqual(seen[key], native[key], key)
            self.assertEqual(seen["attr_identity"], IDENTITY)
            self.assertEqual(seen["attr_permissions"], PERMISSIONS)
            self.assertEqual(seen["display_name"], NAME)
            self.assertIs(seen["is_authenticated"], True)

        def test_2_absent_field_adds_no_keys_and_equals_the_base_run(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                seen = self.seen(runtime, None)
            self.assertEqual(seen["keys"], [])
            self.assertIsNone(seen["identity"])
            self.assertIsNone(seen["user_id"])

        def test_3_client_forgery_is_still_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                for key in KEYS:
                    status, reply = send(runtime, "echo", "t", {"configurable": {key: "forged"}})
                    self.assertEqual(status, 400, key)
                # `input` is state, never config: a forged key in it does not map.
                status, frames = send(runtime, "echo", "t3", None, input={"prompt": "p", "seen": {}, "langgraph_auth_user": {"identity": "forged"}})
                self.assertEqual(status, 200)
                self.assertEqual(final_output(frames)["seen"]["keys"], [])

        def test_4_server_field_wins_and_a_forged_client_attempt_is_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                seen = self.seen(runtime, {"serverAuthUser": USER})
                self.assertEqual(seen["identity"], IDENTITY)
                status, _ = send(runtime, "echo", "t4", {"serverAuthUser": USER, "configurable": {"langgraph_auth_user": {"identity": "forged"}}})
                self.assertEqual(status, 400)

        def test_5_bounds_drop_the_identity_and_keep_the_run(self):
            bad = [{"identity": ""}, {"identity": "a" * 257}, {"identity": "bad\u0007id"}, {"identity": "bad​id"},
                   {"identity": "ok", "permissions": [f"p{i}" for i in range(65)]},
                   {"identity": "ok", "permissions": ["has space"]}, {"identity": "ok", "permissions": ["p" * 129]}]
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                for index, user in enumerate(bad):
                    seen = self.seen(runtime, {"serverAuthUser": user}, thread=f"b{index}")
                    self.assertEqual(seen["keys"], [], user)
                loose = self.seen(runtime, {"serverAuthUser": {"identity": "ok", "permissions": ["a:b"], "unknown": 1,
                                                                "display": {"name": "n" * 257, "nick": "x"}, "token": "t"}}, thread="loose")
            self.assertEqual(loose["identity"], "ok")
            self.assertEqual(loose["display_name"], "ok")  # no valid name: BaseUser falls back to the identity
            self.assertEqual(loose["extra"], sorted(loose["extra"]))
            for name in loose["extra"]:
                self.assertNotIn(name, ("unknown", "token", "nick"))

        def test_6_data_safety_nothing_is_persisted_or_logged(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    frames = []
                    thread = "safe"
                    status, run = send(runtime, "probe", thread, {"serverAuthUser": USER}, input={"prompt": "p", "first": "", "answer": "", "last": ""})
                    self.assertEqual(status, 200)
                    frames += run
                    self.assertEqual(run[-1]["kind"], "interrupt")
                    status, run = send(runtime, "probe", thread, {"serverAuthUser": USER}, resume="yes")
                    self.assertEqual(status, 200)
                    frames += run
                    status, run = send(runtime, "probe", thread, {"serverAuthUser": USER},
                                       resume={"__omega_command__": {"update": {"answer": "edited"}}})
                    self.assertEqual(status, 200)
                    frames += run
                    status, history = post_json(runtime, f"threads/{thread}/history", {"entryId": "probe", "limit": 20})
                    self.assertEqual(status, 200)
                    frames.append(history)
                    ids = [item["checkpoint_id"] for item in history["checkpoints"]]
                    self.assertTrue(ids)
                    status, fork = runtime.request("POST", f"threads/{thread}/replay", {
                        "entryId": "probe", "runId": "fork-" + secrets.token_hex(8), "checkpointId": ids[-1],
                        "traceparent": "", "contentLane": True, "serverAuthUser": USER})
                    self.assertEqual(status, 200)
                    frames += fork if isinstance(fork, list) else [fork]
                text = everything(root, frames)
            for word in SECRET_WORDS:
                if word in text:
                    at = text.index(word)
                    self.fail(f"{word!r} found near: {text[max(0, at - 200):at + 120]!r}")

        def test_7_the_identity_is_re_derived_per_request(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                thread = "rederive"
                status, run = send(runtime, "probe", thread, {"serverAuthUser": USER}, input={"prompt": "p", "first": "", "answer": "", "last": ""})
                self.assertEqual(run[-1]["kind"], "interrupt")
                status, run = send(runtime, "probe", thread, None, resume="yes")
                self.assertEqual(final_output(run)["last"], "none")
                self.assertEqual(final_output(run)["first"], "X")
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                thread = "rederive2"
                send(runtime, "probe", thread, {"serverAuthUser": USER}, input={"prompt": "p", "first": "", "answer": "", "last": ""})
                status, run = send(runtime, "probe", thread, {"serverAuthUser": OTHER_USER}, resume="yes")
                self.assertEqual(final_output(run)["last"], "Y")

        def test_8_extra_token_keys_never_reach_the_graph(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                seen = self.seen(runtime, {"serverAuthUser": {**USER, "token": "tok-9", "password": "pw-9", "api_key": "k-9",
                                                              "display": {"name": NAME, "password": "pw-9"}}})
            self.assertEqual(seen["identity"], IDENTITY)
            self.assertNotIn("tok-9", json.dumps(seen))
            self.assertNotIn("pw-9", json.dumps(seen))
            self.assertNotIn("k-9", json.dumps(seen))

        def test_9_repr_and_str_name_only_the_identity(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                seen = self.seen(runtime, {"serverAuthUser": USER})
            for text in (seen["repr"], seen["str"]):
                self.assertIn(IDENTITY, text)
                self.assertNotIn(EMAIL, text)
                self.assertNotIn(NAME, text)

    return (AuthUser,)


def main():
    global F, S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    spec = importlib.util.spec_from_file_location("_auth_user_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result = S.Result()
    workspace = HERE.parents[2] / ".omega" / "langgraph-auth-user"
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
    Path(args.out).resolve().write_text(json.dumps({"schema": "langgraph-auth-user-tests/1", "cases": result.rows}, indent=2) + "\n", encoding="utf-8")
    return 2 if any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR auth_user_fixture", flush=True)
        raise SystemExit(2)
