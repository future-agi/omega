"""Cloud-only langgraph.json graph-object and graph-factory tests; no cases or SDK imports execute on import.

LangGraph Platform parity (langgraph-api 0.18.3 graph.py / _factory_utils.py, read as reference):
- a `graphs` value may be {"path": "./file.py:attr", "description": "..."}; the description is the graph's own;
- `attr` may name a graph factory: a function of no argument or of one config argument (sync or async,
  or returning a sync/async context manager), called with each run's config. It must produce a compiled graph.
Run with Python -I -B and the same bindings as test_langgraph_selection.py, whose pinned helpers (project,
child, oracle, preflight) this file reuses. Real SDK graphs through the installed HTTP child only.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import secrets
import sys
import uuid

SELECTION_SHA256 = "efb8f99bb162be5926405800934874cb4516f26d53148760e8c5c422e0db51ba"
S = None

# Model-free graphs. Each factory records exactly the configurable it was called with.
FACTORY_SOURCE = '''
import contextlib
import json
from pathlib import Path
from langgraph.checkpoint.memory import InMemorySaver

def record(kind, config=None):
    with Path(__file__).with_name("factory-calls.jsonl").open("a", encoding="utf-8") as calls:
        calls.write(json.dumps({"kind": kind, "configurable": None if config is None else {
            key: value for key, value in config["configurable"].items() if not key.startswith("__")}}) + "\\n")

def make_graph(config):
    record("config", config)
    return build(config["configurable"].get("label", "selected")).compile()

def make_plain():
    record("plain")
    return build("plain").compile()

async def make_async(config):
    record("async", config)
    return build(config["configurable"].get("label", "async")).compile()

@contextlib.contextmanager
def make_sync_resource(config):
    record("sync-enter", config)
    try:
        yield build("sync-resource").compile()
    finally:
        record("sync-exit")

@contextlib.asynccontextmanager
async def make_async_resource(config):
    record("async-enter", config)
    try:
        yield build("async-resource").compile()
    finally:
        record("async-exit")

def make_checked(config):
    record("checked", config)
    if config["configurable"].get("broken"):
        return {"not": "a graph"}
    return build("checked").compile()

def make_checkpointed(config):
    return build("checkpointed").compile(checkpointer=InMemorySaver())

def make_builder(config):
    return build("builder")

def make_value(config):
    return {"not": "a graph"}

def make_two(config, extra):
    return build("two").compile()

def make_varargs(*args):
    return build("varargs").compile()

def make_positional(config, /):
    return build("positional").compile()

def record_runtime(runtime):
    fields = ("access_context", "user", "store", "context")
    with Path(__file__).with_name("factory-calls.jsonl").open("a", encoding="utf-8") as calls:
        calls.write(json.dumps({"kind": "runtime", "type": type(runtime).__name__, "access": runtime.access_context,
                                "fields": [name for name in fields if hasattr(runtime, name)],
                                "user": runtime.user, "store": type(runtime.store).__name__,
                                "context": getattr(runtime, "context", None)}) + "\\n")

def make_runtime(runtime: "ServerRuntime"):
    record_runtime(runtime)
    return build("runtime").compile()

async def make_store(runtime: "ServerRuntime"):
    record_runtime(runtime)
    if runtime.access_context == "threads.create_run":
        await runtime.store.aput(("factory",), "seen", {"access": runtime.access_context})
    return build("store").compile()

def record_both(kind, config, runtime):
    with Path(__file__).with_name("factory-calls.jsonl").open("a", encoding="utf-8") as calls:
        calls.write(json.dumps({"kind": kind, "access": runtime.access_context, "type": type(runtime).__name__,
                                "configurable": {key: value for key, value in config["configurable"].items()
                                                 if not key.startswith("__")}}) + "\\n")

def make_config_and_runtime(config, runtime: "ServerRuntime"):
    record_both("config-runtime", config, runtime)
    return build("config-runtime").compile()

def make_runtime_and_config(runtime: "ServerRuntime", cfg):
    record_both("runtime-config", cfg, runtime)
    return build("runtime-config").compile()

def make_config_per_call(config):
    record("per-call-config", config)
    return build("per-call").compile()

def make_runtime_per_call(runtime: "ServerRuntime"):
    record_runtime(runtime)
    return build("per-call").compile()

async def make_discovery_store(runtime: "ServerRuntime"):
    if runtime.access_context == "assistants.read":
        miss = await runtime.store.aget(("none",), "absent")
        with Path(__file__).with_name("factory-calls.jsonl").open("a", encoding="utf-8") as calls:
            calls.write(json.dumps({"kind": "discovery-read", "result": miss}) + "\\n")
    return build("discovery-store").compile()

async def make_discovery_write(runtime: "ServerRuntime"):
    if runtime.access_context == "assistants.read":
        await runtime.store.aput(("factory",), "x", {"v": 1})
    return build("discovery-write").compile()

def make_three_runtimes(a: "ServerRuntime", b: "ServerRuntime"):
    return build("bad").compile()

def make_unannotated_pair(first, second):
    return build("bad").compile()
'''
RED_METHODS = (
    "test_object_form_runs_and_describes_its_description",
    "test_object_form_without_description_has_no_description",
    "test_config_factory_builds_each_run_from_that_runs_config",
    "test_zero_argument_and_async_factories_run",
    "test_context_manager_factories_stay_open_for_the_run_only",
    "test_factory_threads_keep_native_checkpoints",
    "test_each_run_validates_the_factory_result",
    "test_server_runtime_factory_loads_describes_and_runs_with_the_platform_runtime",
    "test_server_runtime_store_is_the_bridge_store",
    "test_config_and_runtime_factories_in_either_order_load_and_run",
    "test_state_reads_and_edits_call_the_factory_per_call_with_the_read_runtime",
    "test_update_only_command_resume_at_an_interrupt_builds_the_factory_for_a_run",
    "test_discovery_store_is_read_only_like_a_view_of_the_deployment_store",
)
CONTROL_METHODS = (
    "test_factory_results_that_are_not_compiled_graphs_are_refused",
    "test_unsupported_factory_signatures_are_refused_without_a_call",
    "test_invalid_graph_objects_are_refused_before_import",
)


# A runtime factory whose graph pauses at a dynamic interrupt; each build records the runtime it was handed.
RESUME_SOURCE = '''
import json
from pathlib import Path
from typing import Annotated, TypedDict
import operator
from langgraph.graph import StateGraph, START, END
from langgraph.types import interrupt

class State(TypedDict):
    steps: Annotated[list[str], operator.add]

class Context(TypedDict):
    tenant: str

def ask(state):
    return {"steps": [interrupt("go?")]}

def make_pausing(runtime: "ServerRuntime"):
    with Path(__file__).with_name("factory-calls.jsonl").open("a", encoding="utf-8") as calls:
        calls.write(json.dumps({"kind": "pausing", "type": type(runtime).__name__, "access": runtime.access_context,
                                "context": getattr(runtime, "context", None)}) + "\\n")
    builder = StateGraph(State, context_schema=Context)
    builder.add_node("ask", ask)
    builder.add_edge(START, "ask")
    builder.add_edge("ask", END)
    return builder.compile()
'''


def calls(root):
    path = root / "factory-calls.jsonl"
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()] if path.exists() else []


RUN_IDS = []
# The platform's default assistant id for a graph: uuid5(NAMESPACE_GRAPH, graph id) (langgraph-api 0.18.3 graph.py:57, :91).
NAMESPACE_GRAPH = uuid.UUID("6ba7b821-9dad-11d1-80b4-00c04fd430c8")


def identity(run_id, entry):
    """What the platform adds to every run's configurable (langgraph_runtime_inmem/ops.py Runs.put)."""
    return {"run_id": run_id, "graph_id": entry, "assistant_id": str(uuid.uuid5(NAMESPACE_GRAPH, entry))}


