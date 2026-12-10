"""No `langgraph_auth_` key ever reaches a checkpoint saver, on either persistence backend.

A run with `serverAuthUser` hands the graph three per-invocation keys (`langgraph_auth_user`, `_user_id`,
`_permissions`). LangGraph's `get_checkpoint_metadata` copies every string `configurable` value into the checkpoint
metadata, so a saver that sees the config would persist the identity. The bridge strips the keys before each saver
write; this suite reads the STORAGE directly (SQLite files, or the deployment's Postgres schema through an admin
connection) and asserts the identity is in no stored row, while the node still saw all three keys at request time.

Run in both modes: plain, and with OMEGA_BRIDGE_TEST_POSTGRES=1 (a throwaway pgserver cluster). Deterministic graph and a
real Python child over HTTP only; no live provider, Studio or serve claim.
"""
from __future__ import annotations

import argparse
import ast
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sqlite3
import sys
import tempfile

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import _pg_reads as P  # noqa: E402

S = None
GRAPHS = {"probe": "./selected.py:probe", "plain": "./selected.py:plain"}
IDENTITY = "user-storage-4417"
PERMISSIONS = ["assistants:read", "threads:write"]
USER = {"identity": IDENTITY, "permissions": PERMISSIONS, "display": {"name": "Storage Person", "email": "storage@example.test"}}
FORBIDDEN = ("langgraph_auth_", IDENTITY, "assistants:read", "threads:write", "storage@example.test", "Storage Person")

# The node records only booleans: the keys' names and values must never become graph state, because state is stored.
SOURCE = '''from typing import TypedDict
from langchain_core.runnables import RunnableConfig
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class Probe(TypedDict):
    prompt: str
    first: dict
    answer: str
    last: dict

def look(config):
    conf = config["configurable"]
    user = conf.get("langgraph_auth_user")
    return {"user": user is not None and user["identity"] == "user-storage-4417",
            "user_id": conf.get("langgraph_auth_user_id") == "user-storage-4417",
            "permissions": conf.get("langgraph_auth_permissions") == ["assistants:read", "threads:write"]}

def first(state, config: RunnableConfig):
    return {"first": look(config)}

def ask(state, config: RunnableConfig):
    return {"answer": interrupt("question?")}

def last(state, config: RunnableConfig):
    return {"last": look(config)}

builder = StateGraph(Probe)
for name, node in (("first", first), ("ask", ask), ("last", last)):
    builder.add_node(name, node)
builder.add_edge(START, "first")
builder.add_edge("first", "ask")
builder.add_edge("ask", "last")
builder.add_edge("last", END)
probe = builder.compile()

plain_builder = StateGraph(Probe)
plain_builder.add_node("first", first)
plain_builder.add_node("last", last)
plain_builder.add_edge(START, "first")
plain_builder.add_edge("first", "last")
plain_builder.add_edge("last", END)
plain = plain_builder.compile()
'''
SEEN = {"user": True, "user_id": True, "permissions": True}
EMPTY = {"prompt": "p", "first": {}, "answer": "", "last": {}}


def send(runtime, thread, resume=None, input=None, user=USER, entry="probe"):
    value = {"runId": "storage-" + secrets.token_hex(12), "entryId": entry, "threadId": thread,
             "input": input if input is not None else EMPTY, "previous": None, "history": [], "resume": resume,
             "traceparent": "", "contentLane": True}
    if user is not None:
        value["serverAuthUser"] = user
    return runtime.request("POST", "runs", value)


def final_output(frames):
    return [frame for frame in frames if frame["kind"] == "final"][-1]["output"]


def text_of(value):
    """Every stored value as searchable text: bytes are decoded losslessly, structures as JSON."""
    if isinstance(value, (bytes, bytearray, memoryview)):
        return bytes(value).decode("latin-1")
    if isinstance(value, (dict, list)):
        return json.dumps(value, default=str)
    return str(value)


def sqlite_rows(root):
    """(table name, row text) for every row of every table in each thread's checkpoint database."""
    found = []
    for path in sorted((root / ".data").rglob("checkpoints.sqlite3")):
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
        try:
            for (table,) in connection.execute("select name from sqlite_master where type = 'table'").fetchall():
                for row in connection.execute(f'select * from "{table}"').fetchall():
                    found.append((table, " ".join(text_of(value) for value in row)))
        finally:
            connection.close()
    return found


