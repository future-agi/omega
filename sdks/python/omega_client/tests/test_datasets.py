"""Dataset contracts over deterministic loopback HTTP, without external services."""
import argparse
import asyncio
import importlib
import importlib.util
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
ROOT = _helpers.BASE_PATH + "/studio/v1"
NAME = "support-set"
ROW = {"id": "r1", "input": {"q": "hi"}, "output": "hello", "source": None, "createdAt": "2026-11-19T00:00:00.000Z"}
LIST = {"protocol": "studio-datasets/1", "location": "/tmp/datasets", "datasets": [{"name": NAME, "rows": 1, "updatedAt": None, "entries": ["main"]}]}
DATASET = {"protocol": "studio-datasets/1", "name": NAME, "location": None, "rows": [ROW]}
ADDED = {"protocol": "studio-datasets/1", "dataset": NAME, "row": ROW, "rows": 1}
DELETED = {"protocol": "studio-datasets/1", "dataset": NAME, "rows": 1}
ROW_DELETED = {"protocol": "studio-datasets/1", "dataset": NAME, "rowId": "r1", "rows": 0}
PREVIEW = {"protocol": "studio-datasets/1", "input": "hi", "output": "hello", "source": {"runId": "run 1", "nodeId": "agent", "superstep": 2, "entryId": None}}
STEP_BODY = {"step": {"runId": "run-1", "nodeId": "agent", "superstep": 2}, "edited": {"input": "hi", "output": None}}
HAND_BODY = {"input": {"q": "hi"}, "output": "hello"}
SPECIAL, SPECIAL_ENCODED = "a b/?#é", "a%20b%2F%3F%23%C3%A9"
OPERATIONS = (
    ("list", lambda c: c.datasets.list(), "GET", "/datasets", None, LIST, 200),
    ("get", lambda c: c.datasets.get(NAME), "GET", "/datasets/" + NAME, None, DATASET, 200),
    ("delete", lambda c: c.datasets.delete(NAME), "DELETE", "/datasets/" + NAME, None, DELETED, 200),
    ("add_row step", lambda c: c.datasets.add_row(NAME, STEP_BODY), "POST", f"/datasets/{NAME}/rows", STEP_BODY, ADDED, 201),
    ("add_row hand", lambda c: c.datasets.add_row(NAME, HAND_BODY), "POST", f"/datasets/{NAME}/rows", HAND_BODY, ADDED, 201),
    ("update_row", lambda c: c.datasets.update_row(NAME, SPECIAL, {"output": None}), "PATCH",
     f"/datasets/{NAME}/rows/{SPECIAL_ENCODED}", {"output": None}, ADDED, 200),
    ("delete_row", lambda c: c.datasets.delete_row(NAME, SPECIAL), "DELETE", f"/datasets/{NAME}/rows/{SPECIAL_ENCODED}", None, ROW_DELETED, 200),
    ("test_row", lambda c: c.runs.test_row("run 1", node_id="agent x", superstep=0), "GET",
     "/runs/run%201/test-row?nodeId=agent+x&superstep=0", None, PREVIEW, 200),
)
STEP = {"runId": "r", "nodeId": "n"}
BAD_ADDS = (None, "x", 1, [], {}, {"output": 1}, {"input": 1, "extra": 1}, {"step": STEP, "input": 1}, {"step": None}, {"step": {}},
            {"step": {"runId": "r"}}, {"step": {"runId": "", "nodeId": "n"}}, {"step": {**STEP, "superstep": -1}},
            {"step": {**STEP, "superstep": 1.5}}, {"step": {**STEP, "superstep": True}}, {"step": {**STEP, "extra": 1}},
            {"step": STEP, "edited": {}}, {"step": STEP, "edited": {"input": 1, "extra": 1}}, {"step": STEP, "edited": None},
            {"step": STEP, "other": 1})
BAD_UPDATES = (None, "x", [], {}, {"extra": 1}, {"input": 1, "extra": 1})


