"""Cloud-only root topology proof with the pinned SDK and existing loopback child.

Run with -I -B and the same CLI/bindings as test_langgraph_state_edit.py.
The native oracle is independent of the adapter. No nodes/routing functions run
on discovery. This is Python describe proof, not a Studio/deployment pass claim.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import hashlib
import importlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import sys
import threading
import time
from unittest.mock import patch

SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
SOURCE = '''from typing import TypedDict
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int

def first(state):
    Path(__file__).with_name("node-called").write_text("called")
    return {"total": state["total"] + 1}

def last(state):
    return {"total": state["total"] + 10}

def route(state):
    Path(__file__).with_name("route-called").write_text("called")
    return "finish"

builder = StateGraph(State)
builder.add_node("first", first, metadata={"private": "not display data"})
builder.add_node("last", last)
builder.add_edge(START, "first")
builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})
builder.add_edge("last", END)
agent = builder.compile()
'''


def native_topology(graph):
    """Native oracle runs outside discovery's profile/audit guard."""
    native = graph.get_graph(xray=False)
    return {"schema": "langgraph-root/1",
            "nodes": [{"id": name, "label": name} for name in native.nodes],
            "edges": [{"source": edge.source, "target": edge.target,
                       "conditional": edge.conditional,
                       "label": edge.data if isinstance(edge.data, str) else
                                edge.target if edge.conditional else None} for edge in native.edges]}


def native_oracle():
    """Build a separate real SDK graph, never the selected module or adapter."""
    from typing import TypedDict
    from langgraph.graph import StateGraph, START, END

    class State(TypedDict):
        total: int

    calls = []
    def node(state):
        calls.append("node")
        return state
    def route(state):
        calls.append("route")
        return "finish"
    builder = StateGraph(State)
    builder.add_node("first", node)
    builder.add_node("last", node)
    builder.add_edge(START, "first")
    builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})
    builder.add_edge("last", END)
    topology = native_topology(builder.compile())
    if calls:
        raise RuntimeError("native_introspection_executed_code")
    return topology


NESTED_SOURCE = '''from typing import TypedDict
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: int

def step(state):
    Path(__file__).with_name("node-called").write_text("called")
    return state

def route(state):
    Path(__file__).with_name("route-called").write_text("called")
    return "finish"

grand = StateGraph(State)
grand.add_node("leaf", step)
grand.add_edge(START, "leaf")
grand.add_edge("leaf", END)
grand_graph = grand.compile()

mid = StateGraph(State)
mid.add_node("a", step)
mid.add_node("inner", grand_graph)
mid.add_edge(START, "a")
mid.add_conditional_edges("a", route, {"finish": "inner", "stop": END})
mid.add_edge("inner", END)
mid_graph = mid.compile()

builder = StateGraph(State)
builder.add_node("first", step)
builder.add_node("last", mid_graph)
builder.add_edge(START, "first")
builder.add_edge("first", "last")
builder.add_edge("last", END)
agent = builder.compile()
'''


def native_schemas(subgraph):
    """Native oracle for a group's schemas: what langgraph_api's assistants subgraphs answer renders for the subgraph
    (input, output, state: one optional field per state channel, config, context), a null one left out."""
    from typing import Any
    from pydantic import TypeAdapter, create_model

    def state():
        fields = {}
        for key in subgraph.stream_channels_list:
            kind = subgraph.channels[key].UpdateType
            try:
                TypeAdapter(kind).json_schema()
                fields[key] = (kind, None)
            except Exception:
                fields[key] = (Any, None)
        return create_model(subgraph.get_name("State"), **fields).model_json_schema()

    def config():
        fields = getattr(subgraph.config_schema(), "model_fields", None) or {}
        if "configurable" not in fields:
            return {}
        schema = TypeAdapter(fields["configurable"].annotation).json_schema()
        for key in ("__pregel_checkpointer", "__pregel_store", "checkpoint_id", "checkpoint_ns", "thread_id"):
            schema.get("properties", {}).pop(key, None)
        return schema

    made = {"input": subgraph.get_input_jsonschema(), "output": subgraph.get_output_jsonschema(), "state": state(),
            "config": config(), "context": subgraph.get_context_jsonschema()}
    return {name: json.loads(json.dumps(schema)) for name, schema in made.items() if schema is not None}


