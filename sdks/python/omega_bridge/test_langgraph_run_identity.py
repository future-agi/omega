"""Cloud-only run-identity tests using the pinned real SDK and child.

LangGraph Platform runs carry run_id, thread_id, graph_id and assistant_id in config["configurable"]
(langgraph-api 0.18.3 langgraph_runtime_inmem/ops.py Runs.put merges them LAST, so they override
user-sent values), and runtime.server_info is built from assistant_id and graph_id (langgraph 1.2.22
pregel/main.py _build_server_info). The assistant id a graph gets by default is
uuid5(NAMESPACE_GRAPH, graph id) (langgraph_api/graph.py:57 and :91). Every expectation below is compared
with the same graph run by the native SDK; no oracle value is typed by hand except the public docs pair
`agent` -> fe096781-5601-53d2-b2f6-0d3403f7e9ca.
Run as a script with the same explicit bindings as test_langgraph_selection.py, with OMEGA_CLOUD_PROCESS_TESTS=1.
No model or external network.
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
import sqlite3
import sys

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
DOCS_PAIR = ("agent", "fe096781-5601-53d2-b2f6-0d3403f7e9ca")  # LangGraph docs, "background run" example
GRAPHS = {"agent": "./selected.py:agent"}
SOURCE = '''from typing import TypedDict
from langchain_core.runnables import RunnableConfig
from langgraph.graph import StateGraph, START, END
from langgraph.runtime import Runtime

class State(TypedDict):
    seen: dict

def read(state, config: RunnableConfig, runtime: Runtime):
    settings = config["configurable"]
    info = runtime.server_info
    return {"seen": {"identity": {key: settings.get(key) for key in ("thread_id", "run_id", "graph_id", "assistant_id")},
                     "server_info": None if info is None else {"assistant_id": info.assistant_id, "graph_id": info.graph_id,
                                                              "user": info.user}}}

builder = StateGraph(State)
builder.add_node("read", read)
builder.add_edge(START, "read")
builder.add_edge("read", END)
agent = builder.compile()
'''
FACTORY = SOURCE + '''
import json
from pathlib import Path

def make_agent(config):
    with Path(__file__).with_name("factory-calls.jsonl").open("a", encoding="utf-8") as calls:
        calls.write(json.dumps({key: config["configurable"].get(key) for key in ("thread_id", "run_id", "graph_id", "assistant_id")}) + "\\n")
    return agent
'''


def body(run_id, thread="stable", **extra):
    return {"runId": run_id, "entryId": "agent", "threadId": thread,
            "input": {}, "previous": None, "history": [], "resume": None,
            "traceparent": "", "contentLane": True, **extra}


def history(runtime, payload):
    """Plain JSON endpoints (history) are not SSE: read them raw."""
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
    try:
        connection.request("POST", "/omega-bridge/v1/threads/stable/history", json.dumps(payload).encode(),
                           {"Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
        response = connection.getresponse()
        return response.status, json.loads(response.read(1048577))
    finally:
        connection.close()


def checkpoint_metadata(root):
    """The thread's checkpoint metadata, oldest first, read from the child's own SQLite checkpoint file."""
    if P.is_pg():
        # Postgres mode: the deployment schema's checkpoints table (read-only, child URI only).
        return [row["metadata"] if isinstance(row["metadata"], dict) else json.loads(row["metadata"])
                for row in P.thread_checkpoint_rows(root / ".data", "stable") if row["checkpoint_ns"] == ""]
    databases = list(root.glob(".data/**/checkpoints.sqlite3"))
    assert len(databases) == 1
    with contextlib.closing(sqlite3.connect(databases[0])) as connection:
        return [json.loads(row[0]) for row in connection.execute(
            "select metadata from checkpoints where thread_id = 'stable' order by checkpoint_id")]


def native_seen(source, configurable):
    """The same graph, run by the native SDK with the platform's configurable; what the node saw."""
    namespace = {}
    exec(compile(source, "<native-oracle>", "exec"), namespace)
    return asyncio.run(namespace["agent"].ainvoke({}, {"configurable": configurable}))["seen"]


