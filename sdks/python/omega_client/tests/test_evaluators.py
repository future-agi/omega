"""Evaluator registry contracts over deterministic loopback HTTP, without external services."""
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
PATH = _helpers.BASE_PATH + "/studio/v1/evaluators"
BODY = {"name": "quality", "judge": {}, "description": "A saved judge"}
VERSION = {**BODY, "version": 2, "createdAt": "2026-11-16T00:00:00.000Z", "extra": "kept"}
PAGE = {"evaluators": [VERSION], "total": 3}
DELETED = {"protocol": 1, "evaluator": "quality", "versions": 2}
NAME = "quality /?#é"
ENCODED = "/quality%20%2F%3F%23%C3%A9"
OPERATIONS = (
    ("list", lambda r: r.list(limit=0, offset=4), "GET", "?limit=0&offset=4", None, PAGE),
    ("get", lambda r: r.get(NAME), "GET", ENCODED, None, VERSION),
    ("get_version", lambda r: r.get_version(NAME, 2), "GET", ENCODED + "/versions/2", None, VERSION),
    ("create", lambda r: r.create(BODY), "POST", "", BODY, VERSION),
    ("delete", lambda r: r.delete(NAME), "DELETE", ENCODED, None, DELETED),
)


class EvaluatorContracts(_helpers.RemoteClientTests):
    def test_exact_requests_and_complete_responses(self):
        for name, operation, method, suffix, body, answer in OPERATIONS:
            with self.subTest(method=name):
                server = self.fixture([json_reply(answer, 201 if name == "create" else 200)])
                client = self.client(server)
                self.assertEqual(operation(client.evaluators), answer)
                self.assertEqual(len(server.calls), 1)
                call = server.calls[0]
                self.assertEqual((call["method"], call["path"], call["has_body"]),
                                 (method, PATH + suffix, body is not None))
                if body is not None:
                    self.assertEqual(call["body"], body)
                self.assertEqual(call["headers"].get("accept"), "application/json")
                self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
                self.assertEqual(call["headers"].get("content-type"), "application/json" if body is not None else None)
                self.assertNotIn("idempotency-key", call["headers"])
                self.assertNotIn("prefer", call["headers"])

    def test_list_forwards_only_route_query_names_and_omits_defaults(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        evaluators = self.client(server).evaluators
        evaluators.list()
        evaluators.list(limit=2, offset=0, name="ignored", sort="ignored")
        evaluators.list(limit=None, offset=None)
        self.assertEqual([call["path"] for call in server.calls], [PATH, PATH + "?limit=2&offset=0", PATH])

    def test_create_accepts_an_unchanged_version_and_preserves_the_body(self):
        server = self.fixture([json_reply(VERSION)])
        body = json.loads(json.dumps(BODY))
        self.assertEqual(self.client(server).evaluators.create(body), VERSION)
        self.assertEqual(body, BODY)
        self.assertEqual(server.calls[0]["body"], BODY)

    def test_invalid_names_are_refused_before_dispatch(self):
        server = self.fixture()
        evaluators = self.client(server).evaluators
        for name in (None, "", 1, True, [], {}, b"quality"):
            for operation in (lambda: evaluators.get(name), lambda: evaluators.get_version(name, 1),
                              lambda: evaluators.delete(name), lambda: evaluators.create({**BODY, "name": name})):
                self.error(operation, "invalid_request")
        self.error(lambda: evaluators.create({"judge": {}}), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_invalid_versions_are_refused_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(VERSION))
        evaluators = self.client(server).evaluators
        for version in (None, 0, -1, 1.5, 1.0, "1", True, False, [], float("nan"), float("inf"), 9007199254740992):
            self.error(lambda: evaluators.get_version("quality", version), "invalid_request")
        self.assertEqual(server.calls, [])
        evaluators.get_version("quality", 9007199254740991)
        self.assertEqual(server.calls[0]["path"], PATH + "/quality/versions/9007199254740991")

    def test_non_object_bodies_are_refused_before_dispatch(self):
        server = self.fixture()
        evaluators = self.client(server).evaluators
        for body in (None, "quality", 1, True, [], (), b"quality"):
            self.error(lambda: evaluators.create(body), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_server_refusals_keep_status_and_code_and_are_never_retried(self):
        for name, operation, *_ in OPERATIONS:
            for status, code in ((400, "invalid_evaluator"), (404, "evaluator_not_found"),
                                 (404, "version_not_found"), (413, "payload_too_large"), (503, "unavailable")):
                with self.subTest(method=name, status=status, code=code):
                    server = self.fixture([json_reply({"error": {"code": code, "message": "Server refusal"}}, status),
                                           json_reply(VERSION)])
                    self.error(lambda: operation(self.client(server).evaluators), code, status)
                    self.assertEqual(len(server.calls), 1)

    def test_public_types_and_async_facade(self):
        types = importlib.import_module("omega_client.types")
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=lambda call: json_reply(VERSION))
        client = self.client(server)
        for method, result in (("list", "EvaluatorList"), ("get", "EvaluatorVersion"),
                               ("get_version", "EvaluatorVersion"), ("create", "EvaluatorVersion"),
                               ("delete", "EvaluatorDeleted")):
            self.assertEqual(typing.get_type_hints(getattr(type(client.evaluators), method))["return"], getattr(types, result))
        for name in ("EvaluatorCreate", "EvaluatorVersion", "EvaluatorList", "EvaluatorDeleted", "EvaluatorQuery"):
            self.assertIn(name, types.__all__)
        async def read():
            return await aio.AsyncClient(client).evaluators.get_version("quality", 2)
        self.assertEqual(asyncio.run(read()), VERSION)
        self.assertEqual(len(server.calls), 1)


def new_suite():
    return unittest.TestSuite(EvaluatorContracts(name) for name in sorted(EvaluatorContracts.__dict__) if name.startswith("test_"))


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
