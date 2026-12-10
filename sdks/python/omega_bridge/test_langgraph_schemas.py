"""Cloud-only describe proof: a LangGraph entry advertises LangGraph's own JSON schemas.

LangGraph Platform's assistants.get_schemas returns, per graph, the input schema
(get_input_jsonschema), the output schema (get_output_jsonschema), the state schema
(one optional field per state channel, typed by the channel's update type), the
config schema (the inner `configurable` model, without LangGraph's internal keys,
titled after the graph's config type) and the context schema (get_context_jsonschema).
The bridge describes the same schemas under the entry's `schemas` field, so Studio's
GET /studio/v1/entries/{entryId}/schemas can serve them. Unrenderable or oversized
schemas are omitted by name, never guessed.

Run with -I -B and the same CLI/bindings as test_langgraph_state_edit.py.
The oracle is langgraph_api's own get_schemas transformation (langgraph-api 0.18.3,
the release that resolves with the fixture's langgraph 1.2.22), reproduced below with
file:line citations and pinned by literal values that release returned. It never calls
the adapter. This is Python describe proof, not a Studio/deployment pass claim.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import warnings

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
SCHEMA_BYTES = 65536
SOURCE = '''import operator
from pathlib import Path
from typing import Annotated, TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int
    notes: Annotated[list[str], operator.add]

class Start(TypedDict):
    total: int

class Finish(TypedDict):
    notes: list[str]

class Settings(TypedDict):
    tone: str

def step(state):
    Path(__file__).with_name("node-called").write_text("called")
    return {"notes": ["step"]}

builder = StateGraph(State, context_schema=Settings, input_schema=Start, output_schema=Finish)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''
PLAIN_SOURCE = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int

def step(state):
    return {"total": state["total"] + 1}

builder = StateGraph(State)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''
MESSAGES_SOURCE = '''from langgraph.graph import StateGraph, MessagesState, START, END

def step(state):
    return {"messages": []}

builder = StateGraph(MessagesState)
builder.add_node("step", step)
builder.add_edge(START, "step")
builder.add_edge("step", END)
agent = builder.compile()
'''
FUNCTIONAL_SOURCE = '''from langgraph.func import entrypoint

@entrypoint()
def agent(value: dict) -> dict:
    return value
'''


def compact(schema):
    return json.dumps(schema, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


# langgraph-api 0.18.3, langgraph_api/api/assistants.py:66-72 (EXCLUDED_CONFIG_SCHEMA).
API_EXCLUDED_CONFIG = ("__pregel_checkpointer", "__pregel_store", "checkpoint_id", "checkpoint_ns", "thread_id")
# What langgraph-api 0.18.3's get_schemas returned as config_schema for SOURCE's graph (context_schema=Settings).
API_SOURCE_CONFIG = {"properties": {"tone": {"title": "Tone", "type": "string"}}, "required": ["tone"],
                     "title": "Settings", "type": "object"}


def native_state_schema(graph):
    """langgraph-api 0.18.3 _state_jsonschema (langgraph_api/api/assistants.py:119-128; create_model from :8)."""
    from typing import Any
    from langchain_core.runnables.utils import create_model

    fields = {}
    for key in graph.stream_channels_list:
        kind = graph.channels[key].UpdateType
        try:
            create_model(key, __root__=(kind, None)).model_json_schema()
            fields[key] = (kind, None)
        except Exception:
            fields[key] = (Any, None)
    return create_model(graph.get_name("State"), **fields).model_json_schema()


def native_config_schema(graph):
    """langgraph-api 0.18.3 _get_configurable_jsonschema (langgraph_api/api/assistants.py:75-116)."""
    from pydantic import TypeAdapter

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        model = graph.config_schema()
    fields = getattr(model, "model_fields", None) or getattr(model, "__fields__", None)
    if fields is None or "configurable" not in fields:
        return {}
    schema = TypeAdapter(fields["configurable"].annotation).json_schema()
    if schema:
        for key in API_EXCLUDED_CONFIG:
            schema["properties"].pop(key, None)
    if getattr(graph, "config_type", None) is not None and hasattr(graph.config_type, "__name__"):
        schema["title"] = graph.config_type.__name__
    return schema


def native_schemas(graph):
    """The oracle: langgraph_api's get_schemas fields (assistants.py:131-179), outside discovery."""
    return {"input": graph.get_input_jsonschema(), "output": graph.get_output_jsonschema(),
            "state": native_state_schema(graph), "config": native_config_schema(graph)}


