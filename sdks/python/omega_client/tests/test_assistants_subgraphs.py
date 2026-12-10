"""Assistant subgraphs over deterministic loopback HTTP; no external APIs or live runtime."""
import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_subgraphs_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply, json_reply, JsonResult = _helpers.Reply, _helpers.json_reply, _helpers.JsonResult

ASSISTANT = {"id": "as 1/a", "entryId": "support", "name": "Support", "versions": []}
PRESET = "/studio/v1/presets/as%201%2Fa"
GRAPH_PATH = "/studio/v1/entries/support/graph"


def descriptor(name, expanded, mode="workflow"):
    return {"workflowId": name + "-workflow", "name": name, "mode": mode, "expanded": expanded,
            "nodeCount": 2, "edgeCount": 1, "totalNodeCount": 4,
            "entryNodeIds": [name + ":input"], "outputNodeId": None,
            "extension": {"keep": [None, False]}}


def node(node_id, parent=None, subgraph=None):
    return {"id": node_id, "localId": node_id.rsplit(":", 1)[-1], "parentId": parent,
            "depth": 0 if parent is None else parent.count(":") + 1,
            "kind": "workflow" if subgraph is not None else "input", "label": None,
            "description": None, "config": {"keep": False}, "fingerprint": "sha256:fixture",
            "subgraph": subgraph}


def edge(edge_id, source, target, parent=None):
    return {"id": edge_id, "localId": edge_id.rsplit(":", 1)[-1], "parentId": parent,
            "source": source, "target": target, "kind": None, "label": None,
            "condition": None, "config": {"keep": [False, None]}}


OUTER = node("outer", subgraph=descriptor("outer", True))
INPUT = node("outer:input", "outer")
NESTED = node("outer:nested", "outer", descriptor("outer:nested", False))
EXPANDED_NESTED = {**NESTED, "subgraph": {**NESTED["subgraph"], "expanded": True}}
INNER_INPUT = node("outer:nested:input", "outer:nested")
LEAF = node("outer:nested:leaf", "outer:nested", descriptor("outer:nested:leaf", False))
PEER = node("outerish", subgraph=descriptor("outerish", True, "map"))
PEER_INPUT = node("outerish:input", "outerish")
PEER_NESTED = node("outerish:nested", "outerish", descriptor("outerish:nested", False))
# Prefixes and endpoints alone must not determine membership; parentId does.
PREFIX_ONLY = node("outer:prefix-only")
ROOT_EDGE = edge("root-edge", "outer", "outerish")
OUTER_EDGE = edge("outer:edge", INPUT["id"], NESTED["id"], "outer")
INNER_EDGE = edge("outer:nested:edge", INNER_INPUT["id"], LEAF["id"], "outer:nested")
PEER_EDGE = edge("outerish:edge", PEER_INPUT["id"], PEER_NESTED["id"], "outerish")
PREFIX_EDGE = edge("outer:prefix-edge", INPUT["id"], NESTED["id"])

SHALLOW = {"protocol": "studio-graph/1", "entryId": "support", "kind": "workflow", "static": True,
           "workflowId": "support", "name": "Support", "fingerprint": "sha256:fixture",
           "entryNodeIds": ["outer"], "outputNodeId": None, "xray": {"requested": 1, "available": 3},
           "nodes": [OUTER, INPUT, NESTED, PEER, PEER_INPUT, PEER_NESTED, PREFIX_ONLY],
           "edges": [ROOT_EDGE, OUTER_EDGE, PEER_EDGE, PREFIX_EDGE], "issues": []}
DEEP = {**SHALLOW, "xray": {"requested": 3, "available": 3},
        "nodes": [OUTER, INPUT, EXPANDED_NESTED, INNER_INPUT, LEAF, PEER, PEER_INPUT, PEER_NESTED, PREFIX_ONLY],
        "edges": [ROOT_EDGE, OUTER_EDGE, INNER_EDGE, PEER_EDGE, PREFIX_EDGE]}
