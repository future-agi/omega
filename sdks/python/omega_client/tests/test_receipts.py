"""Receipts namespace and the run deletion receipt, over deterministic loopback HTTP; no live deployment."""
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

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("receipts_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
BASE = _helpers.BASE_PATH + "/studio/v1"
LISTED = {"receipts": [{"id": "rcpt_2", "rowId": "row_2", "seq": 2, "action": "run.cancel"}], "total": 2}
VERIFIED = {"ok": True, "length": 2, "checkedAt": "2026-11-19T00:00:00.000Z", "break": None, "breaks": [], "segments": 1}


class ReceiptsContracts(_helpers.RemoteClientTests):
    def async_client(self, client):
        return importlib.import_module("omega_client.aio").AsyncClient(client)

    def assert_request(self, call, client, method, path, key=None):
        self.assertEqual((call["method"], call["path"], call["has_body"]), (method, path, False))
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for name in ("content-type", "prefer", "cookie"):
            self.assertNotIn(name, call["headers"])
        if key is None:
            self.assertNotIn("idempotency-key", call["headers"])
        else:
            self.assertEqual(call["headers"].get("idempotency-key"), key)

    def test_list_is_a_bodyless_get_returning_the_answer_unchanged(self):
        server = self.fixture([_helpers.json_reply(LISTED)])
        client = self.client(server)
        self.assertEqual(client.receipts.list(), LISTED)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client, "GET", BASE + "/receipts")

    def test_list_sends_each_filter_and_the_limit_encoded(self):
        server = self.fixture(responder=lambda call: _helpers.json_reply(LISTED))
        client = self.client(server)
        client.receipts.list(run_id="run /1", thread_id="t&1", interrupt_id="i?1", limit=25)
        client.receipts.list(limit=1000)
        client.receipts.list(run_id="r")
        self.assertEqual([call["path"] for call in server.calls], [
            BASE + "/receipts?runId=run+%2F1&threadId=t%261&interruptId=i%3F1&limit=25",
            BASE + "/receipts?limit=1000", BASE + "/receipts?runId=r"])

    def test_list_and_verify_signatures_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        types = importlib.import_module("omega_client.types")
        for facade in (client, self.async_client(client)):
            parameters = inspect.signature(facade.receipts.list).parameters
            self.assertEqual(list(parameters), ["run_id", "thread_id", "interrupt_id", "limit"])
            for parameter in parameters.values():
                self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
                self.assertIsNone(parameter.default)
            self.assertEqual(list(inspect.signature(facade.receipts.verify).parameters), [])
            self.assertIs(typing.get_type_hints(facade.receipts.list)["return"], types.ReceiptList)
            self.assertIs(typing.get_type_hints(facade.receipts.verify)["return"], types.ReceiptVerification)
        for name in ("Receipt", "ReceiptList", "ReceiptBreak", "ReceiptVerification"):
            self.assertIn(name, types.__all__)
            self.assertIs(getattr(importlib.import_module("omega_client"), name), getattr(types, name))
        self.assertTrue(inspect.iscoroutinefunction(self.async_client(client).receipts.list))
        self.assertTrue(inspect.iscoroutinefunction(self.async_client(client).receipts.verify))
        self.assertEqual(server.calls, [])

    def test_list_refuses_bad_filters_and_limits_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        for kwargs in ({"run_id": ""}, {"run_id": 7}, {"thread_id": ""}, {"interrupt_id": b"i"},
                       {"limit": 0}, {"limit": 1001}, {"limit": 1.5}, {"limit": "5"}, {"limit": True}, {"limit": float("nan")}):
            with self.subTest(kwargs=kwargs):
                self.error(lambda: client.receipts.list(**kwargs), "invalid_request")
        with self.assertRaises(TypeError):
            client.receipts.list("run_1")
        with self.assertRaises(TypeError):
            client.receipts.list(unknown="x")
        self.assertEqual(server.calls, [])

    def test_verify_is_a_bodyless_post_returning_the_answer_unchanged(self):
        broken = {**VERIFIED, "ok": False, "break": {"scope": "chain", "reason": "previous_hash_mismatch"}}
        server = self.fixture([_helpers.json_reply(VERIFIED), _helpers.json_reply(broken)])
        client = self.client(server)
        self.assertEqual(client.receipts.verify(), VERIFIED)
        self.assertEqual(client.receipts.verify(), broken)
        for call in server.calls:
            self.assert_request(call, client, "POST", BASE + "/receipts/verify")
        self.assertEqual(len(server.calls), 2)
        with self.assertRaises(TypeError):
            client.receipts.verify("x")

    def test_server_refusals_keep_code_and_are_not_retried(self):
        for status, code in ((400, "invalid_request"), (401, "unauthorized"), (503, "temporarily_unavailable")):
            with self.subTest(status=status):
                server = self.fixture([_helpers.json_reply({"error": {"code": code, "message": "Refused"}}, status), _helpers.json_reply(LISTED)])
                client = self.client(server)
                self.error(lambda: client.receipts.list(limit=5), code, status)
                self.assertEqual(len(server.calls), 1)

    def test_async_list_and_verify_use_the_same_requests(self):
        server = self.fixture(responder=lambda call: _helpers.json_reply(VERIFIED if call["method"] == "POST" else LISTED))
        client = self.client(server)
        remote = self.async_client(client)
        self.assertEqual(asyncio.run(remote.receipts.list(run_id="r", limit=3)), LISTED)
        self.assertEqual(asyncio.run(remote.receipts.verify()), VERIFIED)
        self.assertEqual([call["path"] for call in server.calls], [BASE + "/receipts?runId=r&limit=3", BASE + "/receipts/verify"])

    def test_run_delete_returns_the_receipt_id_from_the_header(self):
        server = self.fixture([_helpers.json_reply({"deleted": "run_1"}, **{"studio-receipt-id": "rcpt_9"})])
        client = self.client(server)
        self.assertEqual(client.runs.delete("run_1", idempotency_key="k-1"), {"deleted": "run_1", "receiptId": "rcpt_9"})
        self.assert_request(server.calls[0], client, "DELETE", BASE + "/runs/run_1", "k-1")

    def test_run_delete_without_a_receipt_header_is_unchanged(self):
        for header in ({}, {"studio-receipt-id": ""}):
            server = self.fixture([_helpers.json_reply({"deleted": "run_1", "extra": [1]}, **header)])
            result = self.client(server).runs.delete("run_1")
            self.assertEqual(result, {"deleted": "run_1", "extra": [1]})
            self.assertNotIn("receiptId", result)

    def test_run_delete_header_receipt_id_wins_over_a_body_field(self):
        server = self.fixture([_helpers.json_reply({"deleted": "run_1", "receiptId": "from-body"}, **{"studio-receipt-id": "rcpt_9"})])
        self.assertEqual(self.client(server).runs.delete("run_1")["receiptId"], "rcpt_9")

    def test_run_deleted_type_carries_an_optional_receipt_id(self):
        types = importlib.import_module("omega_client.types")
        self.assertEqual(typing.get_type_hints(types.RunDeleted), {"deleted": str, "receiptId": str})
        self.assertEqual(types.RunDeleted.__required_keys__, {"deleted"})

    def test_async_run_delete_returns_the_receipt_id(self):
        server = self.fixture([_helpers.json_reply({"deleted": "run_1"}, **{"studio-receipt-id": "rcpt_9"})])
        remote = self.async_client(self.client(server))
        self.assertEqual(asyncio.run(remote.runs.delete("run_1")), {"deleted": "run_1", "receiptId": "rcpt_9"})


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ReceiptsContracts(name) for name in sorted(ReceiptsContracts.__dict__)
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
