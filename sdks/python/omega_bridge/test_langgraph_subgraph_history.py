"""Cloud-only declared-subgraph history proof with the real pinned SDK/SQLite.

The hash-bound selection helper supplies the existing RuntimeChild and loopback
transport, not a replacement server. Native snapshot reads rebuild the graph
independently against the child's saved database, so SDK IDs are compared exactly.
No model, external network, Studio activation or deployment claim is involved.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import http.client
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys

import _pg_reads as P
from typing import TypedDict
from urllib.parse import quote

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
GRAPHS = {"chosen": "./selected.py:agent"}
OUTPUT = {"total": 4, "steps": ["input", "one", "two", "after"]}
SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int
    steps: list[str]

def one(state):
    return {"total": state["total"] + 1, "steps": state["steps"] + ["one"]}

def two(state):
    return {"total": state["total"] + 1, "steps": state["steps"] + ["two"]}

def after(state):
    return {"steps": state["steps"] + ["after"]}

leaf = StateGraph(State)
leaf.add_node("one", one)
leaf.add_node("two", two)
leaf.add_edge(START, "one")
leaf.add_edge("one", "two")
leaf.add_edge("two", END)
middle = StateGraph(State)
middle.add_node("leaf", leaf.compile())
middle.add_edge(START, "leaf")
middle.add_edge("leaf", END)
outer = StateGraph(State)
outer.add_node("nested", middle.compile())
outer.add_node("after", after)
outer.add_edge(START, "nested")
outer.add_edge("nested", "after")
outer.add_edge("after", END)
agent = outer.compile()
'''
RUNTIME_SOURCE = SOURCE.replace(
    'outer.add_node("nested", middle.compile())',
    'async def hidden(state):\n    return await middle.compile().ainvoke(state)\n'
    'outer.add_node("nested", hidden)')


class OracleState(TypedDict):
    total: int
    steps: list[str]


def native_graph(saver):
    """Independent declarations: no project, adapter or registry graph imports."""
    from langgraph.graph import StateGraph, START, END

    leaf = StateGraph(OracleState)
    leaf.add_node("one", lambda state: {
        "total": state["total"] + 1, "steps": state["steps"] + ["one"]})
    leaf.add_node("two", lambda state: {
        "total": state["total"] + 1, "steps": state["steps"] + ["two"]})
    leaf.add_edge(START, "one")
    leaf.add_edge("one", "two")
    leaf.add_edge("two", END)
    middle = StateGraph(OracleState)
    middle.add_node("leaf", leaf.compile())
    middle.add_edge(START, "leaf")
    middle.add_edge("leaf", END)
    outer = StateGraph(OracleState)
    outer.add_node("nested", middle.compile())
    outer.add_node("after", lambda state: {"steps": state["steps"] + ["after"]})
    outer.add_edge(START, "nested")
    outer.add_edge("nested", "after")
    outer.add_edge("after", END)
    return outer.compile(checkpointer=saver)



def opened_saver(database, *, sqlite=False):
    """Mode-selected saver: the deployment's Postgres schema for bridge-owned paths in PG mode, else SQLite
    (always SQLite when `sqlite` is set: the in-process adapter has no Postgres target)."""
    if P.is_pg() and not sqlite and P.target(database) is not None:
        return P.saver(database)
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    return AsyncSqliteSaver.from_conn_string(str(database))

async def namespaces(database, thread="stable", *, sqlite=False):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database, sqlite=sqlite) as saver:
        rows = saver.alist({"configurable": {"thread_id": thread}})
        try:
            return sorted({item.config["configurable"]["checkpoint_ns"]
                           async for item in rows
                           if item.config["configurable"]["checkpoint_ns"]})
        finally:
            await rows.aclose()


async def native_history(database, namespace="", thread="stable", limit=100, *, sqlite=False):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database, sqlite=sqlite) as saver:
        graph = native_graph(saver)
        rows = graph.aget_state_history(
            {"configurable": {"thread_id": thread, "checkpoint_ns": namespace}}, limit=limit)
        try:
            result = [{"checkpoint_id": item.config["configurable"]["checkpoint_id"],
                       "parent_checkpoint_id": (None if item.parent_config is None else
                                                item.parent_config["configurable"]["checkpoint_id"]),
                       "checkpoint_ns": item.config["configurable"]["checkpoint_ns"],
                       "next": list(item.next), "values": item.values}
                      async for item in rows]
        finally:
            await rows.aclose()
    return json.loads(json.dumps(result, allow_nan=False))


async def native_anchors(database, namespace, thread="stable"):
    """Per snapshot of a declared child namespace: its id, the ROOT checkpoint its subgraph ran from (metadata parents[""]), created_at."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        graph = native_graph(saver)
        rows = graph.aget_state_history({"configurable": {"thread_id": thread, "checkpoint_ns": namespace}})
        try:
            return [{"checkpoint_id": item.config["configurable"]["checkpoint_id"],
                     "root_checkpoint_id": item.metadata["parents"][""], "created_at": item.created_at} async for item in rows]
        finally:
            await rows.aclose()