def run(runtime, entry, thread, configurable=None):
    RUN_IDS.append("factory-" + secrets.token_hex(12))
    body = {"runId": RUN_IDS[-1], "entryId": entry, "threadId": thread,
            "input": S.INPUT, "previous": None, "history": [], "resume": None, "traceparent": "",
            "contentLane": True}
    if configurable is not None:
        body["configurable"] = configurable
    return runtime.request("POST", "runs", body)


def cases():
    class GraphObjectAndFactory(S.Assertions):
        def final(self, runtime, entry, thread, configurable=None):
            status, frames = run(runtime, entry, thread, configurable)
            self.assertEqual(status, 200)
            return self.terminal(frames)["output"]

        def test_object_form_runs_and_describes_its_description(self):
            graphs = {"chosen": {"path": "./selected.py:agent", "description": "Adds one step to the total."}}
            with S.project(graphs=graphs) as root:
                with S.child(root) as runtime:
                    entries = self.ready(runtime, ["chosen"])
                    self.assertEqual(entries[0]["description"], "Adds one step to the total.")
                    self.turn(runtime, "chosen", S.asyncio.run(S.native_turn(root / "oracle.sqlite3")))

        def test_object_form_without_description_has_no_description(self):
            graphs = {"chosen": {"path": "./selected.py:agent"}, "other": "./selected.py:agent"}
            with S.project(graphs=graphs) as root:
                with S.child(root) as runtime:
                    entries = self.ready(runtime, ["chosen", "other"])
                    self.assertTrue(all("description" not in entry for entry in entries))
                    self.turn(runtime, "chosen", S.asyncio.run(S.native_turn(root / "oracle.sqlite3")))

        def test_config_factory_builds_each_run_from_that_runs_config(self):
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_graph"}) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    # Discovery describes the graph the factory returns for an empty config.
                    self.assertEqual(calls(root), [{"kind": "config", "configurable": {}}])
                    self.assertEqual(self.final(runtime, "chosen", "first", {"label": "red"}),
                                     {"total": 3, "steps": ["input", "red"]})
                    self.assertEqual(self.final(runtime, "chosen", "second", {"label": "blue"}),
                                     {"total": 3, "steps": ["input", "blue"]})
                    self.assertEqual(self.final(runtime, "chosen", "third"),
                                     {"total": 3, "steps": ["input", "selected"]})
                first, second, third = RUN_IDS[-3:]
                self.assertEqual(calls(root)[1:], [
                    {"kind": "config", "configurable": {"label": "red", "thread_id": "first", **identity(first, "chosen")}},
                    {"kind": "config", "configurable": {"label": "blue", "thread_id": "second", **identity(second, "chosen")}},
                    {"kind": "config", "configurable": {"thread_id": "third", **identity(third, "chosen")}},
                ])

        def test_zero_argument_and_async_factories_run(self):
            graphs = {"plain": "./selected.py:make_plain", "async": {"path": "./selected.py:make_async"}}
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, graphs) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["async", "plain"])
                    self.assertEqual(self.final(runtime, "plain", "plain"), {"total": 3, "steps": ["input", "plain"]})
                    self.assertEqual(self.final(runtime, "async", "async", {"label": "later"}),
                                     {"total": 3, "steps": ["input", "later"]})
                kinds = [call["kind"] for call in calls(root)]
                self.assertEqual(sorted(kinds), ["async", "async", "plain", "plain"])
                self.assertIn({"kind": "async", "configurable": {"label": "later", "thread_id": "async", **identity(RUN_IDS[-1], "async")}},
                              calls(root))

        def test_context_manager_factories_stay_open_for_the_run_only(self):
            graphs = {"sync": "./selected.py:make_sync_resource", "async": "./selected.py:make_async_resource"}
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, graphs) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["async", "sync"])
                    # Discovery enters and leaves each one once.
                    self.assertEqual(sorted(call["kind"] for call in calls(root)),
                                     ["async-enter", "async-exit", "sync-enter", "sync-exit"])
                    before = len(calls(root))
                    self.assertEqual(self.final(runtime, "sync", "sync"), {"total": 3, "steps": ["input", "sync-resource"]})
                    self.assertEqual(self.final(runtime, "async", "async"), {"total": 3, "steps": ["input", "async-resource"]})
                    self.assertEqual([call["kind"] for call in calls(root)[before:]],
                                     ["sync-enter", "sync-exit", "async-enter", "async-exit"])

        def test_factory_threads_keep_native_checkpoints(self):
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_graph"}) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.final(runtime, "chosen", "kept", {"label": "one"}),
                                     {"total": 3, "steps": ["input", "one"]})
                with S.child(root) as runtime:  # A restarted child reopens the same SDK checkpoint.
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.final(runtime, "chosen", "kept", {"label": "two"}),
                                     {"total": 6, "steps": ["input", "one", "input", "two"]})

        def test_each_run_validates_the_factory_result(self):
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_checked"}) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    status, frames = run(runtime, "chosen", "broken", {"broken": True})
                    self.assertEqual(status, 200)
                    self.terminal(frames, "error")
                    self.assertFalse(any(frame["kind"] == "update" for frame in frames))
                    self.assertEqual(self.final(runtime, "chosen", "fine"), {"total": 3, "steps": ["input", "checked"]})

        def runtime_records(self, root):
            return [call for call in calls(root) if call["kind"] == "runtime"]

        def test_server_runtime_factory_loads_describes_and_runs_with_the_platform_runtime(self):
            import dataclasses
            from langgraph_sdk.runtime import _ExecutionRuntime, _ReadRuntime
            # Oracle: the classes LangGraph Platform constructs (langgraph-api 0.18.3 _factory_utils.build_server_runtime).
            native = {"_ExecutionRuntime": sorted(field.name for field in dataclasses.fields(_ExecutionRuntime)),
                      "_ReadRuntime": sorted(field.name for field in dataclasses.fields(_ReadRuntime))}
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_runtime"}) as root:
                with S.child(root) as runtime:
                    entries = self.ready(runtime, ["chosen"])
                    self.assertEqual([entry["id"] for entry in entries], ["chosen"])
                    self.assertEqual(self.final(runtime, "chosen", "first"), {"total": 3, "steps": ["input", "runtime"]})
                discovery, execution = self.runtime_records(root)
                self.assertEqual((discovery["type"], discovery["access"]), ("_ReadRuntime", "assistants.read"))
                self.assertEqual((execution["type"], execution["access"]), ("_ExecutionRuntime", "threads.create_run"))
                for record, name in ((discovery, "_ReadRuntime"), (execution, "_ExecutionRuntime")):
                    self.assertEqual(sorted(record["fields"]), sorted(set(native[name]) & {"access_context", "user", "store", "context"}))
                    self.assertIsNone(record["user"])
                    self.assertTrue(record["store"])

        def test_server_runtime_store_is_the_bridge_store(self):
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_store"}) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                    self.assertEqual(self.final(runtime, "chosen", "writer"), {"total": 3, "steps": ["input", "store"]})
                    import http.client
                    connection = http.client.HTTPConnection("127.0.0.1", runtime.port, timeout=20)
                    try:
                        connection.request("POST", "/omega-bridge/v1/store/item", json.dumps(
                            {"entryId": "chosen", "namespace": ["factory"], "key": "seen"}).encode(), {
                            "Authorization": "Bearer " + runtime.token, "Content-Type": "application/json"})
                        response = connection.getresponse()
                        body = json.loads(response.read(1048577))
                    finally:
                        connection.close()
                    self.assertEqual(response.status, 200, body)
                    self.assertEqual(body["item"]["value"], {"access": "threads.create_run"})

        def test_config_and_runtime_factories_in_either_order_load_and_run(self):
            graphs = {"cr": "./selected.py:make_config_and_runtime", "rc": "./selected.py:make_runtime_and_config"}
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, graphs) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["cr", "rc"])
                    self.assertEqual(self.final(runtime, "cr", "one", {"label": "x"}),
                                     {"total": 3, "steps": ["input", "config-runtime"]})
                    self.assertEqual(self.final(runtime, "rc", "two", {"label": "y"}),
                                     {"total": 3, "steps": ["input", "runtime-config"]})
                records = [call for call in calls(root) if call["kind"] in ("config-runtime", "runtime-config")]
                # Discovery (read runtime, empty config) then the run (execution runtime, the run's config).
                self.assertEqual([(r["kind"], r["type"], r["access"]) for r in records], [
                    ("config-runtime", "_ReadRuntime", "assistants.read"),
                    ("runtime-config", "_ReadRuntime", "assistants.read"),
                    ("config-runtime", "_ExecutionRuntime", "threads.create_run"),
                    ("runtime-config", "_ExecutionRuntime", "threads.create_run")])
                self.assertEqual(records[2]["configurable"], {"label": "x", "thread_id": "one", **identity(RUN_IDS[-2], "cr")})
                self.assertEqual(records[3]["configurable"], {"label": "y", "thread_id": "two", **identity(RUN_IDS[-1], "rc")})

        def test_state_reads_and_edits_call_the_factory_per_call_with_the_read_runtime(self):
            import asyncio
            from omega_bridge.adapters import langgraph as adapter
            for target, kind in (("make_runtime_per_call", "runtime"), ("make_config_per_call", "per-call-config")):
                with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:" + target}) as root:
                    catalog = S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                    agent = catalog["chosen"][2]
                    data = root / ".direct"
                    data.mkdir()
                    state = S.HARNESS.thread_state(data)
                    state["entryId"] = "chosen"
                    asyncio.run(S.HARNESS.collect(adapter, agent, S.INPUT, dict(state)))
                    before = len(calls(root))
                    rows = asyncio.run(adapter.native_history(agent, dict(state), limit=5))
                    self.assertTrue(rows)
                    after_history = calls(root)[before:]
                    self.assertEqual(len(after_history), 1, after_history)
                    if kind == "runtime":
                        self.assertEqual((after_history[0]["type"], after_history[0]["access"]),
                                         ("_ReadRuntime", "threads.read"))
                    before = len(calls(root))
                    edit = {**state, "resume": {"__omega_command__": {"update": {"steps": ["edited"]}, "as_node": "step"}}}
                    frames = asyncio.run(S.HARNESS.collect(adapter, agent, S.INPUT, edit))
                    self.assertEqual(frames[-1]["kind"], "final", frames)
                    after_edit = calls(root)[before:]
                    self.assertEqual(len(after_edit), 1, after_edit)
                    if kind == "runtime":
                        self.assertEqual((after_edit[0]["type"], after_edit[0]["access"]),
                                         ("_ReadRuntime", "threads.update"))

        def test_update_only_command_resume_at_an_interrupt_builds_the_factory_for_a_run(self):
            # run() resumes (executes nodes) for a selector-free update at a pending interrupt, so the factory is
            # built as threads.create_run with the run's context; the same command on an idle thread is an edit.
            import asyncio
            from omega_bridge.adapters import langgraph as adapter
            with S.project(RESUME_SOURCE, {"chosen": "./selected.py:make_pausing"}) as root:
                catalog = S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                agent = catalog["chosen"][2]
                data = root / ".direct"
                data.mkdir()
                state = {**S.HARNESS.thread_state(data), "entryId": "chosen", "context": {"tenant": "t1"}}
                frames = asyncio.run(S.HARNESS.collect(adapter, agent, {"steps": []}, dict(state), None))
                self.assertEqual(frames[-1]["kind"], "interrupt", frames)
                before = len(calls(root))
                resume = {**state, "resume": {"__omega_command__": {"update": {"steps": ["edited"]}}}}
                asyncio.run(S.HARNESS.collect(adapter, agent, {"steps": []}, resume))
                built = [row for row in calls(root)[before:] if row["kind"] == "pausing"]
                self.assertTrue(built, calls(root))
                self.assertEqual({(row["type"], row["access"]) for row in built}, {("_ExecutionRuntime", "threads.create_run")}, built)
                self.assertEqual({json.dumps(row["context"]) for row in built}, {json.dumps({"tenant": "t1"})})

        def test_discovery_store_is_read_only_like_a_view_of_the_deployment_store(self):
            # Native hands discovery the deployment store (langgraph-api graph.py get_graph, access assistants.read, store=...).
            # The bridge's data directory is chosen per run, so discovery gets an empty store it can read and not write.
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_discovery_store"}) as root:
                with S.child(root) as runtime:
                    self.ready(runtime, ["chosen"])
                self.assertIn({"kind": "discovery-read", "result": None}, calls(root))
            with S.project(S.GRAPH_SOURCE + FACTORY_SOURCE, {"chosen": "./selected.py:make_discovery_write"}) as root:
                with S.child(root) as runtime:
                    self.graph_failure(runtime, "chosen", "PermissionError: The Store is read-only while a graph is described (selected.py:")

    class GraphFactoryControls(S.Assertions):
        def refused(self, graphs, source=None):
            with S.project((source or S.GRAPH_SOURCE + FACTORY_SOURCE), graphs) as root:
                with S.child(root) as runtime:
                    self.graph_failure(runtime, "chosen", "Graph factor")
                return root

        def test_factory_results_that_are_not_compiled_graphs_are_refused(self):
            # A builder or a plain value is not a compiled graph; a factory's own checkpointer is replaced (see test_langgraph_own_checkpointer).
            for target in ("make_builder", "make_value"):
                self.refused({"chosen": "./selected.py:" + target})

        def test_unsupported_factory_signatures_are_refused_without_a_call(self):
            source = S.GRAPH_SOURCE + FACTORY_SOURCE + '''
def touched():
    Path(__file__).with_name("factory-called").write_text("called")
def make_keywords(**options):
    touched()
    return agent
def make_three(config, extra, more):
    touched()
    return agent
'''
            for target in ("make_two", "make_varargs", "make_positional", "make_three_runtimes", "make_unannotated_pair", "make_keywords", "make_three"):
                root = self.refused({"chosen": "./selected.py:" + target}, source)
                self.assertFalse((root / "factory-called").exists())

        def test_invalid_graph_objects_are_refused_before_import(self):
            unimportable = 'raise AssertionError("imported before validation")\n' + S.GRAPH_SOURCE
            for spec in ({"path": "./selected.py:agent", "config": {}}, {"description": "no path"},
                         {"path": "./selected.py:agent", "description": 3},
                         {"path": "./selected.py:agent", "description": "x" * 4097},
                         {"path": 7}, ["./selected.py:agent"]):
                with S.project(unimportable, {"chosen": spec}) as root:
                    with self.assertRaises(ValueError):
                        S.REGISTRY.discover(root, S.REGISTRY.load_adapters())
                    self.assertNotIn("selected", sys.modules)

    return GraphObjectAndFactory, GraphFactoryControls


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
    spec = importlib.util.spec_from_file_location("_factory_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls = cases()
    selected = ([] if args.suite == "red" else [(controls, name) for name in CONTROL_METHODS])
    selected += ([] if args.suite == "controls" else [(red, name) for name in RED_METHODS])
    result, bindings, versions = S.Result(), {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-graph-factory-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; deterministic real SDK; no Studio/deployment claim",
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
        print("SETUP_ERROR graph_factory_fixture", flush=True)
        raise SystemExit(2)
