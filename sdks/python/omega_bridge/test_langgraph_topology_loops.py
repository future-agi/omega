"""Cloud-only root topology of loops and joins; real pinned SDK and existing loopback child.

The native oracle is graph.get_graph(xray=False) on the same compiled graph, never the adapter. Describe
must draw what the SDK draws for a loop whose END the SDK infers, a join reached at several depths, a
staggered barrier, a loop through a join and unreachable nodes, without running any node or router.
Reuses the harness of test_langgraph_topology.py.
"""
from __future__ import annotations

import argparse
import contextlib
import hashlib
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys

HERE = Path(__file__).parent
SELECTION_SHA256 = "b3887e43bd6873d04f4665d22331948b4aba21923b443639e8695bc80f940d58"
S = None
T = None
GRAPHS = {"chosen": "./selected.py:agent"}
HEADER = '''from typing import Annotated, TypedDict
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
    return "go"

builder = StateGraph(State)
'''
CASES = {
    # agent <-> tools with a branch that declares no END: the SDK infers one from its step loop.
    "loop_without_declared_end": '''builder.add_node("agent", step)
builder.add_node("tools", step)
builder.add_edge(START, "agent")
builder.add_conditional_edges("agent", route, ["tools"])
builder.add_edge("tools", "agent")
''',
    # A three node loop with no way out.
    "three_node_loop": '''for name in ("a", "b", "c"):
    builder.add_node(name, step)
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("b", "c")
builder.add_edge("c", "a")
''',
    # A join whose sources are reached at two depths.
    "join_at_two_depths": '''for name in ("a", "b", "c", "d", "e"):
    builder.add_node(name, step)
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("b", "c")
builder.add_edge("a", "d")
builder.add_edge(["c", "d"], "e")
builder.add_edge("e", END)
''',
    # A staggered barrier: one source is also the other's predecessor.
    "staggered_barrier": '''for name in ("first", "last", "joined"):
    builder.add_node(name, step)
builder.add_edge(START, "first")
builder.add_edge("first", "last")
builder.add_edge(["first", "last"], "joined")
builder.add_edge("joined", END)
''',
    # A join inside a loop.
    "loop_through_a_join": '''for name in ("a", "b", "join"):
    builder.add_node(name, step)
builder.add_edge(START, "a")
builder.add_edge(START, "b")
builder.add_edge(["a", "b"], "join")
builder.add_conditional_edges("join", route, {"go": "a", "done": END})
''',
    # Nodes nothing reaches, one of them in a cycle: the SDK still lists them.
    # A deferred join after a fan-out: native marks it defer and draws the same edges.
    "defer_after_fan_out": '''for name in ("a", "b", "c"):
    builder.add_node(name, step)
builder.add_node("d", step, defer=True)
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("a", "c")
builder.add_edge("b", "d")
builder.add_edge("c", "d")
''',
    # A deferred node inside a loop that routes back to the start of the fan-out.
    "defer_inside_a_loop": '''for name in ("a", "b", "c"):
    builder.add_node(name, step)
builder.add_node("d", step, defer=True)
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("a", "c")
builder.add_edge("b", "d")
builder.add_edge("c", "d")
builder.add_conditional_edges("d", route, ["a"])
''',
    # A node with its own error handler: native lists the `__error_handler__<node>` node too.
    "node_error_handler": '''builder.add_node("a", step, error_handler=step)
builder.add_node("b", step)
builder.add_edge(START, "a")
builder.add_edge("a", "b")
''',
    # A deferred chain end and a handled node together.
    "defer_with_error_handler": '''builder.add_node("a", step, error_handler=step)
builder.add_node("b", step, defer=True)
builder.add_edge(START, "a")
builder.add_edge("a", "b")
builder.add_edge("b", END)
''',
    "unreachable_nodes": '''for name in ("a", "orphan", "x", "y"):
    builder.add_node(name, step)
builder.add_edge(START, "a")
builder.add_edge("a", END)
builder.add_edge("x", "y")
builder.add_edge("y", "x")
''',
}


def cases():
    class Loops(S.Assertions):
        def drawn_like_native(self, name):
            source = HEADER + CASES[name] + "agent = builder.compile()\n"
            with S.project(source, GRAPHS) as root:
                module = importlib.import_module("selected")
                graph = S.ADAPTER.select(module, "agent").entry.get("graph")
                self.assertIsNotNone(graph)
                self.assertEqual(graph, T.native_topology(module.agent))
                self.assertFalse((root / "node-called").exists())
                self.assertFalse((root / "route-called").exists())

    class LoopTopology(Loops):
        pass

    for key in CASES:
        setattr(LoopTopology, "test_" + key + "_is_drawn_as_the_sdk_draws_it",
                lambda self, key=key: self.drawn_like_native(key))
    return (LoopTopology,)


def main():
    global S, T
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("bridge-root", "bootstrap", "fixture", "registry-sha256", "bootstrap-sha256", "adapter-sha256", "out"):
        parser.add_argument("--" + name, required=True)
    parser.add_argument("--suite", choices=("all",), default="all")
    args = parser.parse_args()
    selection = HERE / "test_langgraph_selection.py"
    if hashlib.sha256(selection.read_bytes()).hexdigest() != SELECTION_SHA256:
        raise RuntimeError("selection_helper_binding_failed")
    spec = importlib.util.spec_from_file_location("_topology_loops_selection", selection)
    S = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = S
    spec.loader.exec_module(S)
    tspec = importlib.util.spec_from_file_location("_topology_loops_harness", HERE / "test_langgraph_topology.py")
    T = importlib.util.module_from_spec(tspec)
    sys.modules[tspec.name] = T
    tspec.loader.exec_module(T)
    T.S = S
    classes = cases()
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
    record = {"schema": "langgraph-topology-loops-tests/1", "cases": result.rows, "exact_ids_and_count": valid,
              "installed_sha256": bindings, "installed_versions": versions, "python": sys.version.split()[0],
              "test_sha256": S.digest(__file__), "selection_helper_sha256": SELECTION_SHA256,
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
        print("SETUP_ERROR topology_loops_fixture", flush=True)
        raise SystemExit(2)