def postgres_rows(root):
    """(table name, row text) for every checkpoint, write and blob row of the deployment schema, through the ADMIN
    connection (the test cluster's own superuser), not the child's role."""
    import psycopg
    harness = S.HARNESS
    admin = (Path(harness._PG["dir"].name) / "admin.uri").read_text().strip()
    schema = P.target(root / ".data")[1]
    found = []
    with psycopg.connect(admin, autocommit=True) as connection:
        for table in ("checkpoints", "checkpoint_writes", "checkpoint_blobs"):
            if connection.execute("select to_regclass(%s)", (f'"{schema}"."{table}"',)).fetchone()[0] is None:
                continue
            cursor = connection.execute(f'select * from "{schema}"."{table}"')
            for row in cursor.fetchall():
                found.append((table, " ".join(text_of(value) for value in row)))
    return found


def stored_rows(root):
    return postgres_rows(root) if P.is_pg() else sqlite_rows(root)


def saver_constructions(source):
    """Every saver construction in the adapter source: (function name, call text). A `from_conn_string` on a Store is
    not a saver; every other `from_conn_string`, and any AsyncSqliteSaver / AsyncPostgresSaver call, is."""
    tree = ast.parse(source)
    found = []

    def visit(node, owner):
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            owner = node.name
        if isinstance(node, ast.Call):
            callee = node.func
            text = ast.unparse(callee)
            name = callee.attr if isinstance(callee, ast.Attribute) else callee.id if isinstance(callee, ast.Name) else ""
            receiver = ast.unparse(callee.value) if isinstance(callee, ast.Attribute) else ""
            if name in ("AsyncSqliteSaver", "AsyncPostgresSaver") or (
                    name == "from_conn_string" and not receiver.endswith("Store")):
                found.append((owner, text))
        for child in ast.iter_child_nodes(node):
            visit(child, owner)

    visit(tree, "<module>")
    return found


def cases():
    class AuthUserStorage(S.Assertions):
        def run_probe(self, runtime, thread):
            status, frames = send(runtime, thread)
            self.assertEqual(status, 200)
            self.assertEqual(frames[-1]["kind"], "interrupt")
            status, frames = send(runtime, thread, resume="yes", user=USER)
            self.assertEqual(status, 200)
            return final_output(frames)

        def test_1_no_stored_row_holds_an_auth_key_or_the_identity(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.run_probe(runtime, "stored")
                rows = stored_rows(root)
            tables = {table for table, _ in rows}
            # Not vacuous: checkpoints and the interrupt's pending writes were really stored.
            self.assertIn("checkpoints", tables)
            self.assertTrue(any(table in ("writes", "checkpoint_writes") for table in tables), tables)
            for table, text in rows:
                for word in FORBIDDEN:
                    if word in text:
                        at = text.index(word)
                        self.fail(f"{word!r} stored in {table}: {text[max(0, at - 120):at + 80]!r}")

        def test_2_the_node_still_sees_all_three_keys_at_request_time(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                output = self.run_probe(runtime, "seen")
            self.assertEqual(output["first"], SEEN)
            self.assertEqual(output["last"], SEEN)

        def test_3_the_identity_is_not_stored_for_a_run_without_an_interrupt_either(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                status, frames = send(runtime, "plain", entry="plain")
                self.assertEqual(status, 200)
                self.assertEqual(final_output(frames)["first"], SEEN)
                rows = stored_rows(root)
            self.assertTrue(rows)
            for table, text in rows:
                self.assertNotIn("langgraph_auth_", text, table)
                self.assertNotIn(IDENTITY, text, table)

        def test_4_only_the_checkpointer_helpers_construct_a_saver(self):
            source = (HERE / "adapters" / "langgraph.py").read_text()
            outside = [(owner, call) for owner, call in saver_constructions(source)
                       if owner not in ("_checkpointer", "_auth_stripping_saver")]
            self.assertEqual(outside, [])
            self.assertTrue(any(owner == "_checkpointer" for owner, _ in saver_constructions(source)))

    return (AuthUserStorage,)


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    spec = importlib.util.spec_from_file_location("_auth_storage_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    classes = cases()
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result = S.Result()
    workspace = HERE.parents[2] / ".omega" / "langgraph-auth-user-storage"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    S.preflight(args)
                    P.bind(S)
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
    Path(args.out).resolve().write_text(json.dumps({"schema": "langgraph-auth-user-storage-tests/1", "cases": result.rows}, indent=2) + "\n",
                                        encoding="utf-8")
    return 2 if any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if all(row["status"] == "PASS" for row in result.rows) else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR auth_user_storage_fixture", flush=True)
        raise SystemExit(2)