def native_groups(graph, prefix=""):
    """Native oracle for nested groups: Pregel.get_subgraphs plus each subgraph's own
    get_graph(xray=False), ids qualified as langchain_core Graph.extend's prefix does (`parent:child`),
    and the subgraph's own schemas."""
    groups = []
    for name, subgraph in graph.get_subgraphs():
        qualified = prefix + name
        topology = native_topology(subgraph)
        group = {"id": qualified,
                 "nodes": [{"id": qualified + ":" + node["id"], "label": node["label"]} for node in topology["nodes"]],
                 "edges": [{**edge, "source": qualified + ":" + edge["source"], "target": qualified + ":" + edge["target"]}
                           for edge in topology["edges"]],
                 "schemas": native_schemas(subgraph)}
        nested = native_groups(subgraph, qualified + ":")
        if nested:
            group["groups"] = nested
        groups.append(group)
    return groups


def group_leaf_ids(groups):
    """Every grouped node id that LangGraph's own xray drawing keeps: not a nested group, not a trimmed start/end."""
    ids = set()
    for group in groups:
        nested = {child["id"] for child in group.get("groups", ())}
        ids.update(node["id"] for node in group["nodes"]
                   if node["id"] not in nested and not node["id"].endswith((":__start__", ":__end__")))
        ids.update(group_leaf_ids(group.get("groups", ())))
    return ids


def group_node_ids(groups):
    return {node["id"] for group in groups for node in group["nodes"]} | {
        node for group in groups for node in group_node_ids(group.get("groups", ()))}


def chain_source(levels):
    """A root whose `node` is a subgraph whose `node` is a subgraph ... `levels` deep."""
    lines = ['from typing import TypedDict', 'from langgraph.graph import StateGraph, START, END',
             'class State(TypedDict):', '    total: int', 'def step(state):', '    return state',
             'level = StateGraph(State)', 'level.add_node("leaf", step)',
             'level.add_edge(START, "leaf")', 'level.add_edge("leaf", END)', 'inner = level.compile()']
    for _ in range(levels):
        lines += ['level = StateGraph(State)', 'level.add_node("node", inner)',
                  'level.add_edge(START, "node")', 'level.add_edge("node", END)', 'inner = level.compile()']
    return "\n".join(lines + ['agent = inner']) + "\n"


def fan_source(width):
    """SOURCE whose `last` node is a drawable fan-out subgraph of `width` nodes (width + 2 with start/end)."""
    return SOURCE.replace('builder.add_node("last", last)', '''fan = StateGraph(State)
for i in range(WIDTH):
    fan.add_node("f" + str(i), last)
    fan.add_edge(START, "f" + str(i))
    fan.add_edge("f" + str(i), END)
builder.add_node("last", fan.compile())'''.replace("WIDTH", str(width)))


def depth_of(groups):
    return 1 + max(depth_of(group.get("groups", [])) for group in groups) if groups else 0