async def native_children(database, thread="stable"):
    """Per ROOT checkpoint: the declared children (task name, raw ns) its tasks carry, from the SDK's own get_state(subgraphs=True)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        graph = native_graph(saver)
        rows = graph.aget_state_history({"configurable": {"thread_id": thread, "checkpoint_ns": ""}})
        try:
            roots = [item async for item in rows]
        finally:
            await rows.aclose()
        found = {}
        for item in roots:
            snapshot = await graph.aget_state(item.config, subgraphs=True)
            found[item.config["configurable"]["checkpoint_id"]] = [
                {"name": task.name, "checkpoint_ns": task.state.config["configurable"]["checkpoint_ns"]}
                for task in snapshot.tasks if hasattr(task.state, "config")]
        return found


async def native_preflight(database):
    async with opened_saver(database) as saver:
        output = await native_graph(saver).ainvoke(
            S.INPUT, {"configurable": {"thread_id": "stable"}}, durability="sync")
    children = await namespaces(database)
    histories = [await native_history(database, namespace) for namespace in children]
    if (output != OUTPUT or len(children) != 2
            or sorted(namespace.count("|") for namespace in children) != [0, 1]
            or any(len(rows) < 3 for rows in histories)):
        raise RuntimeError("native_declared_subgraph_history_unavailable")
    return {"output": output, "namespace_depths": [0, 1],
            "history_counts": [len(rows) for rows in histories]}


def directory(root, entry="chosen", thread="stable"):
    digest = lambda value: hashlib.sha256(value.encode()).hexdigest()
    return root / ".data" / "adapters" / digest(entry) / "threads" / digest(thread)


async def project_history(database, namespace):
    """aget_state_history of the PROJECT graph (the runtime-created child is not in the declared oracle graph)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    agent = importlib.import_module("selected").agent
    async with opened_saver(database) as saver:
        graph = agent.copy(update={"checkpointer": saver, "channels": dict(agent.channels)})
        rows = graph.aget_state_history({"configurable": {"thread_id": "stable", "checkpoint_ns": namespace}}, limit=100)
        try:
            return [{"checkpoint_id": item.config["configurable"]["checkpoint_id"],
                     "parent_checkpoint_id": (None if item.parent_config is None else
                                              item.parent_config["configurable"]["checkpoint_id"]),
                     "checkpoint_ns": item.config["configurable"]["checkpoint_ns"],
                     "next": list(item.next), "values": item.values} async for item in rows]
        finally:
            await rows.aclose()


def history(runtime, namespace=None, thread="stable", entry="chosen", limit=100, anchors=None, children_of=None):
    body = {"entryId": entry, "limit": limit}
    if children_of is not None:
        body["childrenOf"] = children_of
    if namespace is not None:
        body["checkpoint_ns"] = namespace
    if anchors is not None:
        body["anchors"] = anchors
    # RuntimeChild.request treats every successful POST as SSE; history is bounded JSON.
    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=15)
    try:
        connection.request("POST", "/omega-bridge/v1/threads/" + quote(thread, safe="") + "/history",
                           json.dumps(body).encode(), {"Authorization": "Bearer " + runtime.token,
                                                       "Content-Type": "application/json"})
        response = connection.getresponse()
        payload = response.read(1048577)
        if len(payload) > 1048576 or not response.getheader("Content-Type", "").startswith("application/json"):
            raise AssertionError("invalid_history_json_transport")
        return response.status, json.loads(payload)
    finally:
        connection.close()


