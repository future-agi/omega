"""Cancel with LangGraph's wait option over deterministic loopback HTTP.

The existing cancel POST is followed by one join GET only when wait=True.
These are protocol simulations, not native-agent or hosted acceptance tests.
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
Reply = _helpers.Reply
json_reply = _helpers.json_reply
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult

RUN_ID = "r 1/a?#"
RUN_PATH = _helpers.BASE_PATH + "/studio/v1/runs/r%201%2Fa%3F%23"
CANCELLED = {**run_record("server-id"), "status": "cancelled", "extra": {"checkpoint": "c1"}}
JOINED = {**run_record(RUN_ID), "status": "interrupted", "extra": {"checkpoint": "c2"}}


class CancelWaitContracts(_helpers.RemoteClientTests):
    def assert_request(self, call, client, method, suffix):
        self.assertEqual((call["method"], call["path"], call["has_body"]),
                         (method, RUN_PATH + suffix, method == "POST"))
        if method == "POST":
            self.assertEqual(call["body"], {})
        headers = call["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + client._token)
        self.assertEqual(headers.get("accept"), "application/json")
        self.assertEqual(headers.get("content-type"), "application/json" if method == "POST" else None)
        # A join asks for the early head; the cancel POST asks for nothing.
        self.assertEqual(headers.get("prefer"), "respond-early" if method == "GET" else None)
        for name in ("idempotency-key", "cookie"):
            self.assertNotIn(name, headers)
        self.assertNotIn(client._token, call["path"])

    def test_wait_is_a_boolean_keyword_only_option_defaulting_to_false(self):
        server = self.fixture()
        client = self.client(server)
        parameters = inspect.signature(client.runs.cancel).parameters
        self.assertEqual(list(parameters), ["run_id", "second", "thread_id", "action", "wait", "headers", "params"])
        self.assertEqual(parameters["action"].default, "interrupt")
        self.assertIs(parameters["wait"].default, False)
        self.assertIs(parameters["wait"].kind, inspect.Parameter.KEYWORD_ONLY)
        hints = typing.get_type_hints(type(client.runs).cancel)
        self.assertIs(hints["wait"], bool)
        self.assertEqual(hints["return"], importlib.import_module("omega_client.types").Run)
        self.assertEqual(server.calls, [])

    def test_existing_calls_and_wait_false_keep_one_unchanged_cancel_request_and_response(self):
        server = self.fixture(responder=lambda call: json_reply(CANCELLED))
        client = self.client(server)
        runs = client.runs
        self.assertEqual(runs.cancel(RUN_ID), CANCELLED)
        self.assertEqual(runs.cancel(RUN_ID, "interrupt"), CANCELLED)
        self.assertEqual(runs.cancel(RUN_ID, "rollback"), CANCELLED)
        self.assertEqual(runs.cancel(RUN_ID, action="rollback"), CANCELLED)
        self.assertEqual(runs.cancel(RUN_ID, wait=False), CANCELLED)
        self.assertEqual(runs.cancel(RUN_ID, "rollback", wait=False), CANCELLED)
        self.assertEqual(len(server.calls), 6)
        for index, call in enumerate(server.calls):
            suffix = "/cancel?action=rollback" if index in (2, 3, 5) else "/cancel"
            self.assert_request(call, client, "POST", suffix)

    def test_wait_true_joins_once_with_the_requested_id_and_returns_the_whole_joined_response(self):
        # The cancel reply is already cancelled and has a different id: neither changes the join request.
        # A rollback deletes the run, so only interrupt cancels are joined (test_runs_cancel_rollback_wait.py covers rollback).
        for action in (None, "interrupt"):
            with self.subTest(action=action):
                server = self.fixture([json_reply(CANCELLED), json_reply(JOINED)])
                client = self.client(server)
                result = (client.runs.cancel(RUN_ID, wait=True) if action is None else
                          client.runs.cancel(RUN_ID, action, wait=True))
                self.assertEqual(result, JOINED)
                self.assertEqual(len(server.calls), 2)
                self.assert_request(server.calls[0], client, "POST",
                                    "/cancel?action=rollback" if action == "rollback" else "/cancel")
                self.assert_request(server.calls[1], client, "GET", "/join")

    def test_non_boolean_wait_is_refused_before_any_request(self):
        for wait in (None, 0, 1, -1, 0.0, 1.0, "true", "false", "", [], {}, b"true"):
            with self.subTest(wait=wait):
                server = self.fixture(responder=lambda call: json_reply(CANCELLED))
                client = self.client(server)
                error = self.error(lambda: client.runs.cancel(RUN_ID, wait=wait), "invalid_request")
                self.assertIsNone(error.status)
                self.assertIsNone(error.details)
                self.assertIn("wait", str(error))
                self.masked(error)
                self.assertEqual(server.calls, [])

    def test_wait_cannot_be_passed_positionally(self):
        server = self.fixture()
        client = self.client(server)
        with self.assertRaises(TypeError):
            client.runs.cancel(RUN_ID, "interrupt", True)
        self.assertEqual(server.calls, [])

    def test_cancel_refusal_keeps_status_code_and_details_without_joining_or_retrying(self):
        for status in (400, 401, 403, 404, 409, 503):
            with self.subTest(status=status):
                details = {"runId": RUN_ID, "reason": {"stopped": True}}
                server = self.fixture([
                    json_reply({"error": {"code": "cancel_refused", "message": "Cannot cancel.", "details": details}}, status),
                    json_reply(JOINED)])
                client = self.client(server)
                error = self.error(lambda: client.runs.cancel(RUN_ID, wait=True), "cancel_refused", status)
                self.assertEqual(error.details, details)
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_request(server.calls[0], client, "POST", "/cancel")

    def test_join_refusal_keeps_status_code_and_details_without_retry_or_cancel_response_fallback(self):
        for status in (404, 503):
            with self.subTest(status=status):
                details = {"runId": RUN_ID}
                server = self.fixture([
                    json_reply(CANCELLED),
                    json_reply({"error": {"code": "join_refused", "message": "Cannot join.", "details": details}}, status),
                    json_reply(JOINED)])
                client = self.client(server)
                error = self.error(lambda: client.runs.cancel(RUN_ID, "interrupt", wait=True), "join_refused", status)
                self.assertEqual(error.details, details)
                self.masked(error)
                self.assertEqual(len(server.calls), 2)
                self.assert_request(server.calls[0], client, "POST", "/cancel")
                self.assert_request(server.calls[1], client, "GET", "/join")

    def test_neither_request_retries_a_proxy_503_disconnect_or_truncated_response(self):
        for failed_index in (0, 1):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(failed_index=failed_index, failure=failure):
                    reply = {"http": Reply(503, b"<html>Service unavailable</html>"),
                             "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    replies = ([json_reply(CANCELLED)] if failed_index else []) + [reply, json_reply(JOINED)]
                    server = self.fixture(replies)
                    client = self.client(server)
                    error = self.error(lambda: client.runs.cancel(RUN_ID, wait=True),
                                       "http_503" if failure == "http" else "network_error",
                                       503 if failure == "http" else None)
                    self.masked(error)
                    self.assertEqual(len(server.calls), failed_index + 1)
                    self.assert_request(server.calls[0], client, "POST", "/cancel")
                    if failed_index:
                        self.assert_request(server.calls[1], client, "GET", "/join")

    def test_async_facade_forwards_wait_and_returns_the_joined_response(self):
        server = self.fixture([json_reply(CANCELLED), json_reply(JOINED)])
        client = self.client(server)
        async_client = importlib.import_module("omega_client.aio").AsyncClient(client)
        self.assertEqual(asyncio.run(async_client.runs.cancel(RUN_ID, wait=True)), JOINED)
        self.assertEqual(len(server.calls), 2)
        self.assert_request(server.calls[0], client, "POST", "/cancel")
        self.assert_request(server.calls[1], client, "GET", "/join")

    def test_async_facade_refuses_non_boolean_wait_before_any_request(self):
        server = self.fixture()
        client = self.client(server)
        async_client = importlib.import_module("omega_client.aio").AsyncClient(client)
        error = self.error(lambda: asyncio.run(async_client.runs.cancel(RUN_ID, wait=1)), "invalid_request")
        self.masked(error)
        self.assertEqual(server.calls, [])


def new_suite():
    # Do not run inherited contracts a second time under discovery or script invocation.
    return unittest.TestSuite(CancelWaitContracts(name) for name in sorted(CancelWaitContracts.__dict__)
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