def cases():
    class Topology(S.Assertions):
        def test_compiled_subgraph_node_carries_a_nested_group_matching_native(self):
            with S.project(NESTED_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                module = importlib.import_module("selected")
                graph = described.get("graph")
                self.assertIsNotNone(graph)
                # The root picture is today's: the subgraph is one root node, and the group sits beside it.
                self.assertEqual({key: value for key, value in graph.items() if key != "groups"}, native_topology(module.agent))
                self.assertEqual(graph.get("groups"), native_groups(module.agent))
                group = graph["groups"][0]
                self.assertEqual(group["id"], "last")
                self.assertEqual([node["id"] for node in group["nodes"]],
                                 ["last:__start__", "last:a", "last:inner", "last:__end__"])
                self.assertIn({"source": "last:a", "target": "last:inner", "conditional": True, "label": "finish"},
                              group["edges"])
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())

        def test_subgraph_inside_a_subgraph_nests_groups_with_native_xray_ids(self):
            with S.project(NESTED_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                graph = self.ready(runtime, ["chosen"])[0].get("graph")
                module = importlib.import_module("selected")
                self.assertIsNotNone(graph)
                self.assertIn("groups", graph)
                inner = graph["groups"][0].get("groups")
                self.assertEqual(inner, native_groups(module.mid_graph, "last:"))
                self.assertEqual([group["id"] for group in inner], ["last:inner"])
                self.assertEqual([node["id"] for node in inner[0]["nodes"]],
                                 ["last:inner:__start__", "last:inner:leaf", "last:inner:__end__"])
                self.assertNotIn("groups", inner[0])
                # The same qualified ids LangGraph's own full xray drawing uses. Xray trims a subgraph's
                # start/end only when it has one edge (langchain_core Graph.trim_first_node/trim_last_node).
                xray = {name for name in module.agent.get_graph(xray=True).nodes if ":" in name}
                self.assertLessEqual(group_leaf_ids(graph["groups"]), xray)
                self.assertLessEqual(xray, group_node_ids(graph["groups"]))
                self.assertIn("last:__end__", xray)

        def test_nested_groups_are_depth_bounded_at_eight(self):
            with S.project(chain_source(10), {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertIsNotNone(graph)
                self.assertEqual({key: value for key, value in graph.items() if key != "groups"}, native_topology(module.agent))
                self.assertIn("groups", graph)
                self.assertEqual(depth_of(graph["groups"]), 8)
                deepest = graph
                for _ in range(8):
                    deepest = deepest["groups"][0]
                self.assertEqual(deepest["id"], ":".join(["node"] * 8))
                self.assertNotIn("groups", deepest)

        def test_size_bound_counts_the_whole_picture_and_omits_only_groups(self):
            for width, kept in ((250, True), (251, True), (254, True), (255, False)):
                with S.project(fan_source(width), {"chosen": "./selected.py:agent"}):
                    module = importlib.import_module("selected")
                    graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                    self.assertIsNotNone(graph)
                    self.assertEqual({key: value for key, value in graph.items() if key != "groups"},
                                     native_topology(module.agent))
                    # width + 2 grouped nodes: a drawn subgraph keeps the 256-node per-graph bound; the whole picture's bound is 2048.
                    self.assertEqual("groups" in graph, kept, width)
                    if kept:
                        self.assertEqual(graph["groups"], native_groups(module.agent))

        def test_a_reused_subgraph_gets_one_group_per_node_and_a_bounded_walk(self):
            twice = NESTED_SOURCE.replace('builder.add_edge("last", END)',
                                          'builder.add_node("again", grand_graph)\nbuilder.add_edge("first", "again")\n'
                                          'builder.add_edge("again", END)\nbuilder.add_edge("last", END)')
            with S.project(twice, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertIsNotNone(graph)
                self.assertIn("groups", graph)
                self.assertEqual(graph["groups"], native_groups(module.agent))
                self.assertEqual([group["id"] for group in graph["groups"]], ["last", "again"])
            # 30 uses of one subgraph per level, 5 levels: refused by the whole-picture bound without walking every copy.
            wide = chain_source(0).replace('agent = inner\n', '''for _ in range(5):
    level = StateGraph(State)
    for i in range(30):
        level.add_node("u" + str(i), inner)
        level.add_edge(START, "u" + str(i))
        level.add_edge("u" + str(i), END)
    inner = level.compile()
agent = inner
''')
            with S.project(wide, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                started = time.monotonic()
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertLess(time.monotonic() - started, 5)
                self.assertEqual(graph, native_topology(module.agent))

        def test_nested_group_discovery_has_no_execution_import_or_io(self):
            from langgraph.pregel import Pregel

            with S.project(NESTED_SOURCE, {"chosen": "./selected.py:agent"}) as root:
                module = importlib.import_module("selected")
                forbidden = {inspect.unwrap(method).__code__ for method in (
                    Pregel.get_graph, Pregel.get_subgraphs, Pregel.invoke, Pregel.stream, module.step, module.route)}
                calls, active = [], [False]
                def audit(event, args):
                    if active[0] and event in ("import", "open", "socket.connect", "subprocess.Popen", "os.system"):
                        calls.append(event)
                def profile(frame, event, arg):
                    if event == "call" and frame.f_code in forbidden:
                        calls.append("forbidden_call")
                sys.addaudithook(audit)
                previous = sys.getprofile()
                try:
                    active[0] = True
                    sys.setprofile(profile)
                    found = S.ADAPTER.find(module)
                finally:
                    sys.setprofile(previous)
                    active[0] = False
                self.assertEqual(calls, [])
                agent = [item for item in found if item.agent is module.agent]
                self.assertEqual(len(agent), 1)
                self.assertEqual(agent[0].entry["graph"].get("groups"), native_groups(module.agent))
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())


        def test_describe_matches_native_root_conditional_graph_without_execution(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                self.assertEqual(described.get("graph"), native_oracle())
                self.assertEqual({(edge["source"], edge["target"], edge["label"])
                                  for edge in described["graph"]["edges"] if edge["conditional"]},
                                 {("first", "last", "finish"), ("first", "__end__", "stop")})
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())
                self.assertEqual(self.ready(runtime, ["chosen"])[0]["graph"], described["graph"])

        def test_declared_child_is_a_root_node_not_an_xray_expansion(self):
            source = SOURCE.replace('builder.add_node("last", last)', '''child = StateGraph(State)
child.add_node("nested_leaf", last)
child.add_edge(START, "nested_leaf")
child.add_edge("nested_leaf", END)
builder.add_node("last", child.compile())''')
            with S.project(source, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                self.assertIn("graph", described)
                self.assertEqual({node["id"] for node in described["graph"]["nodes"]},
                                 {"__start__", "first", "last", "__end__"})
                self.assertFalse((root / "node-called").exists())

        def test_labels_are_bounded_and_sdk_objects_metadata_are_not_serialized(self):
            label = "x" * 200
            source = SOURCE.replace('"finish": "last"', repr(label) + ': "last"')
            with S.project(source, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                self.assertIn("graph", described)
                graph = described["graph"]
                self.assertEqual(set(graph), {"schema", "nodes", "edges"})
                for node in graph["nodes"]:
                    self.assertEqual(set(node), {"id", "label"})
                for edge in graph["edges"]:
                    self.assertEqual(set(edge), {"source", "target", "conditional", "label"})
                    if edge["label"] is not None:
                        self.assertLessEqual(len(edge["label"]), 120)
                self.assertIn("x" * 120, [edge["label"] for edge in graph["edges"]])
                self.assertNotIn("not display data", json.dumps(graph))

        def test_agent_tools_loop_matches_native_without_execution(self):
            # The common agent <-> tools loop: START -> agent, agent -> tools or END, tools -> agent.
            loop = SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                                  'builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})\n'
                                  'builder.add_edge("last", "first")').replace('builder.add_edge("last", END)\n', '')
            variants = [
                loop,
                loop.replace('{"finish": "last", "stop": END}', '["last", END]'),
                # A longer loop through a third node, and a node that loops on itself.
                loop.replace('builder.add_edge("last", "first")',
                             'builder.add_node("third", last)\nbuilder.add_edge("last", "third")\nbuilder.add_edge("third", "first")'),
                loop.replace('builder.add_edge("last", "first")', 'builder.add_conditional_edges("last", route, {"finish": "last", "stop": "first"})'),
            ]
            for source in variants:
                with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                    module = importlib.import_module("selected")
                    graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                    self.assertIsNotNone(graph)
                    self.assertEqual(graph, native_topology(module.agent))
                    pairs = {(edge["source"], edge["target"]) for edge in graph["edges"]}
                    self.assertIn(("first", "last"), pairs)
                    self.assertIn(("first", "__end__"), pairs)
                    self.assertFalse((root / "node-called").exists())
                    self.assertFalse((root / "route-called").exists())
            with S.project(variants[0], {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                described = self.ready(runtime, ["chosen"])[0]
                self.assertEqual({node["id"] for node in described["graph"]["nodes"]}, {"__start__", "first", "last", "__end__"})
                self.assertIn({"source": "last", "target": "first", "conditional": False, "label": None}, described["graph"]["edges"])
                self.assertFalse((root / "node-called").exists())

        def test_loop_without_a_declared_end_is_drawn_with_the_sdks_inferred_end(self):
            # Flipped from "never drawn": the SDK's inferred END edge on a loop comes from its step loop,
            # which the adapter reproduces on the static data (see test_langgraph_topology_loops.py).
            three = SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                                   'builder.add_edge("first", "last")\nbuilder.add_node("third", last)\n'
                                   'builder.add_edge("last", "third")\nbuilder.add_edge("third", "first")') \
                          .replace('builder.add_edge("last", END)', 'builder.add_edge("third", END)')
            no_end = SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                                    'builder.add_conditional_edges("first", route, ["last"])\nbuilder.add_edge("last", "first")') \
                           .replace('builder.add_edge("last", END)\n', '')
            for source in (three, no_end):
                with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                    module = importlib.import_module("selected")
                    graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                    self.assertIsNotNone(graph)
                    self.assertEqual(graph, native_topology(module.agent))
                    self.assertFalse((root / "route-called").exists())

        def test_loop_through_a_join_is_drawn_as_the_sdk_draws_it(self):
            # Flipped from "never drawn": the join's re-triggering is reproduced from the SDK's step loop.
            source = '''from typing import Annotated, TypedDict
import operator
from pathlib import Path
from langgraph.graph import StateGraph, START, END

class State(TypedDict):
    total: Annotated[int, operator.add]

def step(state):
    Path(__file__).with_name("node-called").write_text("called")
    return {"total": 1}

def route(state):
    Path(__file__).with_name("route-called").write_text("called")
    return "done"

builder = StateGraph(State)
for name in ("a", "b", "join"):
    builder.add_node(name, step)
builder.add_edge(START, "a")
builder.add_edge(START, "b")
builder.add_edge(["a", "b"], "join")
builder.add_conditional_edges("join", route, {"again": "a", "done": END})
agent = builder.compile()
'''
            with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                module = importlib.import_module("selected")
                self.assertEqual(S.ADAPTER.select(module, "agent").entry.get("graph"), native_topology(module.agent))
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())

    class TopologyControls(S.Assertions):
        def test_discovery_does_not_run_nodes_or_routing_functions(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())

        def test_existing_single_node_execution_is_unchanged(self):
            with S.project(S.GRAPH_SOURCE, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                self.ready(runtime, ["chosen"])
                self.turn(runtime, "chosen", {"total": 3, "steps": ["input", "selected"]})

        def test_oversized_node_edge_counts_and_unprintable_ids_omit_only_topology(self):
            wide = '''from typing import TypedDict
from langgraph.graph import StateGraph, START, END
class State(TypedDict):
    total: int
builder = StateGraph(State)
for i in range(COUNT):
    builder.add_node("n" + str(i), lambda state: state)
builder.add_edge(START, "n0")
for i in range(COUNT):
    builder.add_edge("n" + str(i), END)
EXTRA
agent = builder.compile()
'''
            dense = 'for i in range(33):\n    for j in range(33):\n        if i != j:\n            builder.add_edge("n" + str(i), "n" + str(j))'
            sources = [wide.replace("COUNT", "255").replace("EXTRA", ""),
                       wide.replace("COUNT", "33").replace("EXTRA", dense),
                       S.GRAPH_SOURCE.replace('"step"', repr("bad\nname"))]
            for source in sources:
                with S.project(source, {"chosen": "./selected.py:agent"}) as root, S.child(root) as runtime:
                    self.assertNotIn("graph", self.ready(runtime, ["chosen"])[0])

        def test_find_conditional_graph_has_no_construction_execution_import_or_io(self):
            from langgraph.graph import StateGraph
            from langgraph.graph.state import CompiledStateGraph
            from langgraph.pregel import Pregel
            from langchain.chat_models import init_chat_model
            from langchain_core.language_models.chat_models import BaseChatModel

            with S.project(SOURCE, {"chosen": "./selected.py:agent"}) as root:
                module = importlib.import_module("selected")
                module.a_alias = module.z_alias = module.agent
                module.agent.get_input_jsonschema()
                forbidden = {inspect.unwrap(method).__code__ for method in (
                    StateGraph.__init__, StateGraph.compile, CompiledStateGraph.__init__,
                    Pregel.get_graph, Pregel.invoke, Pregel.ainvoke, Pregel.stream, Pregel.astream,
                    init_chat_model, BaseChatModel._generate, BaseChatModel._stream,
                    asyncio.run, asyncio.create_task, asyncio.BaseEventLoop.create_task,
                    threading.Thread.start, module.first, module.last, module.route,
                )}
                calls, active = [], [False]
                def audit(event, args):
                    if active[0] and event in ("import", "open", "socket.connect", "socket.getaddrinfo",
                                               "subprocess.Popen", "os.system"):
                        calls.append(event)
                def profile(frame, event, arg):
                    if event == "call" and frame.f_code in forbidden:
                        calls.append("forbidden_call")
                sys.addaudithook(audit)
                previous = sys.getprofile()
                try:
                    active[0] = True
                    sys.setprofile(profile)
                    found = S.ADAPTER.find(module)
                finally:
                    sys.setprofile(previous)
                    active[0] = False
                self.assertEqual(calls, [])
                self.assertEqual(len(found), 1)
                self.assertEqual(found[0].entry["id"], "selected.a_alias")
                self.assertIs(found[0].agent, module.agent)
                self.assertEqual(found[0].entry.get("graph"), native_topology(module.agent))
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())

        def test_plain_waiting_and_declared_ends_match_native(self):
            variants = [
                SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                               'builder.add_edge("first", "last")'),
                SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                               'builder.add_edge(START, "last")\nbuilder.add_node("joined", last)\n'
                               'builder.add_edge(["first", "last"], "joined")\nbuilder.add_edge("joined", END)'),
                SOURCE.replace('builder.add_node("first", first, metadata={"private": "not display data"})',
                               'builder.add_node("first", first, destinations={"last": "finish", END: "stop"})')
                      .replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})', ''),
                SOURCE.replace('return "finish"', 'return "last"')
                      .replace('def route(state):', 'def route(state) -> Literal["last", "__end__"]:')
                      .replace('from typing import TypedDict', 'from typing import TypedDict, Literal')
                      .replace(', {"finish": "last", "stop": END})', ')'),
                S.GRAPH_SOURCE,
                SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                               'builder.add_edge("first", "last")\nbuilder.add_edge(["first"], "last")'),
                SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                               'builder.add_conditional_edges("first", route, ["last", END])'),
                SOURCE.replace('builder.add_node("first", first, metadata={"private": "not display data"})',
                               'builder.add_node("first", first, destinations=("last", END))')
                      .replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})', ''),
                SOURCE.replace('builder.add_edge(START, "first")', '')
                      .replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                               'builder.add_conditional_edges(START, route, {"begin": "first", "finish": "last"})')
                      .replace('builder.add_edge("last", END)', 'builder.add_edge("first", END)\nbuilder.add_edge("last", END)'),
            ]
            for source in variants:
                with S.project(source, {"chosen": "./selected.py:agent"}):
                    module = importlib.import_module("selected")
                    self.assertEqual(S.ADAPTER.select(module, "agent").entry.get("graph"),
                                     native_topology(module.agent))

        def test_undeclared_branch_omits_topology_without_executing_route(self):
            source = SOURCE.replace(', {"finish": "last", "stop": END})', ')')
            with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                module = importlib.import_module("selected")
                # No statically registered writes in this pin; never invent destinations.
                native_topology(module.agent)
                found = S.ADAPTER.find(module)
                self.assertEqual(len(found), 1)
                self.assertIs(found[0].agent, module.agent)
                self.assertNotIn("graph", found[0].entry)
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())

        def test_disconnected_component_or_orphan_is_drawn_as_the_sdk_draws_it(self):
            # Flipped from "omits the whole topology": the SDK lists unreachable nodes without edges.
            variants = [
                SOURCE.replace('builder.add_edge("last", END)',
                               'builder.add_edge("last", END)\nbuilder.add_node("b", last)\nbuilder.add_node("c", last)\n'
                               'builder.add_edge("b", "c")\nbuilder.add_edge("c", "b")'),
                SOURCE.replace('builder.add_edge("last", END)', 'builder.add_edge("last", END)\nbuilder.add_node("orphan", last)'),
            ]
            for source in variants:
                with S.project(source, {"chosen": "./selected.py:agent"}) as root:
                    module = importlib.import_module("selected")
                    selected = S.ADAPTER.select(module, "agent")
                    self.assertIs(selected.agent, module.agent)
                    self.assertEqual(selected.entry.get("graph"), native_topology(module.agent))
                    self.assertFalse((root / "route-called").exists())

        def test_staggered_barrier_is_drawn_as_the_sdk_draws_it(self):
            # Flipped from "still omits": a join whose sources finish in different steps is reproduced
            # from the SDK's step loop.
            source = SOURCE.replace('builder.add_conditional_edges("first", route, {"finish": "last", "stop": END})',
                                    'builder.add_edge("first", "last")\nbuilder.add_node("joined", last)\n'
                                    'builder.add_edge(["first", "last"], "joined")\nbuilder.add_edge("joined", END)')
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                self.assertEqual(S.ADAPTER.select(module, "agent").entry.get("graph"), native_topology(module.agent))

        def test_mixed_node_ends_and_branch_ends_keep_topology(self):
            source = SOURCE.replace('builder.add_node("first", first, metadata={"private": "not display data"})',
                                    'builder.add_node("first", first, destinations=("last",))')
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertIsNotNone(graph)
                pairs = [(edge["source"], edge["target"]) for edge in graph["edges"]]
                self.assertEqual(len(pairs), len(set(pairs)))
                self.assertIn({"source": "first", "target": "last", "conditional": True, "label": "finish"}, graph["edges"])
                self.assertIn({"source": "first", "target": "__end__", "conditional": True, "label": "stop"}, graph["edges"])

        def test_graph_without_subgraphs_has_exactly_todays_topology(self):
            for source in (SOURCE, S.GRAPH_SOURCE):
                with S.project(source, {"chosen": "./selected.py:agent"}):
                    module = importlib.import_module("selected")
                    graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                    self.assertEqual(graph, native_topology(module.agent))
                    self.assertEqual(json.dumps(graph), json.dumps(native_topology(module.agent)))
                    self.assertNotIn("groups", graph)

        def test_cyclic_subgraph_gets_a_group_matching_native(self):
            # Flipped from "no group": a cyclic child is drawn by the same step-loop reproduction as a root.
            source = SOURCE.replace('builder.add_node("last", last)', '''child = StateGraph(State)
child.add_node("a", last)
child.add_node("b", last)
child.add_edge(START, "a")
child.add_edge("a", "b")
child.add_edge("b", "a")
builder.add_node("last", child.compile())''')
            with S.project(source, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertEqual({key: value for key, value in graph.items() if key != "groups"}, native_topology(module.agent))
                self.assertEqual(graph.get("groups"), native_groups(module.agent))

        def test_optional_introspection_failure_preserves_selected_graph_identity(self):
            with S.project(SOURCE, {"chosen": "./selected.py:agent"}):
                module = importlib.import_module("selected")
                with patch.object(module.agent, "builder", None):
                    found = S.ADAPTER.select(module, "agent")
                self.assertIs(found.agent, module.agent)
                self.assertNotIn("graph", found.entry)

    return Topology, TopologyControls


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
    spec = importlib.util.spec_from_file_location("_topology_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    red, controls = cases()
    classes = (red,) if args.suite == "red" else (controls,) if args.suite == "controls" else (controls, red)
    selected = [(cls, name) for cls in classes for name in sorted(vars(cls)) if name.startswith("test_")]
    result, bindings, versions, native = S.Result(), {}, {}, {}
    with open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        try:
            bindings, versions = S.preflight(args)
            native = native_oracle()
            if {node["id"] for node in native["nodes"]} != {"__start__", "first", "last", "__end__"}:
                raise RuntimeError("native_root_topology_unavailable")
            if {(edge["source"], edge["target"], edge["label"]) for edge in native["edges"] if edge["conditional"]} != {
                    ("first", "last", "finish"), ("first", "__end__", "stop")}:
                raise RuntimeError("native_conditional_topology_unavailable")
        except Exception:
            for cls, name in selected:
                result.row(cls(name), "SETUP_ERROR", "preflight_binding_sdk_or_harness_failed")
        else:
            for cls, name in selected:
                cls(name).run(result)
    valid = [row["id"] for row in result.rows] == [cls.__name__ + "." + name for cls, name in selected]
    record = {"schema": "langgraph-topology-tests/1", "cases": result.rows,
              "exact_ids_and_count": valid, "installed_sha256": bindings, "installed_versions": versions,
              "python": sys.version.split()[0], "test_sha256": S.digest(__file__),
              "selection_helper_sha256": SELECTION_SHA256, "native_topology_oracle": native,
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
        print("SETUP_ERROR topology_fixture", flush=True)
        raise SystemExit(2)