def cases():
    class Schemas(S.Assertions):
        def test_describe_carries_native_input_output_state_and_config_schemas(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                self.assertEqual(described.get("schemas"), native_schemas(module.agent))
                schemas = described["schemas"]
                self.assertEqual(schemas["input"]["required"], ["total"])
                self.assertEqual(set(schemas["output"]["properties"]), {"notes"})
                self.assertEqual(set(schemas["state"]["properties"]), {"total", "notes"})
                self.assertNotIn("required", schemas["state"])
                self.assertEqual(schemas["config"], API_SOURCE_CONFIG)
                self.assertNotIn("configurable", schemas["config"]["properties"])
                self.assertFalse((root / "node-called").exists())

        def test_graph_without_declared_input_or_output_uses_its_state_for_both(self):
            with S.project(PLAIN_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                self.assertEqual(described.get("schemas"), native_schemas(module.agent))
                self.assertEqual(described["schemas"]["input"]["properties"], {"total": {"title": "Total", "type": "integer"}})
                self.assertEqual(described["schemas"]["output"], module.agent.get_output_jsonschema())

        def test_functional_entrypoint_has_input_output_state_and_config(self):
            with S.project(FUNCTIONAL_SOURCE, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertIsNotNone(schemas)
                self.assertEqual(schemas, native_schemas(module.agent))

        def test_functional_entrypoint_state_schema_matches_native(self):
            """FUNCTIONAL-STATE-SCHEMA-MATCHES-NATIVE: a functional entry's describe schemas equal langgraph_api's, state included."""
            with S.project(FUNCTIONAL_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                native = native_schemas(module.agent)
                self.assertEqual(set(native), {"input", "output", "state", "config"})
                self.assertEqual(described.get("schemas"), native)

        def test_oversized_schema_is_omitted_by_name_and_the_rest_kept(self):
            fields = "\n".join("    field_%d_%s: int" % (index, "x" * 40) for index in range(14000))
            source = PLAIN_SOURCE.replace("class State(TypedDict):\n    total: int",
                                          "class State(TypedDict):\n    total: int\n" + fields) \
                                 .replace("builder = StateGraph(State)",
                                          "class Small(TypedDict):\n    total: int\n\n"
                                          "builder = StateGraph(State, input_schema=Small)")
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                self.assertGreater(len(compact(module.agent.get_output_jsonschema()).encode()), SCHEMA_BYTES)
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertIsNotNone(schemas)
                self.assertEqual(set(schemas), {"input", "config"})
                self.assertEqual(schemas["input"], module.agent.get_input_jsonschema())
                self.assertIn("output schema not advertised", stderr.getvalue())
                self.assertIn("state schema not advertised", stderr.getvalue())

        def test_unrenderable_schema_is_omitted_by_name_without_failing_selection(self):
            source = PLAIN_SOURCE.replace("from typing import TypedDict", "from typing import Callable, TypedDict") \
                                 .replace("class State(TypedDict):\n    total: int",
                                          "class State(TypedDict):\n    total: int\n\n"
                                          "class Finish(TypedDict):\n    hook: Callable[[int], int]") \
                                 .replace("builder = StateGraph(State)", "builder = StateGraph(State, output_schema=Finish)")
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    selected = S.ADAPTER.select(module, "agent")
                self.assertIs(selected.agent, module.agent)
                schemas = selected.entry.get("schemas")
                self.assertIsNotNone(schemas)
                self.assertNotIn("output", schemas)
                self.assertEqual(schemas["input"], module.agent.get_input_jsonschema())
                self.assertIn("output schema not advertised: Finish", stderr.getvalue())

        def test_non_json_default_is_refused_by_name(self):
            source = PLAIN_SOURCE.replace("from typing import TypedDict", "from typing import TypedDict\nfrom pydantic import BaseModel") \
                                 .replace("class State(TypedDict):\n    total: int",
                                          "class State(TypedDict):\n    total: int\n\n"
                                          "class Start(BaseModel):\n    total: float = float('nan')") \
                                 .replace("builder = StateGraph(State)", "builder = StateGraph(State, input_schema=Start)")
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                stderr = io.StringIO()
                with contextlib.redirect_stderr(stderr):
                    schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertIsNotNone(schemas)
                self.assertNotIn("input", schemas)
                self.assertIn("output", schemas)
                self.assertIn("input schema not advertised: Start", stderr.getvalue())

        def test_config_schema_is_the_configurable_model_as_langgraph_api_serves_it(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertEqual(schemas["config"], API_SOURCE_CONFIG)
                self.assertEqual(schemas["config"], native_config_schema(module.agent))
            with S.project(MESSAGES_SOURCE, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertEqual(schemas["config"], {})  # No context or config type: langgraph_api serves {}.

        def test_messages_state_graph_describes_its_compiled_input_schema_with_messages(self):
            with S.project(MESSAGES_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                self.assertEqual(described["inputSchema"], module.agent.get_input_jsonschema())
                self.assertIn("messages", described["inputSchema"]["properties"])
                self.assertEqual(described["schemas"]["input"], described["inputSchema"])

        def test_plain_typed_dict_state_input_schema_has_no_messages(self):
            with S.project(PLAIN_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                self.assertEqual(described["inputSchema"], module.agent.get_input_jsonschema())
                self.assertEqual(set(described["inputSchema"]["properties"]), {"total"})
                self.assertNotIn("messages", described["inputSchema"]["properties"])

        def test_oversized_input_keeps_the_open_object_input_schema(self):
            fields = "\n".join("    field_%d_%s: int" % (index, "x" * 40) for index in range(14000))
            source = PLAIN_SOURCE.replace("class State(TypedDict):\n    total: int",
                                          "class State(TypedDict):\n    total: int\n" + fields)
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                with contextlib.redirect_stderr(io.StringIO()):
                    entry = S.ADAPTER.select(module, "agent").entry
                self.assertEqual(entry["inputSchema"], {"type": "object"})
                self.assertNotIn("input", entry.get("schemas", {}))

        def test_sdk_warnings_never_reach_stderr_during_discovery(self):
            source = PLAIN_SOURCE.replace("class State(TypedDict):\n    total: int",
                                          "class State(TypedDict):\n    total: int\n    json: int")
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                stderr = io.StringIO()
                with warnings.catch_warnings():
                    warnings.simplefilter("always")
                    with contextlib.redirect_stderr(stderr):
                        schemas = S.ADAPTER.select(module, "agent").entry.get("schemas")
                self.assertIn("state", schemas)
                self.assertEqual(schemas["state"], native_state_schema(module.agent))
                self.assertEqual(stderr.getvalue(), "")

    class SchemasControls(S.Assertions):
        def test_context_schema_is_unchanged(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                self.assertEqual(described["contextSchema"], module.agent.get_context_jsonschema())
                self.assertFalse((root / "node-called").exists())

        def test_existing_single_node_execution_is_unchanged(self):
            with S.project(S.GRAPH_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, "chosen", {"total": 3, "steps": ["input", "selected"]})

    return Schemas, SchemasControls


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
    spec = importlib.util.spec_from_file_location("_schemas_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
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
    record = {"schema": "langgraph-schemas-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256,
              "scope": "installed Python child; real SDK; no Studio or deployment pass claim",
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
        print("SETUP_ERROR schemas_fixture", flush=True)
        raise SystemExit(2)
