"""Stored-run evaluation transport contracts over deterministic loopback HTTP.

No evaluator executes here; nested records are opaque transport fixtures, not
examples of evaluator definitions accepted by a live server.
"""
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

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply, json_reply, JsonResult = _helpers.Reply, _helpers.json_reply, _helpers.JsonResult

RUN_ID = "run /café?#%"
PATH = _helpers.BASE_PATH + "/studio/v1/runs/run%20%2Fcaf%C3%A9%3F%23%25/evaluations"
REQUEST = {"evaluators": [{"fixture": {"text": "café", "values": [0, False, None]}}]}
EVALUATION = {
    "protocol": "fixture/run-evaluations", "id": "evaluation-2", "runId": RUN_ID,
    "evaluators": [{"fixture": {"version": 2}}], "score": 0, "passed": False,
    "judges": [{"fixture": {"score": 0, "passed": False}}], "createdAt": "2026-11-15T10:00:00.000Z",
}
HISTORY = {"protocol": EVALUATION["protocol"],
           "evaluations": [EVALUATION, {**EVALUATION, "id": "evaluation-1"}]}


class RunEvaluationContracts(_helpers.RemoteClientTests):
    def assert_request(self, call, client, method, body=None):
        self.assertEqual((call["method"], call["path"], call["has_body"]), (method, PATH, method == "POST"))
        if method == "POST":
            self.assertEqual(call["body"], body)
        headers = call["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + client._token)
        self.assertEqual(headers.get("accept"), "application/json")
        self.assertEqual(headers.get("content-type"), "application/json" if method == "POST" else None)
        for name in ("idempotency-key", "prefer", "cookie"):
            self.assertNotIn(name, headers)

    def test_method_names_signatures_and_public_types(self):
        server = self.fixture()
        client = self.client(server)
        self.assertEqual(list(inspect.signature(client.runs.evaluate).parameters), ["run_id", "request"])
        self.assertEqual(list(inspect.signature(client.runs.evaluations).parameters), ["run_id"])
        types = importlib.import_module("omega_client.types")
        hints = typing.get_type_hints
        self.assertEqual(hints(type(client.runs).evaluate)["request"], types.RunEvaluationRequest)
        self.assertEqual(hints(type(client.runs).evaluate)["return"], types.RunEvaluation)
        self.assertEqual(hints(type(client.runs).evaluations)["return"], types.RunEvaluationList)
        expected = {
            "RunEvaluationRequest": {"evaluators"},
            "RunEvaluation": {"protocol", "id", "runId", "evaluators", "score", "passed", "judges", "createdAt"},
            "RunEvaluationList": {"protocol", "evaluations"},
        }
        for name, fields in expected.items():
            self.assertIn(name, types.__all__)
            shape = getattr(types, name)
            self.assertEqual(set(hints(shape)), fields)
            self.assertEqual(shape.__required_keys__, fields)
        self.assertEqual(server.calls, [])

    def test_evaluate_posts_the_unchanged_body_and_returns_the_201_evaluation(self):
        server = self.fixture([json_reply(EVALUATION, 201)])
        client = self.client(server)
        body = json.loads(json.dumps(REQUEST))
        self.assertEqual(client.runs.evaluate(RUN_ID, body), EVALUATION)
        self.assertEqual(body, REQUEST)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client, "POST", REQUEST)

    def test_evaluations_preserves_the_envelope_newest_first_order_and_insertion_order_ties(self):
        server = self.fixture([json_reply(HISTORY)])
        client = self.client(server)
        self.assertEqual(client.runs.evaluations(RUN_ID), HISTORY)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client, "GET")

    def test_empty_history_is_returned_without_creating_an_evaluation(self):
        empty = {"protocol": EVALUATION["protocol"], "evaluations": []}
        server = self.fixture([json_reply(empty)])
        client = self.client(server)
        self.assertEqual(client.runs.evaluations(RUN_ID), empty)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client, "GET")

    def test_object_fields_are_neither_filled_nor_renamed_before_server_validation(self):
        server = self.fixture(responder=lambda call: json_reply(EVALUATION, 201))
        client = self.client(server)
        bodies = [{}, {"evaluators": []}, {"evaluators": REQUEST["evaluators"], "run_id": "unchanged"}]
        for body in bodies:
            client.runs.evaluate(RUN_ID, body)
            self.assert_request(server.calls[-1], client, "POST", body)
        self.assertEqual(len(server.calls), len(bodies))

    def test_empty_and_non_string_run_ids_fail_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(EVALUATION, 201))
        client = self.client(server)
        for run_id in ("", None, 0, False, [], {}, b"run"):
            for method in ("evaluate", "evaluations"):
                with self.subTest(run_id=run_id, method=method):
                    operation = (lambda: client.runs.evaluate(run_id, REQUEST)) if method == "evaluate" else (
                        lambda: client.runs.evaluations(run_id))
                    error = self.error(operation, "invalid_request")
                    self.assertIsNone(error.status)
                    self.masked(error)
        self.assertEqual(server.calls, [])

    def test_non_object_requests_fail_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(EVALUATION, 201))
        client = self.client(server)
        for body in (None, [], [REQUEST], "body", 0, True, (), b"body"):
            with self.subTest(body=body):
                error = self.error(lambda: client.runs.evaluate(RUN_ID, body), "invalid_request")
                self.assertIsNone(error.status)
                self.masked(error)
        self.assertEqual(server.calls, [])

    def test_evaluate_keeps_server_refusal_status_code_and_details(self):
        cases = [
            (400, "invalid_request", {"path": "$"}),
            (404, "not_found", {"runId": RUN_ID}),
            (409, "run_not_terminal", {"status": "running"}),
            (409, "run_not_scorable", {"reason": "Stored output unavailable"}),
            (413, "request_too_large", {"limit": 1024}),
            (422, "invalid_experiment", {"path": "$.evaluators[0]", "reason": "Unknown evaluator"}),
        ]
        for status, code, details in cases:
            with self.subTest(status=status, code=code):
                server = self.fixture([json_reply({"error": {
                    "code": code, "message": "Evaluation refused", "details": details}}, status)])
                client = self.client(server)
                error = self.error(lambda: client.runs.evaluate(RUN_ID, REQUEST), code, status)
                self.assertEqual(error.details, details)
                self.assertEqual(str(error), "Evaluation refused")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_request(server.calls[0], client, "POST", REQUEST)

    def test_evaluations_keeps_missing_run_details(self):
        details = {"runId": RUN_ID}
        server = self.fixture([json_reply({"error": {"code": "not_found", "message": "Missing run",
                                                     "details": details}}, 404)])
        client = self.client(server)
        error = self.error(lambda: client.runs.evaluations(RUN_ID), "not_found", 404)
        self.assertEqual(error.details, details)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client, "GET")

    def test_neither_method_retries_http_dispatch_or_body_failures(self):
        operations = {
            "evaluate": lambda client: client.runs.evaluate(RUN_ID, REQUEST),
            "evaluations": lambda client: client.runs.evaluations(RUN_ID),
        }
        for name, operation in operations.items():
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(method=name, failure=failure):
                    reply = {"http": Reply(503, b"Service unavailable"), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(EVALUATION, 201)])
                    client = self.client(server)
                    error = self.error(lambda: operation(client), "http_503" if failure == "http" else "network_error",
                                       503 if failure == "http" else None)
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)

    def test_async_methods_have_the_same_requests_and_responses(self):
        server = self.fixture([json_reply(EVALUATION, 201), json_reply(HISTORY)])
        client = self.client(server)
        AsyncClient = importlib.import_module("omega_client.aio").AsyncClient

        async def exercise():
            remote = AsyncClient(client)
            self.assertTrue(inspect.iscoroutinefunction(remote.runs.evaluate))
            self.assertTrue(inspect.iscoroutinefunction(remote.runs.evaluations))
            self.assertEqual(await remote.runs.evaluate(RUN_ID, REQUEST), EVALUATION)
            self.assertEqual(await remote.runs.evaluations(RUN_ID), HISTORY)

        asyncio.run(exercise())
        self.assertEqual(len(server.calls), 2)
        self.assert_request(server.calls[0], client, "POST", REQUEST)
        self.assert_request(server.calls[1], client, "GET")

    def test_async_validation_happens_when_awaited_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(EVALUATION, 201))
        AsyncClient = importlib.import_module("omega_client.aio").AsyncClient
        remote = AsyncClient(self.client(server))
        operations = [lambda: remote.runs.evaluate("", REQUEST), lambda: remote.runs.evaluations(""),
                      lambda: remote.runs.evaluate(RUN_ID, None)]
        for operation in operations:
            self.error(lambda: asyncio.run(operation()), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_async_refusals_keep_details_and_never_retry(self):
        AsyncClient = importlib.import_module("omega_client.aio").AsyncClient
        cases = [(409, "run_not_terminal", {"status": "running"}),
                 (409, "run_not_scorable", {"reason": "Stored output unavailable"}),
                 (422, "invalid_experiment", {"path": "$.evaluators[0]"}),
                 (404, "not_found", {"runId": RUN_ID}), (503, "http_503", {})]
        for method in ("evaluate", "evaluations"):
            for status, code, details in cases:
                with self.subTest(method=method, status=status, code=code):
                    server = self.fixture([json_reply({"error": {
                        "code": code, "message": "Refused", "details": details}}, status)])
                    remote = AsyncClient(self.client(server))
                    operation = (lambda: remote.runs.evaluate(RUN_ID, REQUEST)) if method == "evaluate" else (
                        lambda: remote.runs.evaluations(RUN_ID))
                    error = self.error(lambda: asyncio.run(operation()), code, status)
                    self.assertEqual(error.details, details)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    return unittest.TestSuite(RunEvaluationContracts(name) for name in sorted(RunEvaluationContracts.__dict__)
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