class DatasetContracts(_helpers.RemoteClientTests):
    def test_exact_requests_and_complete_responses(self):
        for name, operation, method, suffix, body, answer, status in OPERATIONS:
            with self.subTest(method=name):
                server = self.fixture([json_reply(answer, status)])
                client = self.client(server)
                self.assertEqual(operation(client), answer)
                self.assertEqual(len(server.calls), 1)
                call = server.calls[0]
                self.assertEqual((call["method"], call["path"], call["has_body"]), (method, ROOT + suffix, body is not None))
                if body is not None:
                    self.assertEqual(call["body"], body)
                self.assertEqual(call["headers"].get("accept"), "application/json")
                self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
                self.assertEqual(call["headers"].get("content-type"), "application/json" if body is not None else None)
                self.assertNotIn("idempotency-key", call["headers"])

    def test_test_row_leaves_superstep_off_when_not_given(self):
        server = self.fixture([json_reply(PREVIEW)])
        self.client(server).runs.test_row("run-1", node_id="agent")
        self.assertEqual(server.calls[0]["path"], ROOT + "/runs/run-1/test-row?nodeId=agent")

    def test_bodies_are_sent_as_given_and_not_changed(self):
        server = self.fixture(responder=lambda call: json_reply(ADDED))
        client = self.client(server)
        body = {"step": {"runId": "run-1", "nodeId": "agent"}, "edited": {"input": [1, 2]}}
        copy = json.loads(json.dumps(body))
        client.datasets.add_row(NAME, body)
        client.datasets.update_row(NAME, "r1", {"input": {"a": 1}})
        client.datasets.update_row(NAME, "r1", {"input": 1, "output": "x"})
        self.assertEqual(body, copy)
        self.assertEqual([call["body"] for call in server.calls], [copy, {"input": {"a": 1}}, {"input": 1, "output": "x"}])

    def test_bad_names_row_ids_and_run_ids_are_refused_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        for bad in (None, "", 1, True, [], {}, ".", "..", "a\ud800", b"x"):
            for operation in (lambda: client.datasets.get(bad), lambda: client.datasets.delete(bad),
                              lambda: client.datasets.add_row(bad, HAND_BODY), lambda: client.datasets.update_row(bad, "r1", {"input": 1}),
                              lambda: client.datasets.delete_row(bad, "r1"), lambda: client.datasets.update_row(NAME, bad, {"input": 1}),
                              lambda: client.datasets.delete_row(NAME, bad), lambda: client.runs.test_row(bad, node_id="agent")):
                self.error(operation, "invalid_request")
        self.assertEqual(server.calls, [])

    def test_malformed_bodies_are_refused_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        for body in BAD_ADDS:
            self.error(lambda: client.datasets.add_row(NAME, body), "invalid_request")
        for body in BAD_UPDATES:
            self.error(lambda: client.datasets.update_row(NAME, "r1", body), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_bad_test_row_arguments_are_refused_before_dispatch(self):
        server = self.fixture()
        client = self.client(server)
        for node_id in (None, "", 1, [], b"n"):
            self.error(lambda: client.runs.test_row("run-1", node_id=node_id), "invalid_request")
        for superstep in (-1, 1.5, "1", True, [], 9007199254740992):
            self.error(lambda: client.runs.test_row("run-1", node_id="n", superstep=superstep), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_server_refusals_keep_status_and_code_and_are_never_retried(self):
        for name, operation, *_ in OPERATIONS:
            for status, code in ((400, "invalid_request"), (404, "dataset_not_found"), (409, "invalid_dataset"), (422, "invalid_dataset"), (401, "unauthorized")):
                with self.subTest(method=name, status=status, code=code):
                    server = self.fixture([json_reply({"error": {"code": code, "message": "Server refusal", "details": {"path": "$.step"}}}, status),
                                           json_reply(ADDED)])
                    self.error(lambda: operation(self.client(server)), code, status)
                    self.assertEqual(len(server.calls), 1)

    def test_public_types_and_async_facade(self):
        types = importlib.import_module("omega_client.types")
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=lambda call: json_reply(DATASET))
        client = self.client(server)
        for method, result in (("list", "DatasetList"), ("get", "Dataset"), ("delete", "DatasetDeleted"), ("add_row", "DatasetRowAdded"),
                               ("update_row", "DatasetRowUpdated"), ("delete_row", "DatasetRowDeleted")):
            self.assertEqual(typing.get_type_hints(getattr(type(client.datasets), method))["return"], getattr(types, result))
        self.assertEqual(typing.get_type_hints(type(client.runs).test_row)["return"], types.DatasetRowPreview)
        for name in ("DatasetRow", "DatasetRowSource", "DatasetSummary", "DatasetList", "Dataset", "DatasetDeleted", "DatasetRowAdded",
                     "DatasetRowUpdated", "DatasetRowDeleted", "DatasetRowPreview"):
            self.assertIn(name, types.__all__)
        async def read():
            return await aio.AsyncClient(client).datasets.get(NAME)
        self.assertEqual(asyncio.run(read()), DATASET)
        self.assertEqual(len(server.calls), 1)


def new_suite():
    return unittest.TestSuite(DatasetContracts(name) for name in sorted(DatasetContracts.__dict__) if name.startswith("test_"))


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