def cases():
    class RunIdentity(S.Assertions):
        def seen(self, runtime, run_id, thread="stable", **extra):
            status, frames = runtime.request("POST", "runs", body(run_id, thread, **extra))
            self.assertEqual(status, 200)
            return self.terminal(frames)["output"]["seen"]

        def test_node_config_carries_run_graph_and_default_assistant_ids(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                seen = self.seen(runtime, "identity-run")
                oracle = native_seen(SOURCE, {"thread_id": "stable", "run_id": "identity-run", "graph_id": DOCS_PAIR[0],
                                              "assistant_id": DOCS_PAIR[1]})
                self.assertEqual(seen["identity"], oracle["identity"])
                self.assertEqual(seen["identity"], {"thread_id": "stable", "run_id": "identity-run",
                                                    "graph_id": "agent", "assistant_id": DOCS_PAIR[1]})

        def test_runtime_server_info_matches_the_native_oracle_without_a_user(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                seen = self.seen(runtime, "info-run")
                oracle = native_seen(SOURCE, {"thread_id": "stable", "run_id": "info-run", "graph_id": "agent",
                                              "assistant_id": DOCS_PAIR[1]})
                self.assertEqual(seen["server_info"], oracle["server_info"])
                self.assertEqual(seen["server_info"], {"assistant_id": DOCS_PAIR[1], "graph_id": "agent", "user": None})

        def test_factory_receives_the_same_identity_keys(self):
            with S.project(FACTORY, {"agent": "./selected.py:make_agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                before = len((root / "factory-calls.jsonl").read_text().splitlines()) if (root / "factory-calls.jsonl").exists() else 0
                self.assertEqual(self.seen(runtime, "factory-run")["identity"]["run_id"], "factory-run")
                calls = [json.loads(line) for line in (root / "factory-calls.jsonl").read_text().splitlines()][before:]
                self.assertEqual(calls, [{"thread_id": "stable", "run_id": "factory-run", "graph_id": "agent",
                                          "assistant_id": DOCS_PAIR[1]}])

        def test_replay_carries_identity_with_its_own_run_id(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                self.seen(runtime, "first-run")
                status, rows = history(runtime, {"entryId": "agent", "limit": 10})
                self.assertEqual(status, 200)
                snapshots = [row for row in rows["checkpoints"] if row["next"] == ["read"]]
                self.assertEqual(len(snapshots), 1)
                status, frames = runtime.request("POST", "threads/stable/replay", {
                    "entryId": "agent", "runId": "replay-run", "checkpointId": snapshots[0]["checkpoint_id"],
                    "traceparent": "", "contentLane": True})
                self.assertEqual(status, 200)
                self.assertEqual(self.terminal(frames)["output"]["seen"]["identity"],
                                 {"thread_id": "stable", "run_id": "replay-run", "graph_id": "agent",
                                  "assistant_id": DOCS_PAIR[1]})

        def test_user_sent_identity_keys_are_overridden_as_the_platform_merges_them_last(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                seen = self.seen(runtime, "override-run", configurable={"run_id": "forged", "graph_id": "forged",
                                                                        "assistant_id": "forged"})
                self.assertEqual(seen["identity"], {"thread_id": "stable", "run_id": "override-run",
                                                    "graph_id": "agent", "assistant_id": DOCS_PAIR[1]})

        def test_stateless_run_has_thread_id_equal_to_run_id(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                status, frames = runtime.request("POST", "runs", body("stateless-run", None))
                self.assertEqual(status, 200)
                identity = self.terminal(frames)["output"]["seen"]["identity"]
                self.assertEqual(identity["thread_id"], "stateless-run")
                self.assertEqual(identity["run_id"], "stateless-run")
                self.assertEqual(identity["graph_id"], "agent")

        def test_checkpoint_metadata_matches_the_native_oracle(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                self.seen(runtime, "metadata-run")
                metadata = checkpoint_metadata(root)[-1]
            self.assertEqual({key: metadata.get(key) for key in ("run_id", "graph_id", "assistant_id")},
                             {"run_id": "metadata-run", "graph_id": "agent", "assistant_id": DOCS_PAIR[1]})

        def test_a_state_edit_is_not_a_run_and_writes_no_run_or_assistant_id(self):
            # The platform's threads.update config holds thread_id and graph_id only (langgraph_runtime_inmem/ops.py:1990-2008);
            # measured natively, an update checkpoint then carries graph_id and no run_id or assistant_id.
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                self.seen(runtime, "edit-base-run")
                edit = {"__omega_command__": {"update": {"seen": {"edited": True}}, "as_node": "read"}}
                status, frames = runtime.request("POST", "runs", body("edit-run", resume=edit))
                self.assertEqual(status, 200)
                self.terminal(frames, "final")
                updates = [row for row in checkpoint_metadata(root) if row.get("source") == "update"]
            self.assertEqual(len(updates), 1)
            self.assertEqual({key: updates[0].get(key) for key in ("run_id", "graph_id", "assistant_id")},
                             {"run_id": None, "graph_id": "agent", "assistant_id": None})

    class RunIdentityControls(S.Assertions):
        def test_paths_without_a_run_id_inject_nothing(self):
            # History, seed, store and copy read the checkpoint with runId None: their config stays thread_id only.
            config = S.ADAPTER._config({"threadId": "stable", "runId": None, "entryId": "agent", "configurable": {"x": 1}})
            self.assertEqual(config, {"configurable": {"x": 1, "thread_id": "stable"}})

        def test_reserved_auth_keys_stay_refused(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["agent"])
                for key in ("langgraph_auth_user", "langgraph_auth_user_id", "langgraph_auth_permissions", "thread_id"):
                    status, _ = runtime.request("POST", "runs", body("auth-" + key, configurable={key: "foreign"}))
                    self.assertEqual(status, 400)

    return RunIdentity, RunIdentityControls


def main():
    global S
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all", "red", "controls"), default="all")
    args = parser.parse_args()
    selection = Path(__file__).with_name("test_langgraph_selection.py")
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_identity_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-run-identity-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no model, external network or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"] + ("" if row["status"] == "PASS" else "  " + str(row["reason"])[:300]), flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR run_identity_fixture", flush=True)
        raise SystemExit(2)
