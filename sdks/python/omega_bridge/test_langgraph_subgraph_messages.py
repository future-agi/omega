"""Deterministic subgraph message attribution through the real Python child.

Uses the pinned model_standin.py and native LangGraph messages-only stream as
an independent oracle. No provider, keys, external network, Studio or deployment
claim. Task IDs are checked against each run's SQLite checkpoints, not compared
across runs. All generated workspaces live under the repository's .omega tree.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import tempfile
from typing import TypedDict

import _pg_reads as P

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
MODEL_SHA256 = "1baf018eac98b6e0176c7a03688b09cba6250003b043956e191675b703b5137e"
S = None
PROMPT = "subgraph-message-fixture"
INPUT = {"prompt": PROMPT, "first": "", "second": "", "root": ""}
GRAPHS = {"chosen": "./selected.py:agent"}
SOURCE_HEAD = '''from typing import TypedDict
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    prompt: str
    first: str
    second: str
    root: str

model = init_chat_model("fixture-model")
def first(state):
    return {"first": model.invoke([HumanMessage(content=state["prompt"])]).content}
def second(state):
    return {"second": model.invoke([HumanMessage(content=state["prompt"] + ":second")]).content}
def root_call(state):
    return {"root": model.invoke([HumanMessage(content=state["prompt"] + ":root")]).content}

inner = StateGraph(State)
inner.add_node("first", first)
inner.add_node("second", second)
inner.add_edge(START, "first")
inner.add_edge("first", "second")
inner.add_edge("second", END)
agent = inner.compile()
'''


def source(depth=1, mixed=False):
    text = SOURCE_HEAD
    if depth == 2:
        text += '''
middle = StateGraph(State)
middle.add_node("leaf", agent)
middle.add_edge(START, "leaf")
middle.add_edge("leaf", END)
agent = middle.compile()
'''
    if depth:
        text += '''
outer = StateGraph(State)
outer.add_node("nested", agent)
outer.add_edge("nested", END)
'''
        text += ('''outer.add_node("root", root_call)
outer.add_edge(START, "root")
outer.add_edge("root", "nested")
''' if mixed else 'outer.add_edge(START, "nested")\n')
        text += "agent = outer.compile()\n"
    return text


def runtime_source(declared=False):
    text = '''from typing import TypedDict
from langchain.chat_models import init_chat_model
from langchain_core.messages import HumanMessage
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    prompt: str
    messages: list

async def runtime_graph(state):
    # Build inside the running node: no compiled child exists during discovery.
    def answer(state):
        model = init_chat_model("fixture-model")
        return {"messages": [model.invoke([HumanMessage(content=state["prompt"])])]}
    hidden = StateGraph(State)
    hidden.add_node("answer", answer)
    hidden.add_edge(START, "answer")
    hidden.add_edge("answer", END)
    return await hidden.compile().ainvoke(state)

builder = StateGraph(State)
builder.add_node("runtime", runtime_graph)
builder.add_edge(START, "runtime")
builder.add_edge("runtime", END)
agent = builder.compile()
'''
    if declared:
        text += '''outer = StateGraph(State)
outer.add_node("nested", agent)
outer.add_edge(START, "nested")
outer.add_edge("nested", END)
agent = outer.compile()
'''
    return text


async def native_runtime_messages(graph):
    """SDK-only stream proves the runtime-created child's LLM really emits text."""
    rows = []
    stream = graph.astream(INPUT, subgraphs=True, stream_mode="messages", version="v1")
    try:
        async for namespace, (message, _) in stream:
            if message.content:
                rows.append({"namespace": list(namespace), "text": message.content})
    finally:
        await stream.aclose()
    return rows


def opened_saver(database):
    """The bridge's own store in Postgres mode; the SDK's sqlite file otherwise (and for native oracle files)."""
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    if P.is_pg() and Path(database).name == "checkpoints.sqlite3":
        return P.saver(database)
    return AsyncSqliteSaver.from_conn_string(str(database))


