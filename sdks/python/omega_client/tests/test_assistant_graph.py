"""Assistant graph and schema reads over deterministic loopback HTTP, without external APIs."""
import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import typing
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply, json_reply, JsonResult = _helpers.Reply, _helpers.json_reply, _helpers.JsonResult

ASSISTANT = {"id": "as 1/a", "entryId": "support", "name": "Support", "versions": []}
GRAPH = {"protocol": "studio-graph/1", "entryId": "support", "kind": "workflow", "static": True,
         "workflowId": "support", "name": "Support", "fingerprint": "sha256:example", "entryNodeIds": [],
         "outputNodeId": None, "xray": {"requested": 2, "available": 3}, "nodes": [], "edges": [], "issues": [],
         "extension": {"keep": [None, False]}}
SCHEMAS = {"protocol": "studio-schemas/1", "entryId": "support",
           "input": {"source": "manifest", "schema": {"type": "object"}}, "output": None, "state": None,
           "config": {"source": "langgraph", "schema": {"type": "object"}}, "context": None,
           "tools": [], "extension": {"keep": [None, False]}}
OPERATIONS = (("get_graph", "graph", GRAPH), ("get_schemas", "schemas", SCHEMAS))
PRESET = "/studio/v1/presets/as%201%2Fa"


class AssistantGraphContracts(_helpers.RemoteClientTests):
    def check_reads(self, server, suffix):
        self.wire(server, [("GET", PRESET), ("GET", "/studio/v1/entries/support/" + suffix)])
        for call in server.calls:
            self.assertFalse(call["has_body"])
            self.assertIsNone(call["body"])
            self.assertEqual(call["headers"].get("accept"), "application/json")
            for header in ("content-type", "idempotency-key", "prefer", "cookie"):
                self.assertNotIn(header, call["headers"])

    def test_names_and_signatures(self):
        server = self.fixture()
        assistants = self.client(server).assistants
        graph = inspect.signature(assistants.get_graph).parameters
        self.assertEqual([(name, value.default) for name, value in graph.items()],
                         [("assistant_id", inspect.Parameter.empty), ("xray", 0)])
        self.assertEqual(list(inspect.signature(assistants.get_schemas).parameters), ["assistant_id"])
        self.assertEqual(server.calls, [])

    def test_public_typed_results(self):
        types = importlib.import_module("omega_client.types")
        server = self.fixture()
        assistants = self.client(server).assistants
        for name, type_name, sample in (("get_graph", "GraphDocument", GRAPH),
                                        ("get_schemas", "EntrySchemas", SCHEMAS)):
            with self.subTest(method=name):
                result_type = getattr(types, type_name)
                self.assertIn(type_name, types.__all__)
                self.assertEqual(typing.get_type_hints(getattr(type(assistants), name))["return"], result_type)
                self.assertEqual(set(typing.get_type_hints(result_type)), set(sample) - {"extension"})
        self.assertEqual(server.calls, [])

    def test_resolves_assistant_then_returns_entry_response_unchanged(self):
        for name, suffix, result in OPERATIONS:
            with self.subTest(method=name):
                server = self.fixture([json_reply(ASSISTANT), json_reply(result)])
                self.assertEqual(getattr(self.client(server).assistants, name)("as 1/a"), result)
                self.check_reads(server, suffix)

    def test_encodes_resolved_entry_as_one_path_segment(self):
        for name, suffix, result in OPERATIONS:
            with self.subTest(method=name):
                server = self.fixture([json_reply({**ASSISTANT, "entryId": "entry /?x#"}), json_reply(result)])
                getattr(self.client(server).assistants, name)("as 1/a")
                self.wire(server, [("GET", PRESET), ("GET", "/studio/v1/entries/entry%20%2F%3Fx%23/" + suffix)])

    def test_xray_is_identical_to_client_graph_and_only_sent_on_the_second_read(self):
        for xray in (0, -1, 1, 2, 99, 100, 1.5, False, True):
            with self.subTest(xray=xray):
                server = self.fixture([json_reply(ASSISTANT), json_reply(GRAPH), json_reply(GRAPH)])
                client = self.client(server)
                self.assertEqual(client.assistants.get_graph("as 1/a", xray=xray), GRAPH)
                client.graph("support", xray=xray)
                encoded = "true" if xray is True else str(xray)
                suffix = "?xray=" + encoded if xray > 0 else ""
                self.assertEqual([call["path"] for call in server.calls], [
                    _helpers.BASE_PATH + PRESET,
                    _helpers.BASE_PATH + "/studio/v1/entries/support/graph" + suffix,
                    _helpers.BASE_PATH + "/studio/v1/entries/support/graph" + suffix])
                self.assertTrue(all(call["method"] == "GET" and not call["has_body"] for call in server.calls))

    def test_empty_and_non_string_assistant_ids_are_refused_before_any_request(self):
        server = self.fixture()
        client = self.client(server)
        for name, _suffix, _result in OPERATIONS:
            for value in ("", None, 1, False, {}, []):
                with self.subTest(method=name, value=value):
                    error = self.error(lambda: getattr(client.assistants, name)(value), "invalid_request")
                    self.assertIsNone(error.details)
                    self.masked(error)
        self.assertEqual(server.calls, [])

    def test_malformed_assistant_stops_after_one_request(self):
        answers = (None, [], "support", 7, {}, {"entry_id": "support"}, {"entryId": None},
                   {"entryId": 1}, {"entryId": False}, {"entryId": []}, {"entryId": {}}, {"entryId": ""})
        for name, _suffix, _result in OPERATIONS:
            for answer in answers:
                with self.subTest(method=name, answer=answer):
                    server = self.fixture([json_reply(answer)])
                    client = self.client(server)
                    error = self.error(lambda: getattr(client.assistants, name)("as 1/a"), "invalid_response")
                    self.assertIsNone(error.details)
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)

    def test_only_an_owned_dictionary_key_can_resolve_the_entry(self):
        class WithAttribute(dict):
            entryId = "support"

        class WithMissing(dict):
            def __missing__(self, key):
                raise AssertionError("must not resolve a missing key")

        server = self.fixture()
        client = self.client(server)
        for name, _suffix, _result in OPERATIONS:
            for answer in (WithAttribute(), WithMissing()):
                with self.subTest(method=name, answer=type(answer).__name__):
                    with patch.object(client, "request", return_value=answer) as request:
                        self.error(lambda: getattr(client.assistants, name)("as 1/a"), "invalid_response")
                        self.assertEqual(request.call_count, 1)
        self.assertEqual(server.calls, [])

    def test_second_response_is_not_reconstructed(self):
        server = self.fixture()
        client = self.client(server)
        for name, _suffix, result in OPERATIONS:
            with patch.object(client, "request", side_effect=[ASSISTANT, result]) as request:
                self.assertIs(getattr(client.assistants, name)("as 1/a"), result)
                self.assertEqual(request.call_count, 2)
        self.assertEqual(server.calls, [])

    def test_server_refusals_at_either_request_keep_status_code_and_details(self):
        for name, _suffix, _result in OPERATIONS:
            for stage in (0, 1):
                for status in (401, 403, 404, 409, 503):
                    with self.subTest(method=name, stage=stage, status=status):
                        wire = {"code": "read_refused", "message": "Cannot read this resource.",
                                "details": {"reason": "unavailable", "nested": [1, None]}}
                        server = self.fixture([json_reply(ASSISTANT)] * stage + [json_reply({"error": wire}, status)])
                        client = self.client(server)
                        error = self.error(lambda: getattr(client.assistants, name)("as 1/a"), wire["code"], status)
                        self.assertEqual(error.details, wire["details"])
                        self.masked(error)
                        self.assertEqual(len(server.calls), stage + 1)

    def test_proxy_503_and_transport_failures_at_either_request_are_not_retried(self):
        for name, _suffix, _result in OPERATIONS:
            for stage in (0, 1):
                for failure in ("proxy", "disconnect", "truncated"):
                    with self.subTest(method=name, stage=stage, failure=failure):
                        reply = {"proxy": Reply(503, b"Service unavailable"), "disconnect": Reply(disconnect=True),
                                 "truncated": Reply(200, b'{"entryId":', declared_length=100)}[failure]
                        server = self.fixture([json_reply(ASSISTANT)] * stage + [reply])
                        client = self.client(server)
                        self.error(lambda: getattr(client.assistants, name)("as 1/a"),
                                   "http_503" if failure == "proxy" else "network_error",
                                   503 if failure == "proxy" else None)
                        self.assertEqual(len(server.calls), stage + 1)

    def test_invalid_json_at_either_request_keeps_existing_response_error(self):
        for name, _suffix, _result in OPERATIONS:
            for stage in (0, 1):
                with self.subTest(method=name, stage=stage):
                    server = self.fixture([json_reply(ASSISTANT)] * stage + [Reply(200, b"not JSON")])
                    client = self.client(server)
                    self.error(lambda: getattr(client.assistants, name)("as 1/a"), "invalid_response", 200)
                    self.assertEqual(len(server.calls), stage + 1)

    def test_async_facade_exposes_both_names_with_the_same_two_reads(self):
        aio = importlib.import_module("omega_client.aio")
        for name, suffix, result in OPERATIONS:
            with self.subTest(method=name):
                server = self.fixture([json_reply(ASSISTANT), json_reply(result)])
                client = aio.async_connect(server.url, _helpers.TOKEN, timeout=0.5)
                operation = getattr(client.assistants, name)
                self.assertTrue(inspect.iscoroutinefunction(operation))
                self.assertEqual(asyncio.run(operation("as 1/a")), result)
                self.check_reads(server, suffix)


def new_suite():
    return unittest.TestSuite(AssistantGraphContracts(name) for name in sorted(AssistantGraphContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
