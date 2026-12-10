"""Stateless run batches over deterministic loopback HTTP, not live-provider acceptance."""

import argparse
import asyncio
import copy
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest

# A 401 adds the next step after the server's message; every other refusal keeps the message as sent.

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, JsonResult = _helpers.json_reply, _helpers.JsonResult
PATH = "/studio/v1/runs/batch"
RUNS = [{"entry": "echo", "input": {"text": "first /é"}, "metadata": {"position": 0},
         "model": "fixture-model", "multitaskStrategy": "enqueue",
         "breakpoints": {"before": ["answer"]}, "webhook": "https://example.invalid/result",
         "webhookContext": {"batch": "fixture"}},
        {"entry": "echo", "input": None, "metadata": {"position": 1}}]
ANSWER = {"runs": [_helpers.run_record("z-first", "queued", metadata={"position": 0}),
                   _helpers.run_record("a-second", "running", metadata={"position": 1})]}


class RunsCreateBatchContracts(_helpers.RemoteClientTests):
    def async_client(self, server):
        return importlib.import_module("omega_client.aio").AsyncClient(self.client(server))

    def test_signature(self):
        server = self.fixture()
        method = self.client(server).runs.create_batch
        parameters = inspect.signature(method).parameters
        self.assertEqual(list(parameters), ["runs", "idempotency_key"])
        self.assertIs(parameters["idempotency_key"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIsNone(parameters["idempotency_key"].default)
        async_method = self.async_client(server).runs.create_batch
        self.assertTrue(inspect.iscoroutinefunction(async_method))
        self.assertEqual(inspect.signature(async_method), inspect.signature(method))
        self.assertEqual(server.calls, [])

    def test_path_body_headers_and_order_match_stateless_create_bodies(self):
        server = self.fixture([json_reply(ANSWER)] + [json_reply(run) for run in ANSWER["runs"]])
        client = self.client(server)
        method = client.runs.create_batch
        runs = copy.deepcopy(RUNS)
        before = copy.deepcopy(runs)
        self.assertEqual(method(runs, idempotency_key="whole-batch"), ANSWER["runs"])
        self.wire(server, [("POST", PATH)])
        call = server.calls[0]
        self.assertEqual(call["body"], {"runs": runs})
        self.assertEqual(call["headers"].get("idempotency-key"), "whole-batch")
        self.assertEqual(call["headers"].get("content-type"), "application/json")
        self.assertEqual(call["headers"].get("accept"), "application/json")
        for run in runs:
            client.runs.create(run)
        self.wire(server, [("POST", PATH)] + [("POST", "/studio/v1/runs")] * 2)
        self.assertEqual(call["body"]["runs"], [single["body"] for single in server.calls[1:]])
        self.assertEqual(runs, before)

    def test_list_tuple_and_inclusive_size_boundaries_without_idempotency_key(self):
        server = self.fixture(responder=lambda call: json_reply({"runs": [
            _helpers.run_record(str(i), "queued") for i in range(len(call["body"]["runs"]))]}))
        method = self.client(server).runs.create_batch
        for container in (list, tuple):
            for size in (1, 100):
                with self.subTest(container=container.__name__, size=size):
                    runs = container({"entry": "echo", "input": i} for i in range(size))
                    result = method(runs)
                    self.assertEqual([run["id"] for run in result], [str(i) for i in range(size)])
                    self.assertEqual(server.calls[-1]["body"], {"runs": list(runs)})
                    self.assertNotIn("idempotency-key", server.calls[-1]["headers"])
        self.wire(server, [("POST", PATH)] * 4)

    def test_non_list_tuple_refused_without_requests(self):
        server = self.fixture()
        method = self.client(server).runs.create_batch
        for runs in (None, {}, "runs", b"runs", 1, True, iter(RUNS)):
            with self.subTest(runs=runs):
                with self.assertRaises((ValueError, TypeError)):
                    method(runs)
                self.assertEqual(server.calls, [])

    def test_empty_and_oversized_batches_refused_without_requests(self):
        server = self.fixture()
        method = self.client(server).runs.create_batch
        for runs in ([], (), [RUNS[0]] * 101, (RUNS[0],) * 101):
            with self.subTest(size=len(runs), container=type(runs).__name__):
                with self.assertRaises((ValueError, TypeError)):
                    method(runs)
                self.assertEqual(server.calls, [])

    def test_non_dict_items_refused_even_after_valid_item_without_requests(self):
        server = self.fixture()
        method = self.client(server).runs.create_batch
        for item in (None, [], (), "run", 1, True):
            with self.subTest(item=item):
                with self.assertRaises((ValueError, TypeError)):
                    method([RUNS[0], item])
                self.assertEqual(server.calls, [])

    def test_thread_fields_refused_without_requests(self):
        server = self.fixture()
        method = self.client(server).runs.create_batch
        for field in ("threadId", "thread_id", "thread"):
            for value in ("thread-1", None, "", {}):
                with self.subTest(field=field, value=value):
                    with self.assertRaises((ValueError, TypeError)):
                        method([RUNS[0], {**RUNS[1], field: value}])
                    self.assertEqual(server.calls, [])

    def test_idempotency_key_is_keyword_only_and_thread_option_is_refused(self):
        server = self.fixture()
        method = self.client(server).runs.create_batch
        with self.assertRaises(TypeError):
            method(RUNS, "batch-key")
        with self.assertRaises(TypeError):
            method(RUNS, thread_id="thread-1")
        self.assertEqual(server.calls, [])

    def test_400_preserves_item_path_and_server_validation_without_retry(self):
        details = {"path": "$.runs[1].entry", "reason": "required"}
        server = self.fixture([json_reply({"error": {"code": "invalid_request", "message": "Missing entry",
                                                   "details": details}}, 400), json_reply(ANSWER)])
        method = self.client(server).runs.create_batch
        error = self.error(lambda: method([RUNS[0], {}]), "invalid_request", 400)
        self.assertEqual(error.details, details)
        self.assertEqual(str(error), "Missing entry")
        self.wire(server, [("POST", PATH)])
        self.assertEqual(server.calls[0]["body"], {"runs": [RUNS[0], {}]})

    def test_server_refusals_preserve_status_code_details_without_retry(self):
        # Bind before the subtests so a missing method produces one clear RED error.
        self.client(self.fixture()).runs.create_batch
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (413, "payload_too_large"),
                             (503, "service_unavailable")):
            with self.subTest(status=status):
                details = {"deployment": "fixture", "state": "draining"}
                server = self.fixture([json_reply({"error": {"code": code, "message": "Batch refused",
                                                           "details": details}}, status), json_reply(ANSWER)])
                method = self.client(server).runs.create_batch
                error = self.error(lambda: method(RUNS, idempotency_key="once"), code, status)
                self.assertEqual(error.details, details)
                self.assertEqual(str(error), _helpers.refused_token(server.calls[0]) if status == 401 else "Batch refused")
                self.wire(server, [("POST", PATH)])

    def test_async_success_keeps_body_header_and_order(self):
        server = self.fixture([json_reply(ANSWER)])
        method = self.async_client(server).runs.create_batch
        self.assertEqual(asyncio.run(method(tuple(RUNS), idempotency_key="async-batch")), ANSWER["runs"])
        self.wire(server, [("POST", PATH)])
        self.assertEqual(server.calls[0]["body"], {"runs": RUNS})
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "async-batch")

    def test_async_refusals_send_no_requests(self):
        server = self.fixture()
        method = self.async_client(server).runs.create_batch
        invalid = [None, [], [RUNS[0]] * 101, [RUNS[0], None],
                   [RUNS[0], {**RUNS[1], "threadId": "thread-1"}]]
        for runs in invalid:
            with self.subTest(runs=runs):
                with self.assertRaises((ValueError, TypeError)):
                    asyncio.run(method(runs))
                self.assertEqual(server.calls, [])

    def test_async_server_errors_keep_details_and_do_not_retry(self):
        self.async_client(self.fixture()).runs.create_batch
        for status, code in ((400, "invalid_request"), (503, "service_unavailable")):
            with self.subTest(status=status):
                details = {"path": "$.runs[1].input"} if status == 400 else {"state": "stopped"}
                server = self.fixture([json_reply({"error": {"code": code, "message": "Batch refused",
                                                           "details": details}}, status), json_reply(ANSWER)])
                method = self.async_client(server).runs.create_batch
                error = self.error(lambda: asyncio.run(method(RUNS)), code, status)
                self.assertEqual(error.details, details)
                self.wire(server, [("POST", PATH)])


def new_suite():
    return unittest.TestSuite(RunsCreateBatchContracts(name) for name in sorted(RunsCreateBatchContracts.__dict__)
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