async def selected_checkpoint(database, graph, node):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        graph = graph.copy(update={"checkpointer": saver, "channels": dict(graph.channels)})
        history = graph.aget_state_history({"configurable": {"thread_id": "stable"}})
        try:
            ids = [row.config["configurable"]["checkpoint_id"] async for row in history
                   if row.next == (node,)]
        finally:
            await history.aclose()
    if len(ids) != 1:
        raise AssertionError("subgraph_message_replay_checkpoint_missing")
    return ids[0]


def replay_request(runtime, checkpoint):
    return runtime.request("POST", "threads/stable/replay", {
        "entryId": "chosen", "runId": "subgraph-messages-" + secrets.token_hex(12),
        "checkpointId": checkpoint, "traceparent": "", "contentLane": True,
    })


def reply(prompt):
    # Independent fixed stand-in specification, not adapter text extraction.
    return "first=" + hashlib.sha256(prompt.encode()).hexdigest() + ";users=1"


def chunks(prompt):
    text = reply(prompt)
    midpoint = len(text) // 2
    return [text[:midpoint], text[midpoint:]]


def expected_output(mixed=False):
    return {"prompt": PROMPT, "first": reply(PROMPT), "second": reply(PROMPT + ":second"),
            "root": reply(PROMPT + ":root") if mixed else ""}


def normalized(rows):
    return [{"namespace": [part.partition(":")[0] for part in row["namespace"]],
             "text": row["text"]} for row in rows]


class OracleState(TypedDict):
    prompt: str
    first: str
    second: str
    root: str


async def saved_namespaces(database, thread="stable"):
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

    async with opened_saver(database) as saver:
        rows = saver.alist({"configurable": {"thread_id": thread}})
        try:
            return sorted({item.config["configurable"]["checkpoint_ns"] async for item in rows})
        finally:
            await rows.aclose()


async def native_oracle(database, depth=1, mixed=False):
    """SDK-only construction; never imports project source or calls the adapter."""
    from langchain.chat_models import init_chat_model
    from langchain_core.messages import HumanMessage
    from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver
    from langgraph.graph import StateGraph, START, END

    model = init_chat_model("fixture-model")

    def first(state):
        result = model.invoke([HumanMessage(content=state["prompt"])])
        return {"first": result.content}

    def second(state):
        result = model.invoke([HumanMessage(content=state["prompt"] + ":second")])
        return {"second": result.content}

    def root_call(state):
        result = model.invoke([HumanMessage(content=state["prompt"] + ":root")])
        return {"root": result.content}

    builder = StateGraph(OracleState)
    builder.add_node("first", first)
    builder.add_node("second", second)
    builder.add_edge(START, "first")
    builder.add_edge("first", "second")
    builder.add_edge("second", END)
    if depth == 2:
        middle = StateGraph(OracleState)
        middle.add_node("leaf", builder.compile())
        middle.add_edge(START, "leaf")
        middle.add_edge("leaf", END)
        builder = middle
    if depth:
        outer = StateGraph(OracleState)
        outer.add_node("nested", builder.compile())
        outer.add_edge("nested", END)
        if mixed:
            outer.add_node("root", root_call)
            outer.add_edge(START, "root")
            outer.add_edge("root", "nested")
        else:
            outer.add_edge(START, "nested")
        builder = outer
    rows, metadata_matches = [], True
    async with AsyncSqliteSaver.from_conn_string(str(database)) as saver:
        graph = builder.compile(checkpointer=saver)
        config = {"configurable": {"thread_id": "stable"}}
        stream = graph.astream(INPUT, config=config, subgraphs=True,
                               stream_mode="messages", version="v1", durability="sync")
        try:
            async for namespace, (message, metadata) in stream:
                # This fixture has only ordinary declared nodes: metadata's last
                # component is the model-calling node, not its enclosing graph.
                metadata_matches &= list(namespace) == metadata["langgraph_checkpoint_ns"].split("|")[:-1]
                if message.content:
                    if not isinstance(message.content, str):
                        raise RuntimeError("native_fixture_requires_string_chunks")
                    rows.append({"namespace": list(namespace), "text": message.content})
        finally:
            await stream.aclose()
        output = (await graph.aget_state(config)).values
    return {"messages": rows, "output": output, "metadata_matches": metadata_matches,
            "saved_namespaces": await saved_namespaces(database)}


