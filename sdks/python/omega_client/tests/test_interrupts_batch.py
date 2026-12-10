"""Batch interrupt decisions over deterministic loopback HTTP; no external API."""
import argparse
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
json_reply, JsonResult = _helpers.json_reply, _helpers.JsonResult
ITEMS = [{"interruptId": "wait /é", "decision": "answer", "answer": None},
         {"interruptId": "approval", "decision": "reject", "reason": "Not approved"}]
ANSWER = {"receipts": [{"id": "receipt-1", "interruptId": "wait /é"},
                       {"id": "receipt-2", "interruptId": "approval"}]}
PATH = "/studio/v1/interrupts/resolve"


class InterruptBatchContracts(_helpers.RemoteClientTests):
    def test_signature_and_typed_result(self):
        server = self.fixture()
        method = self.client(server).interrupts.resolve_many
        parameters = inspect.signature(method).parameters
        self.assertEqual(list(parameters), ["items", "background", "idempotency_key"])
        self.assertIs(parameters["background"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIs(parameters["idempotency_key"].kind, inspect.Parameter.KEYWORD_ONLY)
        types = importlib.import_module("omega_client.types")
        self.assertEqual(typing.get_type_hints(method)["return"], types.InterruptsResolved)
        self.assertEqual(typing.get_type_hints(method)["items"], typing.List[types.InterruptResolution])
        for name in ("InterruptResolution", "InterruptsResolveRequest", "InterruptsResolved"):
            self.assertIn(name, types.__all__)
        self.assertEqual(server.calls, [])

    def test_one_atomic_request_and_ordered_receipts_for_both_response_statuses(self):
        for status in (200, 202):
            with self.subTest(status=status):
                server = self.fixture([json_reply(ANSWER, status)])
                result = self.client(server).interrupts.resolve_many(ITEMS, background=True, idempotency_key="batch-key")
                self.assertEqual(result, ANSWER)
                self.wire(server, [("POST", PATH)])
                call = server.calls[0]
                self.assertEqual(call["body"], {"resolutions": ITEMS})
                self.assertEqual(call["headers"].get("content-type"), "application/json")
                self.assertEqual(call["headers"].get("accept"), "application/json")
                self.assertEqual(call["headers"].get("prefer"), "respond-async")
                self.assertEqual(call["headers"].get("idempotency-key"), "batch-key")

    def test_default_headers_and_decision_passthrough(self):
        server = self.fixture([json_reply(ANSWER)])
        items = [{"interruptId": "one", "decision": "approve", "edits": {"amount": 1}},
                 {"interruptId": "two", "decision": "continue"}]
        before = json.dumps(items)
        self.assertEqual(self.client(server).interrupts.resolve_many(items), ANSWER)
        self.wire(server, [("POST", PATH)])
        self.assertEqual(server.calls[0]["body"], {"resolutions": items})
        self.assertNotIn("prefer", server.calls[0]["headers"])
        self.assertNotIn("idempotency-key", server.calls[0]["headers"])
        self.assertEqual(json.dumps(items), before)

    def test_invalid_items_refused_before_any_request(self):
        class MissingId(dict):
            def __missing__(self, key):
                return "inherited"
        invalid = [None, {}, "items", 1, True, (), tuple(ITEMS), [], [None], [False], ["wait"], [[]], [{}],
                   [{"interruptId": "", "decision": "approve"}],
                   [{"interruptId": " \t", "decision": "approve"}],
                   [{"interruptId": 1, "decision": "approve"}],
                   [{"interrupt_id": "wait", "decision": "approve"}],
                   [MissingId(decision="approve")], [ITEMS[0], {"decision": "approve"}]]
        for items in invalid:
            with self.subTest(items=items):
                server = self.fixture([json_reply(ANSWER)])
                client = self.client(server)
                error = self.error(lambda: client.interrupts.resolve_many(items), "invalid_request")
                self.assertIsNone(error.details)
                self.assertEqual(server.calls, [])

    def test_server_refusals_keep_status_code_details_without_retry_or_single_fallback(self):
        # The owner code is synthetic: any server-named refusal must pass through unchanged.
        for status, code in ((409, "invalid_interrupt_batch"), (422, "invalid_interrupt_batch"),
                             (403, "owner_check_refused"), (503, "service_unavailable")):
            with self.subTest(status=status, code=code):
                details = {"interruptId": "approval", "reason": "not-current", "receipts": []}
                server = self.fixture([json_reply({"error": {"code": code, "message": "Batch refused", "details": details}}, status),
                                       json_reply(ANSWER)])
                client = self.client(server)
                error = self.error(lambda: client.interrupts.resolve_many(ITEMS, idempotency_key="batch-key"), code, status)
                self.assertEqual(error.details, details)
                self.wire(server, [("POST", PATH)])


def new_suite():
    return unittest.TestSuite(InterruptBatchContracts(name) for name in sorted(InterruptBatchContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True)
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