SHALLOW_RESULT = {
    "outer": {**OUTER["subgraph"], "nodes": [INPUT, NESTED], "edges": [OUTER_EDGE]},
    "outer:nested": {**NESTED["subgraph"], "nodes": [], "edges": []},
    "outerish": {**PEER["subgraph"], "nodes": [PEER_INPUT, PEER_NESTED], "edges": [PEER_EDGE]},
    "outerish:nested": {**PEER_NESTED["subgraph"], "nodes": [], "edges": []},
}
DEEP_RESULT = {
    **SHALLOW_RESULT,
    "outer": {**OUTER["subgraph"], "nodes": [INPUT, EXPANDED_NESTED], "edges": [OUTER_EDGE]},
    "outer:nested": {**EXPANDED_NESTED["subgraph"], "nodes": [INNER_INPUT, LEAF], "edges": [INNER_EDGE]},
    "outer:nested:leaf": {**LEAF["subgraph"], "nodes": [], "edges": []},
}


class AssistantsSubgraphsContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        # A missing API fails the contract rather than counting as an accepted refusal.
        assistants = self.connect("http://127.0.0.1:1", _helpers.TOKEN).assistants
        self.assertTrue(callable(getattr(assistants, "get_subgraphs", None)),
                        "assistants.get_subgraphs must be implemented")

    def check_reads(self, server, xrays=(1,), entry="support"):
        self.wire(server, [("GET", PRESET)] + [
            ("GET", "/studio/v1/entries/" + entry + "/graph?xray=" + str(xray)) for xray in xrays])
        for call in server.calls:
            self.assertFalse(call["has_body"])
            self.assertIsNone(call["body"])
            self.assertEqual(call["headers"].get("accept"), "application/json")
            for header in ("content-type", "idempotency-key", "prefer", "cookie"):
                self.assertNotIn(header, call["headers"])

    def test_signature_has_only_keyword_namespace_and_recurse_options(self):
        server = self.fixture()
        operation = self.client(server).assistants.get_subgraphs
        parameters = inspect.signature(operation).parameters
        self.assertEqual([(name, parameter.default) for name, parameter in parameters.items()],
                         [("assistant_id", inspect.Parameter.empty), ("namespace", None), ("recurse", False)])
        for name in ("namespace", "recurse"):
            self.assertIs(parameters[name].kind, inspect.Parameter.KEYWORD_ONLY)
        with self.assertRaises(TypeError):
            operation("as 1/a", "outer", True)
        self.assertEqual(server.calls, [])

    def test_default_flattens_all_descriptors_including_collapsed_and_preserves_fields(self):
        server = self.fixture([json_reply(ASSISTANT), json_reply(SHALLOW)])
        result = self.client(server).assistants.get_subgraphs("as 1/a")
        self.assertIsInstance(result, dict)
        self.assertEqual(result, SHALLOW_RESULT)
        self.check_reads(server)

    def test_recursive_read_uses_available_depth_and_only_immediate_children(self):
        server = self.fixture([json_reply(ASSISTANT), json_reply(SHALLOW), json_reply(DEEP)])
        result = self.client(server).assistants.get_subgraphs("as 1/a", recurse=True)
        self.assertEqual(result, DEEP_RESULT)
        self.assertEqual([item["id"] for item in result["outer"]["nodes"]], ["outer:input", "outer:nested"])
        self.assertEqual([item["id"] for item in result["outer"]["edges"]], ["outer:edge"])
        self.check_reads(server, (1, 3))

    def test_recursive_read_is_one_extra_get_not_a_depth_walk_or_refetch_loop(self):
        for available in (2, 7):
            with self.subTest(available=available):
                first = {**SHALLOW, "xray": {"requested": 1, "available": available}}
                # Even if the refreshed document advertises more depth, never fetch a fourth response.
                final = {**DEEP, "xray": {"requested": available, "available": available + 1}}
                server = self.fixture([json_reply(ASSISTANT), json_reply(first), json_reply(final)])
                self.assertEqual(self.client(server).assistants.get_subgraphs("as 1/a", recurse=True), DEEP_RESULT)
                self.check_reads(server, (1, available))

    def test_recursive_available_zero_or_one_does_not_refetch(self):
        for available in (0, 1):
            with self.subTest(available=available):
                graph = {**SHALLOW, "xray": {"requested": 1, "available": available}}
                server = self.fixture([json_reply(ASSISTANT), json_reply(graph)])
                self.assertEqual(self.client(server).assistants.get_subgraphs("as 1/a", recurse=True), SHALLOW_RESULT)
                self.check_reads(server)

    def test_namespace_is_exact_without_recurse_and_colon_bounded_with_recurse(self):
        cases = [
            ("outer", False, ("outer",)),
            ("outer:nested", False, ("outer:nested",)),
            ("outer", True, ("outer", "outer:nested", "outer:nested:leaf")),
            ("outer:nested", True, ("outer:nested", "outer:nested:leaf")),
            ("outer:nested:leaf", True, ("outer:nested:leaf",)),
            ("outerish", True, ("outerish", "outerish:nested")),
            ("out", True, ()),
            ("nested", True, ()),
            ("outer:", True, ()),
            ("missing", False, ()),
            ("missing", True, ()),
            ("outer:input", True, ()),
        ]
        for namespace, recurse, keys in cases:
            with self.subTest(namespace=namespace, recurse=recurse):
                replies = [json_reply(ASSISTANT), json_reply(SHALLOW)] + ([json_reply(DEEP)] if recurse else [])
                server = self.fixture(replies)
                expected = DEEP_RESULT if recurse else SHALLOW_RESULT
                self.assertEqual(self.client(server).assistants.get_subgraphs(
                    "as 1/a", namespace=namespace, recurse=recurse), {key: expected[key] for key in keys})
                self.check_reads(server, (1, 3) if recurse else (1,))

    def test_final_document_replaces_rather_than_merges_initial_descriptors(self):
        final = {**DEEP, "nodes": [PEER, PEER_INPUT, PEER_NESTED], "edges": [PEER_EDGE]}
        server = self.fixture([json_reply(ASSISTANT), json_reply(SHALLOW), json_reply(final)])
        self.assertEqual(self.client(server).assistants.get_subgraphs("as 1/a", recurse=True),
                         {key: DEEP_RESULT[key] for key in ("outerish", "outerish:nested")})
        self.check_reads(server, (1, 3))

    def test_graph_without_subgraphs_returns_empty_dictionary(self):
        graph = {**SHALLOW, "nodes": [node("plain")], "edges": [], "xray": {"requested": 1, "available": 0}}
        for recurse in (False, True):
            with self.subTest(recurse=recurse):
                server = self.fixture([json_reply(ASSISTANT), json_reply(graph)])
                self.assertEqual(self.client(server).assistants.get_subgraphs("as 1/a", recurse=recurse), {})
                self.check_reads(server)

    def test_nonnull_empty_descriptor_is_not_dropped_as_falsey(self):
        graph = {**SHALLOW, "nodes": [node("empty-descriptor", subgraph={}), node("plain")], "edges": []}
        server = self.fixture([json_reply(ASSISTANT), json_reply(graph)])
        self.assertEqual(self.client(server).assistants.get_subgraphs("as 1/a"),
                         {"empty-descriptor": {"nodes": [], "edges": []}})
        self.check_reads(server)

    def test_encodes_resolved_entry_as_one_path_segment(self):
        server = self.fixture([json_reply({**ASSISTANT, "entryId": "entry /?x#"}),
                               json_reply(SHALLOW), json_reply(DEEP)])
        self.assertEqual(self.client(server).assistants.get_subgraphs("as 1/a", recurse=True), DEEP_RESULT)
        self.check_reads(server, (1, 3), "entry%20%2F%3Fx%23")

    def test_empty_and_nonstring_assistant_ids_fail_before_any_request(self):
        server = self.fixture()
        operation = self.client(server).assistants.get_subgraphs
        for assistant_id in ("", None, 1, False, {}, []):
            with self.subTest(assistant_id=assistant_id):
                error = self.error(lambda: operation(assistant_id), "invalid_request")
                self.assertIsNone(error.details)
                self.masked(error)
        self.assertEqual(server.calls, [])

    def invalid_options(self):
        return ([{"recurse": value} for value in (None, 0, 1, "true", [], {})] +
                [{"namespace": value} for value in (0, 1, False, True, [], {})] +
                [{"xray": 3}, {"unknown": True}])

    def test_invalid_options_fail_before_resolving_assistant(self):
        server = self.fixture()
        operation = self.client(server).assistants.get_subgraphs
        for options in self.invalid_options():
            with self.subTest(options=options):
                # Refusal is the contract; do not prescribe one validation exception family.
                with self.assertRaises((ValueError, TypeError, self.error_type)):
                    operation("as 1/a", **options)
        self.assertEqual(server.calls, [])

    def test_malformed_preset_stops_before_reading_graph(self):
        for answer in (None, [], "support", {}, {"entry_id": "support"}, {"entryId": ""},
                       {"entryId": None}, {"entryId": 1}, {"entryId": False}, {"entryId": []}):
            with self.subTest(answer=answer):
                server = self.fixture([json_reply(answer)])
                error = self.error(lambda: self.client(server).assistants.get_subgraphs("as 1/a"), "invalid_response")
                self.masked(error)
                self.wire(server, [("GET", PRESET)])

    def test_server_errors_at_all_three_reads_preserve_status_code_details_without_retry(self):
        for stage in (0, 1, 2):
            for status in (401, 403, 404, 409, 503):
                with self.subTest(stage=stage, status=status):
                    wire = {"code": "subgraphs_refused", "message": "Cannot read this resource.",
                            "details": {"stage": stage, "nested": [1, None, False]}}
                    replies = [json_reply(ASSISTANT), json_reply(SHALLOW)][:stage]
                    server = self.fixture(replies + [json_reply({"error": wire}, status)])
                    error = self.error(lambda: self.client(server).assistants.get_subgraphs("as 1/a", recurse=True),
                                       wire["code"], status)
                    self.assertEqual(error.details, wire["details"])
                    self.masked(error)
                    self.wire(server, [("GET", PRESET), ("GET", GRAPH_PATH + "?xray=1"),
                                       ("GET", GRAPH_PATH + "?xray=3")][:stage + 1])

    def test_third_read_transport_proxy_and_invalid_json_errors_do_not_return_partial_results(self):
        failures = [(Reply(503, b"Service unavailable"), "http_503", 503),
                    (Reply(disconnect=True), "network_error", None),
                    (Reply(200, b'{"nodes":', declared_length=100), "network_error", None),
                    (Reply(200, b"not JSON"), "invalid_response", 200)]
        for reply, code, status in failures:
            with self.subTest(code=code, reply=reply):
                server = self.fixture([json_reply(ASSISTANT), json_reply(SHALLOW), reply])
                self.error(lambda: self.client(server).assistants.get_subgraphs("as 1/a", recurse=True), code, status)
                self.check_reads(server, (1, 3))

    def test_async_facade_preserves_default_recursive_and_namespace_results(self):
        aio = importlib.import_module("omega_client.aio")
        for options, expected, xrays in [({}, SHALLOW_RESULT, (1,)),
                                         ({"recurse": True}, DEEP_RESULT, (1, 3)),
                                         ({"namespace": "outer:nested", "recurse": True},
                                          {key: DEEP_RESULT[key] for key in ("outer:nested", "outer:nested:leaf")}, (1, 3))]:
            with self.subTest(options=options):
                server = self.fixture([json_reply(ASSISTANT), json_reply(SHALLOW), json_reply(DEEP)])
                operation = aio.async_connect(server.url, _helpers.TOKEN, timeout=0.5).assistants.get_subgraphs
                self.assertTrue(inspect.iscoroutinefunction(operation))
                self.assertEqual(asyncio.run(operation("as 1/a", **options)), expected)
                self.check_reads(server, xrays)

    def test_async_validation_is_pre_request(self):
        server = self.fixture()
        operation = importlib.import_module("omega_client.aio").async_connect(
            server.url, _helpers.TOKEN, timeout=0.5).assistants.get_subgraphs
        for assistant_id in ("", None, 1, False, {}, []):
            with self.subTest(assistant_id=assistant_id):
                self.error(lambda: asyncio.run(operation(assistant_id)), "invalid_request")
        for options in self.invalid_options():
            with self.subTest(options=options):
                with self.assertRaises((ValueError, TypeError, self.error_type)):
                    asyncio.run(operation("as 1/a", **options))
        self.assertEqual(server.calls, [])

    def test_async_third_read_error_is_not_swallowed_or_retried(self):
        wire = {"code": "subgraphs_refused", "message": "Unavailable", "details": {"stage": 2, "keep": [None, False]}}
        server = self.fixture([json_reply(ASSISTANT), json_reply(SHALLOW), json_reply({"error": wire}, 503)])
        operation = importlib.import_module("omega_client.aio").async_connect(
            server.url, _helpers.TOKEN, timeout=0.5).assistants.get_subgraphs
        error = self.error(lambda: asyncio.run(operation("as 1/a", recurse=True)), wire["code"], 503)
        self.assertEqual(error.details, wire["details"])
        self.masked(error)
        self.check_reads(server, (1, 3))


def new_suite():
    return unittest.TestSuite(AssistantsSubgraphsContracts(name) for name in sorted(AssistantsSubgraphsContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Optional absolute JSON report path")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
