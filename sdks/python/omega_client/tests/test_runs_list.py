"""Run-list status filtering and paging over deterministic loopback HTTP.

These contracts simulate the protocol; they are not native-agent or
hosted-deployment acceptance evidence.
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
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_runs_list_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
RUNS_PATH = _helpers.BASE_PATH + "/studio/v1/runs"
THREAD_PATH = _helpers.BASE_PATH + "/studio/v1/threads/t%20%2F%3F%26%23%C3%A9/runs"
STATUSES = ("succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued")
RUNS = [{"id": f"r{index}", "workflowId": "echo", "status": "failed" if index % 2 == 0 else "succeeded",
         "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
         "lastCheckpointId": None, "threadId": "t /?&#é", "entryId": "echo"} for index in range(26)]
ANSWER = {"runs": RUNS, "total": 26, "limit": 500, "nextOffset": None, "extra": {"preserved": True}}
SCOPES = (({}, RUNS_PATH), ({"thread_id": "t /?&#é"}, THREAD_PATH))


class RunsListContracts(_helpers.RemoteClientTests):
    def assert_read(self, call, client, path, **params):
        url = urlsplit(call["path"])
        self.assertEqual((call["method"], url.path, call["has_body"]), ("GET", path, False))
        self.assertEqual(parse_qs(url.query, keep_blank_values=True), {k: [str(v)] for k, v in params.items()})
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("content-type", "idempotency-key", "prefer", "last-event-id"):
            self.assertNotIn(header, call["headers"])

    def async_client(self, client):
        return importlib.import_module("omega_client.aio").AsyncClient(client)

    def test_langgraph_list_options_have_keyword_only_signatures_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        asynchronous = self.async_client(client)
        for facade in (client, asynchronous):
            parameters = inspect.signature(facade.runs.list).parameters
            self.assertEqual(list(parameters), ["langgraph_thread_id", "thread_id", "status", "limit", "offset", "trace_id", "select", "headers", "params",
                                                "project", "feedback", "error_only", "unsupported"])
            for name, parameter in parameters.items():
                # The thread id given positionally is langgraph-sdk's form, which answers a list; thread_id= keeps the page.
                # Any other keyword is collected so that the refusal can name it (a run list filter the endpoint lacks).
                self.assertIs(parameter.kind, inspect.Parameter.POSITIONAL_ONLY if name == "langgraph_thread_id"
                              else inspect.Parameter.VAR_KEYWORD if name == "unsupported" else inspect.Parameter.KEYWORD_ONLY)
                if name not in ("langgraph_thread_id", "unsupported"):
                    self.assertIsNone(parameter.default)
            types = importlib.import_module("omega_client.types")
            self.assertEqual(typing.get_type_hints(facade.runs.list)["return"], typing.Union[types.RunList, typing.List[types.RunListItem]])
        self.assertTrue(inspect.iscoroutinefunction(asynchronous.runs.list))
        self.assertEqual(server.calls, [])

    def test_legacy_calls_keep_the_complete_answer_and_original_routes(self):
        server = self.fixture(responder=lambda call: json_reply(ANSWER))
        client = self.client(server)
        for scope, path in SCOPES:
            for options in ({}, {"status": None, "limit": None, "offset": None}):
                self.assertEqual(client.runs.list(**scope, **options), ANSWER)
                self.assert_read(server.calls[-1], client, path)
        self.assertEqual(len(server.calls), 4)

    def test_legacy_calls_do_not_gain_response_validation(self):
        for body in (None, {}, [], {"runs": None}):
            with self.subTest(body=body):
                server = self.fixture(responder=lambda call: json_reply(body))
                client = self.client(server)
                for scope, path in SCOPES:
                    self.assertEqual(client.runs.list(**scope), body)
                    self.assert_read(server.calls[-1], client, path)
                self.assertEqual(len(server.calls), 2)

    def test_filtered_pages_preserve_the_envelope_in_both_scopes(self):
        page = {**ANSWER, "runs": [RUNS[2], RUNS[4]], "total": 13, "nextOffset": 3}
        server = self.fixture(responder=lambda call: json_reply(page))
        client = self.client(server)
        for scope, path in SCOPES:
            options = {"status": "failed", "limit": 2, "offset": 1}
            original = dict(options)
            self.assertEqual(client.runs.list(**scope, **options), page)
            self.assertEqual(options, original)
            self.assert_read(server.calls[-1], client, path, **options)
        self.assertEqual(len(server.calls), 2)

    def test_supplied_options_activate_default_limit_and_offset(self):
        cases = [({"status": "failed"}, {"status": "failed", "limit": 10, "offset": 0}),
                 ({"status": "failed", "limit": None, "offset": None}, {"status": "failed", "limit": 10, "offset": 0}),
                 ({"offset": 0}, {"limit": 10, "offset": 0}), ({"offset": 3}, {"limit": 10, "offset": 3}),
                 ({"limit": 1}, {"limit": 1, "offset": 0}), ({"limit": 1000}, {"limit": 1000, "offset": 0}),
                 ({"offset": 2**53 - 1}, {"limit": 10, "offset": 2**53 - 1})]
        page = {"runs": [], "total": 0, "nextOffset": None}
        server = self.fixture(responder=lambda call: json_reply(page))
        client = self.client(server)
        for options, expected in cases:
            with self.subTest(options=options):
                self.assertEqual(client.runs.list(**options), page)
                self.assert_read(server.calls[-1], client, RUNS_PATH, **expected)
        self.assertEqual(len(server.calls), len(cases))

    def test_every_native_run_status_is_accepted_without_translation(self):
        runs = [{**RUNS[0], "id": f"status-{index}", "status": status} for index, status in enumerate(STATUSES)]
        server = self.fixture([json_reply({"runs": [run], "extra": "unchanged"}) for run in runs])
        client = self.client(server)
        self.assertEqual(set(STATUSES), set(typing.get_args(importlib.import_module("omega_client.types").RunStatus)))
        for status, run in zip(STATUSES, runs):
            self.assertEqual(client.runs.list(status=status), {"runs": [run], "extra": "unchanged"})
            self.assert_read(server.calls[-1], client, RUNS_PATH, status=status, limit=10, offset=0)
        self.assertEqual(len(server.calls), len(STATUSES))

    def test_empty_lists_return_empty_pages(self):
        server = self.fixture([json_reply({"runs": [], "extra": "unchanged"})])
        client = self.client(server)
        self.assertEqual(client.runs.list(status="failed", offset=3), {"runs": [], "extra": "unchanged"})
        self.assertEqual(len(server.calls), 1)
        self.assert_read(server.calls[0], client, RUNS_PATH, status="failed", limit=10, offset=3)

    def test_invalid_status_and_paging_fail_before_any_request(self):
        cases = ([{"status": value} for value in ("", "all", "timeout", "Failed", "failed ",
                                                  1, True, False, [], {}, b"failed")] +
                 [{"limit": value} for value in (0, -1, 1001, 1.0, 1.5, float("nan"), float("inf"), "10", True, False, [], {})] +
                 [{"offset": value} for value in (-1, 2**63, 0.0, 1.5, float("nan"), float("inf"), "0", True, False, [], {})])
        server = self.fixture(responder=lambda call: json_reply(ANSWER))
        client = self.client(server)
        for scope, _path in SCOPES:
            for options in cases:
                with self.subTest(scope=scope, options=options):
                    error = self.error(lambda: client.runs.list(**scope, **options), "invalid_request")
                    self.assertIsNone(error.status)
                    self.assertEqual(server.calls, [])

    def test_missing_or_non_list_runs_fields_are_invalid_responses(self):
        bodies = [None, [], 7, "runs", {}, {"__proto__": {"runs": []}}]
        bodies += [{"runs": value} for value in (None, {}, "runs", 7, False)]
        for body in bodies:
            with self.subTest(body=body):
                server = self.fixture(responder=lambda call: json_reply(body))
                client = self.client(server)
                for options in ({"status": "failed"}, {"limit": 1}, {"offset": 0}):
                    error = self.error(lambda: client.runs.list(**options), "invalid_response")
                    self.assertIsNone(error.status)
                    self.assert_read(server.calls[-1], client, RUNS_PATH, **{"limit": 10, "offset": 0, **options})
                self.assertEqual(len(server.calls), 3)

    def test_leaves_server_status_fields_unchanged(self):
        body = {"runs": [{"id": "missing"}, {"id": "nested", "__proto__": {"status": "failed"}},
                         {"id": "wrong-name", "run_status": "failed"}, {"id": "own", "status": "failed"}],
                "extra": "unchanged"}
        server = self.fixture([json_reply(body)])
        client = self.client(server)
        self.assertEqual(client.runs.list(status="failed"), body)
        self.assertEqual(len(server.calls), 1)
        self.assert_read(server.calls[0], client, RUNS_PATH, status="failed", limit=10, offset=0)

    def test_paging_does_not_mutate_the_parsed_answer(self):
        server = self.fixture()
        client = self.client(server)
        source = json.loads(json.dumps(ANSWER))
        with patch.object(client, "request", return_value=source) as request:
            result = client.runs.list(status="failed", limit=1, offset=1)
        self.assertEqual(result, ANSWER)
        self.assertEqual(source, ANSWER)
        request.assert_called_once_with("GET", "/studio/v1/runs?status=failed&limit=1&offset=1")
        self.assertEqual(server.calls, [])

    def test_server_refusals_preserve_status_code_and_details_without_retries(self):
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (404, "thread_not_found"),
                             (422, "invalid_filter"), (503, "temporarily_unavailable")):
            for scope, path in SCOPES:
                with self.subTest(status=status, scope=scope):
                    server = self.fixture([json_reply({"error": {"code": code, "message": "List refused.",
                                                               "details": {"reason": "test"}}}, status), json_reply(ANSWER)])
                    client = self.client(server)
                    error = self.error(lambda: client.runs.list(**scope, status="failed", limit=2, offset=1), code, status)
                    # A 401 says what the TypeScript client says: the method and route, the code and the next step; every other refusal keeps the message as sent.
                    if status == 401:
                        self.assertEqual(str(error), _helpers.refused_token(server.calls[0]))
                    else:
                        self.assertEqual(str(error), "List refused.")
                    self.assertEqual(error.details, {"reason": "test"})
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)
                    self.assert_read(server.calls[0], client, path, status="failed", limit=2, offset=1)

    def test_invalid_json_is_not_retried(self):
        server = self.fixture([_helpers.Reply(200, b"not JSON"), json_reply(ANSWER)])
        client = self.client(server)
        self.error(lambda: client.runs.list(limit=1), "invalid_response", 200)
        self.assertEqual(len(server.calls), 1)
        self.assert_read(server.calls[0], client, RUNS_PATH, limit=1, offset=0)

    def test_async_list_preserves_legacy_results_and_server_pages(self):
        thread_page = {**ANSWER, "runs": [RUNS[2], RUNS[4]], "total": 13, "nextOffset": 3}
        first_page = {**ANSWER, "runs": RUNS[:10], "nextOffset": 10}
        server = self.fixture([json_reply(body) for body in (ANSWER, ANSWER, thread_page, first_page)])
        client = self.client(server)
        asynchronous = self.async_client(client)

        async def exercise():
            self.assertEqual(await asynchronous.runs.list(), ANSWER)
            self.assertEqual(await asynchronous.runs.list(status=None, limit=None, offset=None), ANSWER)
            self.assertEqual(await asynchronous.runs.list(thread_id="t /?&#é", status="failed", limit=2, offset=1),
                             thread_page)
            self.assertEqual(await asynchronous.runs.list(offset=0), first_page)

        asyncio.run(exercise())
        self.assertEqual(len(server.calls), 4)
        self.assert_read(server.calls[0], client, RUNS_PATH)
        self.assert_read(server.calls[1], client, RUNS_PATH)
        self.assert_read(server.calls[2], client, THREAD_PATH, status="failed", limit=2, offset=1)
        self.assert_read(server.calls[3], client, RUNS_PATH, limit=10, offset=0)

    def test_async_validation_happens_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        asynchronous = self.async_client(client)
        error_type = importlib.import_module("omega_client").RemoteAgentError

        async def exercise():
            for options in ({"status": "timeout"}, {"limit": 0}, {"offset": -1}, {"limit": True}):
                with self.assertRaises(error_type) as caught:
                    await asynchronous.runs.list(**options)
                self.assertEqual((caught.exception.status, caught.exception.code), (None, "invalid_request"))

        asyncio.run(exercise())
        self.assertEqual(server.calls, [])

    def test_async_errors_are_not_retried(self):
        error_type = importlib.import_module("omega_client").RemoteAgentError
        for reply, status, code in ((json_reply({"runs": None}), None, "invalid_response"),
                                   (json_reply({"error": {"code": "temporarily_unavailable"}}, 503), 503, "temporarily_unavailable")):
            server = self.fixture([reply, json_reply(ANSWER)])
            client = self.client(server)
            asynchronous = self.async_client(client)

            async def exercise():
                with self.assertRaises(error_type) as caught:
                    await asynchronous.runs.list(limit=1)
                self.assertEqual((caught.exception.status, caught.exception.code), (status, code))

            asyncio.run(exercise())
            self.assertEqual(len(server.calls), 1)
            self.assert_read(server.calls[0], client, RUNS_PATH, limit=1, offset=0)


def new_suite():
    # Only these contracts, never the inherited originals a second time.
    return unittest.TestSuite(RunsListContracts(name) for name in sorted(RunsListContracts.__dict__)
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