def request(runtime, content=True):
    return runtime.request("POST", "runs", {
        "runId": "subgraph-messages-" + secrets.token_hex(12), "entryId": "chosen",
        "threadId": "stable", "input": INPUT, "previous": None, "history": [],
        "resume": None, "traceparent": "", "contentLane": content,
    })


def database(root):
    digest = lambda value: hashlib.sha256(value.encode()).hexdigest()
    return root / ".data" / "adapters" / digest("chosen") / "threads" / digest("stable") / "checkpoints.sqlite3"


def cases():
    class SubgraphMessages(S.Assertions):
        def test_registry_rejects_malformed_message_namespaces(self):
            for namespace in (None, True, "nested:task", {}, [1], [None], [["nested:task"]],
                              [""], ["nested"], ["nested:"], [":task"], ["nested:task|leaf:task"],
                              ["nested:ta\nsk"], ["nested:ta\x00sk"],
                              ["n:" + "x" * 1023], ["n:" + "x" * 510, "m:" + "x" * 510]):
                with self.assertRaises(ValueError):
                    S.REGISTRY.validate_frame({"kind": "message", "text": "token", "namespace": namespace})

        def check_run(self, depth=1, mixed=False):
            with S.project(source(depth, mixed), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", depth, mixed))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})
                self.assertEqual(oracle["output"], expected_output(mixed))
                self.assertTrue(oracle["metadata_matches"])
                actual = [frame for frame in frames if frame["kind"] == "message"]
                self.assertEqual(len(actual), 6 if mixed else 4, "no missing, duplicate or final-fallback tokens")
                rows = []
                for frame, expected in zip(actual, oracle["messages"], strict=True):
                    if expected["namespace"]:
                        self.assertIn("namespace", frame, "subgraph message lost its raw SDK namespace")
                        ns = frame["namespace"]
                        self.assertIsInstance(ns, list)
                        self.assertEqual(len(ns), depth)
                        for part in ns:
                            self.assertIsInstance(part, str)
                            self.assertTrue(part.isprintable() and "|" not in part)
                            name, separator, task_id = part.partition(":")
                            self.assertTrue(name and separator and task_id)
                    else:
                        self.assertNotIn("namespace", frame, "root message wire shape changed")
                    rows.append({"namespace": frame.get("namespace", []), "text": frame["text"]})
                self.assertEqual(normalized(rows), normalized(oracle["messages"]), "native token/path order differs")
                # Raw task IDs differ across runs; prove each bridge path exists
                # in THAT child's persisted SDK namespace, not merely a regex.
                persisted = asyncio.run(saved_namespaces(database(root)))
                actual_paths = {"|".join(row["namespace"]) for row in rows if row["namespace"]}
                expected_depth = {ns for ns in persisted if ns and ns.count("|") == depth - 1}
                self.assertTrue(expected_depth)
                self.assertEqual(actual_paths, expected_depth)
                for frame in frames:
                    S.REGISTRY.validate_frame(frame)

        def test_declared_subgraph_tokens_match_native_order_output_and_raw_namespace(self):
            self.check_run()

        def test_deep_declared_subgraph_preserves_all_raw_namespace_components(self):
            self.check_run(depth=2)

        def test_root_and_subgraph_tokens_keep_distinct_attribution_in_native_order(self):
            self.check_run(mixed=True)

        def check_runtime_child(self, declared=False, replay=False):
            with S.project(runtime_source(declared), GRAPHS) as root:
                graph = importlib.import_module("selected").agent
                children = dict(graph.get_subgraphs())
                self.assertEqual(set(children), {"nested"} if declared else set())
                if declared:
                    self.assertEqual(list(children["nested"].get_subgraphs()), [])
                native = asyncio.run(native_runtime_messages(graph))
                path = ["nested", "runtime"] if declared else ["runtime"]
                self.assertEqual(normalized(native), [
                    {"namespace": path, "text": token} for token in chunks(PROMPT)])
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                    self.terminal(frames)
                    if replay:
                        checkpoint = asyncio.run(selected_checkpoint(
                            database(root), graph, "nested" if declared else "runtime"))
                        status, frames = replay_request(runtime, checkpoint)
                        self.assertEqual(status, 200)
                    # Returning the actual AI message to root state also exercises
                    # the final-state fallback, not just the namespace filter.
                    output = self.terminal(frames)["output"]
                    self.assertEqual(output["prompt"], PROMPT)
                    self.assertEqual([message["content"] for message in output["messages"]], [reply(PROMPT)])
                    # Flipped: a runtime-built child streams like any subgraph (SDK subgraphs=True), with its namespace.
                    rows = [{"namespace": frame.get("namespace", []), "text": frame["text"]}
                            for frame in frames if frame["kind"] == "message"]
                    self.assertEqual(normalized(rows), normalized(native))
                    for frame in frames:
                        S.REGISTRY.validate_frame(frame)

        def test_runtime_created_child_llm_text_is_published_with_namespace_without_root_fallback(self):
            self.check_runtime_child()

        def test_runtime_created_child_inside_declared_subgraph_is_published(self):
            self.check_runtime_child(declared=True)

        def test_replay_runtime_created_child_llm_text_is_published_with_namespace_without_root_fallback(self):
            self.check_runtime_child(replay=True)

        def test_replay_runtime_created_child_inside_declared_subgraph_is_published(self):
            self.check_runtime_child(declared=True, replay=True)

    class SubgraphMessageControls(S.Assertions):
        def test_replay_declared_subgraph_preserves_native_chunks_and_namespace(self):
            for depth in (1, 2):
                with S.project(source(depth), GRAPHS) as root:
                    oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", depth))
                    graph = importlib.import_module("selected").agent
                    with S.child(root) as runtime:
                        self.ready(runtime, ["chosen"])
                        status, frames = request(runtime)
                        self.assertEqual(status, 200)
                        self.terminal(frames)
                        checkpoint = asyncio.run(selected_checkpoint(database(root), graph, "nested"))
                        status, frames = replay_request(runtime, checkpoint)
                        self.assertEqual(status, 200)
                        self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})
                    rows = [{"namespace": frame.get("namespace", []), "text": frame["text"]}
                            for frame in frames if frame["kind"] == "message"]
                    self.assertEqual(normalized(rows), normalized(oracle["messages"]))
                    persisted = asyncio.run(saved_namespaces(database(root)))
                    for row in rows:
                        self.assertEqual(len(row["namespace"]), depth)
                        self.assertIn("|".join(row["namespace"]), persisted)
                    for frame in frames:
                        S.REGISTRY.validate_frame(frame)

        def test_registry_preserves_optional_namespace_and_root_wire_bytes(self):
            for namespace in ([], ["nested:task"], ["nested:task", "leaf:child-task"],
                              ["node with spaces:task", "葉:child"], ["n:" + "x" * 1022]):
                body = {"text": "token", "namespace": namespace}
                self.assertEqual(S.REGISTRY.validate_frame({"kind": "message", **body}), ("message", body))
            kind, body = S.REGISTRY.validate_frame({"kind": "message", "text": "root"})
            self.assertEqual(kind, "message")
            self.assertEqual(json.dumps(body).encode(), b'{"text": "root"}')

        def test_content_lane_false_emits_no_messages_or_text_in_updates(self):
            with S.project(source(), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3"))
                self.assertEqual(len(oracle["messages"]), 4)
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime, content=False)
                    self.assertEqual(status, 200)
                    self.assertEqual(self.terminal(frames), {"kind": "final", "output": oracle["output"]})
                self.assertFalse(any(frame["kind"] == "message" for frame in frames))
                updates = [frame for frame in frames if frame["kind"] == "update"]
                self.assertEqual(len(updates), 3)
                self.assertTrue(updates[0]["node"].startswith("nested.first."))
                self.assertTrue(updates[1]["node"].startswith("nested.second."))
                self.assertEqual(updates[2]["node"], "nested")
                for frame in updates:
                    self.assertEqual(set(frame), {"kind", "node", "data"})
                    self.assertEqual(frame["data"], {"event": "graph_update"})
                serialized = json.dumps(updates)
                for token in [PROMPT, *chunks(PROMPT), *chunks(PROMPT + ":second")]:
                    self.assertNotIn(token, serialized)
                self.assertEqual(len(frames), 4, "only marker updates and the final state are permitted")

        def test_root_only_serialized_message_frames_are_byte_identical(self):
            # Golden pre-change order and exact keys; root must NOT gain even an
            # empty namespace field. Empty SDK end chunks remain omitted.
            expected = [
                *({"kind": "message", "text": token} for token in chunks(PROMPT)),
                {"kind": "update", "node": "first", "data": {"event": "graph_update"}},
                *({"kind": "message", "text": token} for token in chunks(PROMPT + ":second")),
                {"kind": "update", "node": "second", "data": {"event": "graph_update"}},
                {"kind": "final", "output": expected_output()},
            ]
            with S.project(source(depth=0), GRAPHS) as root:
                oracle = asyncio.run(native_oracle(root / "oracle.sqlite3", depth=0))
                self.assertTrue(all(row["namespace"] == [] for row in oracle["messages"]))
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = request(runtime)
                    self.assertEqual(status, 200)
                self.assertEqual(json.dumps(frames, allow_nan=False).encode(),
                                 json.dumps(expected, allow_nan=False).encode())
                self.assertEqual(self.terminal(frames)["output"], oracle["output"])

    return SubgraphMessages, SubgraphMessageControls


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
    spec = importlib.util.spec_from_file_location("_subgraph_messages_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    P.bind(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions = S.Result(), {}, {}
    workspace = Path(__file__).resolve().parents[3] / ".omega" / "langgraph-subgraph-messages"
    workspace.mkdir(parents=True, exist_ok=True)
    old_tempdir = tempfile.tempdir
    with tempfile.TemporaryDirectory(prefix="suite-", dir=workspace) as directory:
        tempfile.tempdir = directory
        try:
            with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                try:
                    if S.digest(Path(args.fixture) / "model_standin.py") != MODEL_SHA256:
                        raise RuntimeError("model_standin_binding_failed")
                    bindings, versions = S.preflight(args)
                    if versions["aiosqlite"] != "0.22.1":
                        raise RuntimeError("aiosqlite_binding_failed")
                    with S.project() as root:
                        oracle = asyncio.run(native_oracle(root / "native-preflight.sqlite3"))
                    expected = [{"namespace": ["nested"], "text": token}
                                for prompt in (PROMPT, PROMPT + ":second") for token in chunks(prompt)]
                    if (normalized(oracle["messages"]) != expected or oracle["output"] != expected_output()
                            or not oracle["metadata_matches"]
                            or any("|".join(row["namespace"]) not in oracle["saved_namespaces"]
                                   for row in oracle["messages"])):
                        raise RuntimeError("native_subgraph_messages_unavailable")
                except Exception:
                    for cls, name in selected:
                        result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
                else:
                    for cls, name in selected:
                        cls(name).run(result)
        finally:
            tempfile.tempdir = old_tempdir
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-subgraph-message-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "model_standin_sha256": MODEL_SHA256,
              "scope": "deterministic stand-in, native SDK and real Python child HTTP; no live provider or Studio claim",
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
        print("SETUP_ERROR subgraph_messages_fixture", flush=True)
        raise SystemExit(2)
