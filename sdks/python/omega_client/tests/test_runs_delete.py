"""Run deletion contracts over deterministic loopback HTTP; no live deployment."""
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

# A 401 adds the next step after the server's message; every other refusal keeps the message as sent.

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("runs_delete_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
RUN_ID = "run /café?#%"
PATH = _helpers.BASE_PATH + "/studio/v1/runs/run%20%2Fcaf%C3%A9%3F%23%25"
RESULT = {"deleted": RUN_ID, "extra": {"preserved": [False, 0, None]}}
REFUSALS = ((400, "invalid_request"), (401, "unauthorized"), (403, "forbidden"),
            (404, "not_found"), (409, "run_not_finished"), (422, "idempotency_conflict"),
            (503, "temporarily_unavailable"))


class RunsDeleteContracts(_helpers.RemoteClientTests):
    def async_client(self, client):
        return importlib.import_module("omega_client.aio").AsyncClient(client)

    def assert_request(self, call, client, key=None):
        self.assertEqual((call["method"], call["path"], call["has_body"]), ("DELETE", PATH, False))
        headers = call["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + client._token)
        self.assertEqual(headers.get("accept"), "application/json")
        if key is None:
            self.assertNotIn("idempotency-key", headers)
        else:
            self.assertEqual(headers.get("idempotency-key"), key)
        for name in ("content-type", "prefer", "last-event-id", "cookie"):
            self.assertNotIn(name, headers)

    def test_signature_and_public_result_type_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        types = importlib.import_module("omega_client.types")
        for facade in (client, self.async_client(client)):
            method = facade.runs.delete
            parameters = inspect.signature(method).parameters
            self.assertEqual(list(parameters), ["run_id", "second", "thread_id", "idempotency_key", "headers", "params"])
            self.assertIs(parameters["run_id"].kind, inspect.Parameter.POSITIONAL_OR_KEYWORD)
            self.assertIs(parameters["run_id"].default, parameters["second"].default)
            self.assertIs(parameters["idempotency_key"].kind, inspect.Parameter.KEYWORD_ONLY)
            self.assertIsNone(parameters["idempotency_key"].default)
            self.assertIs(typing.get_type_hints(method)["return"], types.RunDeleted)
        self.assertIn("RunDeleted", types.__all__)
        self.assertIs(importlib.import_module("omega_client").RunDeleted, types.RunDeleted)
        self.assertEqual(typing.get_type_hints(types.RunDeleted), {"deleted": str, "receiptId": str})
        self.assertEqual(types.RunDeleted.__required_keys__, {"deleted"})
        self.assertTrue(inspect.iscoroutinefunction(self.async_client(client).runs.delete))
        self.assertEqual(server.calls, [])

    def test_bodyless_encoded_delete_returns_complete_200_body(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        client = self.client(server)
        self.assertEqual(client.runs.delete(RUN_ID), RESULT)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client)

    def test_optional_key_is_only_a_header_and_none_omits_it(self):
        server = self.fixture(responder=lambda call: _helpers.json_reply(RESULT))
        client = self.client(server)
        for key in (None, "delete-run-1"):
            self.assertEqual(client.runs.delete(run_id=RUN_ID, idempotency_key=key), RESULT)
            self.assert_request(server.calls[-1], client, key)
        self.assertEqual(len(server.calls), 2)

    def test_parsed_result_is_returned_without_copying_or_validation(self):
        server = self.fixture()
        client = self.client(server)
        for result in (RESULT, {}, {"__proto__": {"deleted": RUN_ID}}):
            with patch.object(client, "_exchange", return_value=(result, {})) as request:
                self.assertIs(client.runs.delete(RUN_ID), result)
            request.assert_called_once_with("DELETE", "/studio/v1/runs/run%20%2Fcaf%C3%A9%3F%23%25", headers={})
        self.assertEqual(server.calls, [])

    def test_empty_and_non_string_run_ids_fail_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        for run_id in ("", None, 0, 1, False, True, [], {}, b"run", ".", ".."):
            with self.subTest(run_id=run_id):
                self.error(lambda: client.runs.delete(run_id), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_second_positional_and_unknown_options_fail_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        # A second positional is langgraph-sdk's run id (the first is then its thread id), so it is no longer refused.
        for operation in (lambda: client.runs.delete(RUN_ID, unknown="x"),
                          lambda: client.runs.delete(RUN_ID, "key", "more")):
            with self.assertRaises(TypeError):
                operation()
        self.error(lambda: client.runs.delete("thread", RUN_ID, thread_id="thread"), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_whitespace_id_matches_existing_run_id_handling(self):
        server = self.fixture([_helpers.json_reply({"deleted": " "})])
        client = self.client(server)
        self.assertEqual(client.runs.delete(" "), {"deleted": " "})
        self.assertEqual(len(server.calls), 1)
        self.assertEqual(server.calls[0]["path"], _helpers.BASE_PATH + "/studio/v1/runs/%20")

    def test_server_refusals_preserve_fields_without_retries(self):
        for status, code in REFUSALS:
            with self.subTest(status=status):
                details = {"runId": RUN_ID, "reason": "fixture", "nested": [False, None]}
                server = self.fixture([_helpers.json_reply({"error": {
                    "code": code, "message": "Delete refused", "details": details}}, status),
                    _helpers.json_reply(RESULT)])
                client = self.client(server)
                error = self.error(lambda: client.runs.delete(RUN_ID, idempotency_key="key"), code, status)
                self.assertEqual(str(error), _helpers.refused_token(server.calls[0]) if status == 401 else "Delete refused")
                self.assertEqual(error.details, details)
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_request(server.calls[0], client, "key")

    def test_error_details_keep_existing_secret_redaction(self):
        server = self.fixture([_helpers.json_reply({"error": {
            "code": "invalid_request", "message": "Refused " + _helpers.TOKEN,
            "details": {"secret": _helpers.TOKEN, "reason": "unchanged"}}}, 400)])
        error = self.error(lambda: self.client(server).runs.delete(RUN_ID), "invalid_request", 400)
        self.assertEqual(error.details, {"secret": "[redacted]", "reason": "unchanged"})
        self.masked(error)
        self.assertEqual(len(server.calls), 1)

    def test_transport_and_invalid_json_failures_are_not_retried(self):
        for reply, code, status in ((_helpers.Reply(disconnect=True), "network_error", None),
                                    (_helpers.Reply(200, b"not JSON"), "invalid_response", 200)):
            with self.subTest(code=code):
                server = self.fixture([reply, _helpers.json_reply(RESULT)])
                client = self.client(server)
                self.error(lambda: client.runs.delete(RUN_ID), code, status)
                self.assertEqual(len(server.calls), 1)
                self.assert_request(server.calls[0], client)

    def test_async_delete_has_same_transport_and_complete_result(self):
        server = self.fixture(responder=lambda call: _helpers.json_reply(RESULT))
        client = self.client(server)
        remote = self.async_client(client)
        for key in (None, "async-delete-key"):
            self.assertEqual(asyncio.run(remote.runs.delete(RUN_ID, idempotency_key=key)), RESULT)
            self.assert_request(server.calls[-1], client, key)
        self.assertEqual(len(server.calls), 2)

    def test_async_validation_and_positional_rejection_precede_dispatch(self):
        server = self.fixture()
        remote = self.async_client(self.client(server))
        for run_id in ("", None, 0, False, [], {}, b"run"):
            self.error(lambda: asyncio.run(remote.runs.delete(run_id)), "invalid_request")
        with self.assertRaises(TypeError):
            asyncio.run(remote.runs.delete(RUN_ID, unknown="x"))
        self.assertEqual(server.calls, [])

    def test_async_refusals_preserve_fields_without_retries(self):
        for status, code in REFUSALS:
            with self.subTest(status=status):
                details = {"runId": RUN_ID, "reason": "fixture"}
                server = self.fixture([_helpers.json_reply({"error": {
                    "code": code, "message": "Delete refused", "details": details}}, status),
                    _helpers.json_reply(RESULT)])
                client = self.client(server)
                remote = self.async_client(client)
                error = self.error(lambda: asyncio.run(remote.runs.delete(RUN_ID)), code, status)
                self.assertEqual(str(error), _helpers.refused_token(server.calls[0]) if status == 401 else "Delete refused")
                self.assertEqual(error.details, details)
                self.assertEqual(len(server.calls), 1)
                self.assert_request(server.calls[0], client)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(RunsDeleteContracts(name) for name in sorted(RunsDeleteContracts.__dict__)
                              if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases)
                       for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
