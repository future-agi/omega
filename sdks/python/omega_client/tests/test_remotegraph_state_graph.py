"""RemoteGraph.get_state / aget_state fill created_at, parent_config and metadata from the server's state answer, and get_graph
returns a drawable graph, over deterministic loopback HTTP. Protocol simulation, not a native-agent acceptance test."""

import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, JsonResult = _helpers.json_reply, _helpers.JsonResult
BASE = _helpers.BASE_PATH + "/studio/v1"
CONFIG = {"configurable": {"thread_id": "t1"}}
STATE = {"values": {"x": 1}, "next": ["ask"], "checkpointId": "c2", "status": "running"}
VIEW = {"values": {"x": 1}, "next": ["ask"],
        "checkpoint": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "cp-2", "checkpoint_map": None},
        "metadata": {"source": "loop", "step": 1, "run_id": "run-1", "parents": {}},
        "created_at": "2026-11-20T00:00:00.000Z",
        "parent_checkpoint": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "cp-1", "checkpoint_map": None},
        "tasks": [], "interrupts": []}


class StateGraph(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.graph_type = importlib.import_module("omega_client").RemoteGraph

    def graph(self, answer):
        def responder(call):
            if call["method"] == "GET" and urlsplit(call["path"]).path == BASE + "/threads/t1/state":
                return json_reply(answer)
            return json_reply({"error": {"code": "unexpected"}}, 500)
        return self.graph_type(self.client(self.fixture(responder=responder)), entry="e")

    def snapshots(self, answer):
        graph = self.graph(answer)
        return graph.get_state(CONFIG), asyncio.run(graph.aget_state(CONFIG))

    def test_the_langgraph_view_of_the_state_answer_fills_the_snapshot(self):
        for state in self.snapshots({"threadId": "t1", "runId": "r1", "state": STATE, "langgraph": VIEW}):
            self.assertEqual(state.created_at, "2026-11-20T00:00:00.000Z")
            self.assertEqual(state.parent_config, {"configurable": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "cp-1"}})
            self.assertEqual(state.config, {"configurable": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "cp-2"}})
            self.assertEqual(state.metadata["step"], 1)
            self.assertEqual(state.metadata["source"], "loop")
            self.assertEqual(state.metadata["run_id"], "run-1")
            self.assertEqual(state.values, {"x": 1})

    def test_a_first_checkpoint_has_no_parent_config(self):
        for state in self.snapshots({"threadId": "t1", "runId": "r1", "state": STATE, "langgraph": {**VIEW, "parent_checkpoint": None}}):
            self.assertIsNone(state.parent_config)
            self.assertEqual(state.created_at, "2026-11-20T00:00:00.000Z")

    def test_without_the_view_created_at_and_parent_config_stay_none_and_metadata_keeps_run_id_and_status(self):
        for state in self.snapshots({"threadId": "t1", "runId": "r1", "state": STATE}):
            self.assertIsNone(state.created_at)
            self.assertIsNone(state.parent_config)
            self.assertEqual(state.metadata, {"run_id": "r1", "status": "running"})
            self.assertEqual(state.config, {"configurable": {"thread_id": "t1", "checkpoint_id": "c2"}})


def node(node_id, label=None):
    return {"id": node_id, "localId": node_id, "parentId": None, "depth": 0, "kind": "agent", "label": label, "description": None,
            "config": None, "fingerprint": "sha256:" + "0" * 64, "subgraph": None}


def edge(source, target, kind="static", label=None):
    return {"id": f"{source}->{target}", "localId": "e", "parentId": None, "source": source, "target": target, "kind": kind,
            "label": label, "condition": None, "config": None, "observed": True}


DOCUMENT = {"protocol": "studio-graph/1", "entryId": "echo", "kind": "langgraph", "static": True, "workflowId": None, "name": "Echo",
            "fingerprint": "sha256:" + "1" * 64, "entryNodeIds": ["draft"], "outputNodeId": None, "xray": {"requested": 0, "available": 0},
            "nodes": [node("draft", "Draft"), node("review"), node("sub:inner", "Inner")],
            "edges": [edge("draft", "review"), edge("review", "sub:inner", "conditional", "ok")], "issues": []}


class DrawableGraph(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.graph_type = importlib.import_module("omega_client").RemoteGraph

    def graph(self):
        server = self.fixture(responder=lambda _call: json_reply(DOCUMENT))
        return self.graph_type(self.client(server), entry="echo")

    def drawn(self):
        graph = self.graph()
        return graph.get_graph(), asyncio.run(graph.aget_graph())

    def test_nodes_are_a_dict_of_id_name_and_data(self):
        for drawable in self.drawn():
            self.assertEqual(list(drawable.nodes), ["draft", "review", "sub:inner"])
            self.assertEqual((drawable.nodes["draft"].id, drawable.nodes["draft"].name), ("draft", "Draft"))
            self.assertEqual(drawable.nodes["review"].name, "review")
            self.assertEqual(drawable.nodes["draft"].data, DOCUMENT["nodes"][0])

    def test_edges_have_source_target_conditional_and_data(self):
        for drawable in self.drawn():
            self.assertEqual([(e.source, e.target, e.conditional, e.data) for e in drawable.edges],
                             [("draft", "review", False, None), ("review", "sub:inner", True, "ok")])

    def test_draw_mermaid_lists_the_nodes_and_edges(self):
        for drawable in self.drawn():
            text = drawable.draw_mermaid()
            self.assertEqual(text.splitlines()[0], "graph TD;")
            self.assertIn("draft --> review;", text)
            self.assertIn("review -.-> sub_inner;", text)
            self.assertIn('sub_inner["Inner"];', text)

    def test_to_json_has_nodes_and_edges(self):
        for drawable in self.drawn():
            self.assertEqual(drawable.to_json(), {
                "nodes": [{"id": "draft", "name": "Draft", "data": DOCUMENT["nodes"][0]},
                          {"id": "review", "name": "review", "data": DOCUMENT["nodes"][1]},
                          {"id": "sub:inner", "name": "Inner", "data": DOCUMENT["nodes"][2]}],
                "edges": [{"source": "draft", "target": "review", "data": None, "conditional": False},
                          {"source": "review", "target": "sub:inner", "data": "ok", "conditional": True}]})
            json.dumps(drawable.to_json())

    def test_the_raw_document_stays_reachable(self):
        for drawable in self.drawn():
            self.assertEqual(drawable, DOCUMENT)
            self.assertEqual(drawable["protocol"], "studio-graph/1")
            self.assertEqual(drawable["nodes"], DOCUMENT["nodes"])
            self.assertEqual(drawable.document, DOCUMENT)
            self.assertEqual(json.loads(json.dumps(drawable)), DOCUMENT)


def new_suite():
    return unittest.TestSuite(case(name) for case in (StateGraph, DrawableGraph) for name in sorted(case.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path (optional)")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    if args.report is not None:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {status: sum(case["status"] == status for case in result.cases)
                             for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