def seed_in_process(graph, leaf):
    """PG mode only: the in-process adapter calls below have no Postgres target (only the child does), so they
    read `leaf`'s SQLite files. Seed those with the same run the child made; SQLite mode already has them."""
    if P.is_pg():
        state = {**S.HARNESS.thread_state(leaf), "entryId": "chosen", "threadId": "stable"}
        frames = asyncio.run(S.HARNESS.collect(S.ADAPTER, graph, S.INPUT, state))
        if S.HARNESS.terminal(frames)["output"] != OUTPUT:
            raise AssertionError("in_process_seed_failed")


def cases():
    class SubgraphHistory(S.Assertions):
        def seed(self, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = S.request(runtime, "chosen")
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})

        def test_declared_namespace_http_matches_native_ids_order_and_limit(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                database = directory(root) / "checkpoints.sqlite3"
                children = asyncio.run(namespaces(database))
                self.assertEqual(sorted(ns.count("|") for ns in children), [0, 1])
                for namespace in children:
                    expected = asyncio.run(native_history(database, namespace))
                    self.assertGreaterEqual(len(expected), 3)
                    self.assertTrue(all(row["checkpoint_ns"] == namespace for row in expected))
                    ids = {row["checkpoint_id"] for row in expected}
                    self.assertTrue(all(row["parent_checkpoint_id"] is None or
                                        row["parent_checkpoint_id"] in ids for row in expected))
                    for limit in (1, 2, 100):
                        status, body = history(runtime, namespace, limit=limit)
                        self.assertEqual(status, 200, "declared_namespace_history_refused")
                        self.assertEqual(body, {"entryId": "chosen", "threadId": "stable",
                                                "checkpoints": expected[:limit]})

        def test_declared_namespace_history_survives_child_restart(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as first:
                    self.seed(first)
                    pid = first.process.pid
                self.assertIsNotNone(first.process.poll())
                database = directory(root) / "checkpoints.sqlite3"
                children = asyncio.run(namespaces(database))
                self.assertEqual(len(children), 2)
                expected = {ns: asyncio.run(native_history(database, ns)) for ns in children}
                with S.child(root) as restarted:
                    self.assertNotEqual(restarted.process.pid, pid)
                    self.ready(restarted, ["chosen"])
                    for namespace in children:
                        status, body = history(restarted, namespace)
                        self.assertEqual(status, 200, "reopened_declared_namespace_refused")
                        self.assertEqual(body["checkpoints"], expected[namespace])

        def test_direct_adapter_declared_namespace_keeps_native_snapshot_fields(self):
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.seed(runtime)
                graph = importlib.import_module("selected").agent
                channels, originals = graph.channels, dict(graph.channels)
                leaf = directory(root)
                database = leaf / "checkpoints.sqlite3"
                seed_in_process(graph, leaf)
                children = asyncio.run(namespaces(database, sqlite=True))
                self.assertEqual(len(children), 2)
                for namespace in children:
                    state = {**S.HARNESS.thread_state(leaf), "entryId": "chosen",
                             "threadId": "stable", "checkpoint_ns": namespace}
                    try:
                        actual = asyncio.run(S.ADAPTER.native_history(graph, state, limit=2))
                    except ValueError:
                        self.fail("direct_declared_namespace_history_refused")
                    self.assertEqual(actual, asyncio.run(native_history(database, namespace, limit=2, sqlite=True)))
                self.assertIsNone(graph.checkpointer)
                self.assertIs(graph.channels, channels)
                for key, value in originals.items():
                    self.assertIs(channels[key], value)

        def test_explicit_empty_namespace_preserves_root_history(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                self.assertEqual(history(runtime, ""), history(runtime))
                self.assertEqual(history(runtime, "", limit=1), history(runtime, limit=1))

    class SubgraphHistoryControls(S.Assertions):
        def seed(self, runtime):
            self.ready(runtime, ["chosen"])
            status, frames = S.request(runtime, "chosen")
            self.assertEqual(status, 200)
            self.assertEqual(self.terminal(frames), {"kind": "final", "output": OUTPUT})

        def assert_refused(self, result):
            # Shape errors are 400; SDK/namespace lookup errors retain the fixed 500 style.
            status, body = result
            self.assertIn(status, (400, 500))
            self.assertEqual(body, {"error": "checkpoint_history_invalid_request" if status == 400
                                    else "checkpoint_history_failed"})

        def test_omitted_root_history_retains_native_order_limit_and_no_create(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertEqual(history(runtime), (200, {"entryId": "chosen", "threadId": "stable",
                                                          "checkpoints": []}))
                self.assertEqual(list((root / ".data").iterdir()), [])
                self.seed(runtime)
                database = directory(root) / "checkpoints.sqlite3"
                for limit in (1, 2, 100):
                    status, body = history(runtime, limit=limit)
                    self.assertEqual(status, 200)
                    self.assertEqual(body["checkpoints"], asyncio.run(native_history(database, limit=limit)))
                    self.assertTrue(all(row["checkpoint_ns"] == "" for row in body["checkpoints"]))

        def test_malformed_namespace_and_other_request_refusals_are_retained(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                valid = {"entryId": "chosen", "limit": 2}
                bodies = [{**valid, "checkpoint_ns": value} for value in
                          (None, True, 1, 1.0, [], {}, "nested:\n", "nested:\x00", "x" * 1025)]
                bodies += [{**valid, key: "caller-selected"} for key in
                           ("dataDir", "threadId", "configurable", "extra")]
                bodies += [{**valid, "limit": value} for value in (0, 101, True, "2")]
                for body in bodies:
                    self.assertEqual(runtime.request("POST", "threads/stable/history", body),
                                     (400, {"error": "checkpoint_history_invalid_request"}))
                self.assertEqual(list((root / ".data").iterdir()), [])

        def test_unknown_namespace_and_foreign_thread_never_fall_back_to_root(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                database = directory(root) / "checkpoints.sqlite3"
                children = asyncio.run(namespaces(database))
                self.assertEqual(len(children), 2)
                for namespace in ("missing:task", "nested:not-persisted", children[0] + "|hidden:task"):
                    self.assert_refused(history(runtime, namespace))
                self.assert_refused(history(runtime, children[0], thread="never-run"))
                self.assertFalse(directory(root, thread="never-run").exists())
                self.assertEqual(history(runtime)[0], 200)

        def test_runtime_created_namespace_history_equals_native_when_persisted(self):
            # FLIPPED from "refused": a runtime namespace this thread persisted reads like aget_state_history.
            with S.project(RUNTIME_SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.seed(runtime)
                database = directory(root) / "checkpoints.sqlite3"
                children = asyncio.run(namespaces(database))
                self.assertTrue(children, "runtime_namespace_control_did_not_persist")
                for namespace in children:
                    status, body = history(runtime, namespace)
                    self.assertEqual(status, 200)
                    self.assertEqual(body["checkpoints"], asyncio.run(project_history(database, namespace)))
                    self.assertTrue(body["checkpoints"])
                self.assert_refused(history(runtime, "nothing:foreign-task"))
                self.assertEqual(history(runtime)[0], 200)

        def test_declared_namespace_replays_through_the_adapter_instead_of_refusing(self):  # flipped by #8970: native replays a declared child's checkpoint
            with S.project(SOURCE, GRAPHS) as root:
                with S.child(root) as runtime:
                    self.seed(runtime)
                leaf = directory(root)
                database = leaf / "checkpoints.sqlite3"
                graph = importlib.import_module("selected").agent
                seed_in_process(graph, leaf)
                namespace = asyncio.run(namespaces(database, sqlite=True))[0]
                child_id = asyncio.run(native_history(database, namespace, sqlite=True))[0]["checkpoint_id"]
                state = {**S.HARNESS.thread_state(leaf), "entryId": "chosen",
                         "threadId": "stable", "checkpoint_ns": namespace}

                async def replay():
                    stream = S.ADAPTER.replay(graph, None, state, checkpoint_id=child_id)
                    try:
                        return [frame async for frame in stream]
                    finally:
                        await stream.aclose()

                frames = asyncio.run(replay())
                self.assertEqual(frames[-1]["kind"], "final")

    class SubgraphAnchors(S.Assertions):
        def test_anchors_flag_adds_the_root_checkpoint_and_created_at_to_each_declared_namespace_item(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                status, frames = S.request(runtime, "chosen")
                self.assertEqual(status, 200)
                database = directory(root) / "checkpoints.sqlite3"
                for namespace in asyncio.run(namespaces(database)):
                    plain = asyncio.run(native_history(database, namespace))
                    anchored = asyncio.run(native_anchors(database, namespace))
                    status, body = history(runtime, namespace, anchors=True)
                    self.assertEqual(status, 200, "anchored_history_refused")
                    self.assertEqual(body["checkpoints"], [{**row, "root_checkpoint_id": mark["root_checkpoint_id"], "created_at": mark["created_at"]}
                                                           for row, mark in zip(plain, anchored)])
                    self.assertTrue(all(isinstance(row["root_checkpoint_id"], str) and row["root_checkpoint_id"] for row in body["checkpoints"]))

        def test_anchors_are_refused_for_the_root_namespace_and_for_non_booleans(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                S.request(runtime, "chosen")
                child = asyncio.run(namespaces(directory(root) / "checkpoints.sqlite3"))[0]
                for namespace, value in ((None, True), ("", True), (child, "yes"), (child, 1), (child, False)):
                    status, body = history(runtime, namespace, anchors=value)
                    self.assertEqual((status, body), (400, {"error": "checkpoint_history_invalid_request"}), repr((namespace, value)))

        def test_without_anchors_the_namespaced_item_keeps_exactly_the_native_snapshot_fields(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                S.request(runtime, "chosen")
                child = asyncio.run(namespaces(directory(root) / "checkpoints.sqlite3"))[0]
                status, body = history(runtime, child)
                self.assertEqual(status, 200)
                self.assertTrue(all(set(row) == {"checkpoint_id", "parent_checkpoint_id", "checkpoint_ns", "next", "values"} for row in body["checkpoints"]))

    class SubgraphChildren(S.Assertions):
        def test_children_of_a_root_checkpoint_name_its_declared_child_namespaces_like_native(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                S.request(runtime, "chosen")
                expected = asyncio.run(native_children(directory(root) / "checkpoints.sqlite3"))
                self.assertTrue(any(expected.values()), "oracle_found_no_children")
                for checkpoint, children in expected.items():
                    status, body = history(runtime, children_of=checkpoint)
                    self.assertEqual(status, 200, "children_of_refused")
                    self.assertEqual(body["children"], children)
                    self.assertEqual(body["checkpoints"], [])

        def test_children_of_refuses_unknown_ids_non_text_and_a_namespace_or_anchors(self):
            with S.project(SOURCE, GRAPHS) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                S.request(runtime, "chosen")
                child = asyncio.run(namespaces(directory(root) / "checkpoints.sqlite3"))[0]
                for kwargs in ({"children_of": 5}, {"children_of": ""}, {"children_of": "x", "namespace": child},
                               {"children_of": "x", "anchors": True}):
                    status, body = history(runtime, **kwargs)
                    self.assertEqual((status, body), (400, {"error": "checkpoint_history_invalid_request"}), repr(kwargs))
                status, body = history(runtime, children_of="no-such-checkpoint")
                self.assertEqual(status, 500, "unknown_root_checkpoint_is_not_an_answer")

    return SubgraphHistory, SubgraphHistoryControls, SubgraphAnchors, SubgraphChildren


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
    spec = importlib.util.spec_from_file_location("_subgraph_history_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls, anchors, children = cases()
    classes = (red, anchors, children) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red, anchors, children)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native_rows = S.Result(), {}, {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            if versions["aiosqlite"] != "0.22.1":
                raise RuntimeError("aiosqlite_binding_failed")
            with S.project() as root:
                native_rows = asyncio.run(native_preflight(root / "native-preflight.sqlite3"))
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-subgraph-history-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_history_oracle": native_rows,
              "scope": "installed Python child and direct adapter; deterministic real SDK; no Studio or deployment claim",
              "all_pass": valid and all(row["status"] == "PASS" for row in result.rows)}
    for row in result.rows:
        print(row["status"] + " " + row["id"], flush=True)
    out = Path(args.out).resolve()
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    return 2 if not valid or any(row["status"] == "SETUP_ERROR" for row in result.rows) else 0 if record["all_pass"] else 1


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception:
        print("SETUP_ERROR subgraph_history_fixture", flush=True)
        raise SystemExit(2)
