"""Run memory (get, create, delete) and run drift over deterministic loopback HTTP; no live deployment.

Both the synchronous client and its asyncio facade must send the same requests and keep the same refusals.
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

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("runs_memory_drift_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, JsonResult, BASE_PATH = _helpers.json_reply, _helpers.JsonResult, _helpers.BASE_PATH

RUN_ID = "r 1/a?#%"
RUN_PATH = BASE_PATH + "/studio/v1/runs/r%201%2Fa%3F%23%25"
RECORD = {"id": "mem_1", "scope": "session", "content": "likes tea", "tags": ["pref"], "createdAt": "2026-11-19T00:00:00.000Z"}
MEMORY = {"available": True, "records": [RECORD], "writableScopes": ["session", "user"]}
DRIFT = {"runId": RUN_ID, "entryId": "support", "graph": "older", "basis": "recorded", "ranOn": "sha256:" + "a" * 64,
         "current": "sha256:" + "b" * 64, "changedNodes": ["draft"], "removedNodes": [], "addedNodes": ["review"], "label": None,
         "checkpoints": [{"checkpointId": "c1", "forkable": "warn", "reason": "draft changed", "nodes": ["draft"]}]}


class RunMemoryDriftContracts(_helpers.RemoteClientTests):
    def runs(self, client, asynchronous):
        return importlib.import_module("omega_client.aio").AsyncClient(client).runs if asynchronous else client.runs

    def call(self, runs, name, *args, **kwargs):
        result = getattr(runs, name)(*args, **kwargs)
        return asyncio.run(result) if inspect.isawaitable(result) else result

    def assert_headers(self, call, client, *, body=False, key=None):
        headers = call["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + client._token)
        self.assertEqual(headers.get("accept"), "application/json")
        self.assertEqual(headers.get("content-type"), "application/json" if body else None)
        self.assertEqual(headers.get("idempotency-key"), key)
        self.assertIsNone(headers.get("prefer"))

    def test_signatures_and_types_match_in_both_facades(self):
        client = self.client(self.fixture())
        types = importlib.import_module("omega_client.types")
        for name in ("RunMemoryRecord", "RunMemory", "RunMemoryCreated", "RunMemoryDeleted", "RunDrift", "CheckpointDrift"):
            self.assertIn(name, types.__all__)
            self.assertIs(getattr(importlib.import_module("omega_client"), name), getattr(types, name))
        expected = {"get_memory": ["run_id"], "create_memory": ["run_id", "body", "idempotency_key"],
                    "delete_memory": ["run_id", "record_id", "idempotency_key"], "drift": ["run_id"]}
        results = {"get_memory": types.RunMemory, "create_memory": types.RunMemoryCreated,
                   "delete_memory": types.RunMemoryDeleted, "drift": types.RunDrift}
        for asynchronous in (False, True):
            runs = self.runs(client, asynchronous)
            for name, parameters in expected.items():
                method = getattr(runs, name)
                self.assertEqual(inspect.iscoroutinefunction(method), asynchronous)
                self.assertEqual(list(inspect.signature(method).parameters), parameters)
                self.assertEqual(inspect.signature(method), inspect.signature(getattr(client.runs, name)))
                if "idempotency_key" in parameters:
                    key = inspect.signature(method).parameters["idempotency_key"]
                    self.assertIs(key.kind, inspect.Parameter.KEYWORD_ONLY)
                    self.assertIsNone(key.default)
        for name, result in results.items():
            self.assertEqual(typing.get_type_hints(getattr(client.runs, name))["return"], result)
        self.assertEqual(types.RunDrift.__required_keys__, {"runId", "entryId", "graph", "basis", "ranOn", "current",
                         "changedNodes", "removedNodes", "addedNodes", "label", "checkpoints"})

    def test_get_memory_and_drift_read_the_encoded_routes(self):
        for asynchronous in (False, True):
            for name, path, answer in (("get_memory", "/memory", MEMORY), ("drift", "/drift", DRIFT),
                                       ("get_memory", "/memory", {"available": False, "reason": "none", "entryStore": True})):
                with self.subTest(asynchronous=asynchronous, name=name):
                    server = self.fixture([json_reply(answer)])
                    client = self.client(server)
                    self.assertEqual(self.call(self.runs(client, asynchronous), name, RUN_ID), answer)
                    self.assertEqual([(c["method"], c["path"], c["has_body"]) for c in server.calls], [("GET", RUN_PATH + path, False)])
                    self.assert_headers(server.calls[0], client)

    def test_create_memory_posts_the_body_with_an_optional_key(self):
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply({"record": RECORD}, 201))
            client = self.client(server)
            runs = self.runs(client, asynchronous)
            body = {"content": "likes tea", "tags": ["pref"], "scope": "user"}
            self.assertEqual(self.call(runs, "create_memory", RUN_ID, body, idempotency_key="key-1"), {"record": RECORD})
            self.assertEqual(self.call(runs, "create_memory", "r_1", {"content": "plain"}), {"record": RECORD})
            first, second = server.calls
            self.assertEqual((first["method"], first["path"], first["body"]), ("POST", RUN_PATH + "/memory", body))
            self.assert_headers(first, client, body=True, key="key-1")
            self.assertEqual((second["method"], second["path"], second["body"]),
                             ("POST", BASE_PATH + "/studio/v1/runs/r_1/memory", {"content": "plain"}))
            self.assert_headers(second, client, body=True)
            self.assertEqual(body, {"content": "likes tea", "tags": ["pref"], "scope": "user"})

    def test_delete_memory_sends_delete_without_a_body(self):
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply({"deleted": True}))
            client = self.client(server)
            self.assertEqual(self.call(self.runs(client, asynchronous), "delete_memory", RUN_ID, "mem/1 ?", idempotency_key="k"),
                             {"deleted": True})
            call = server.calls[0]
            self.assertEqual((call["method"], call["path"], call["has_body"]), ("DELETE", RUN_PATH + "/memory/mem%2F1%20%3F", False))
            self.assert_headers(call, client, key="k")

    def test_bad_arguments_are_refused_before_any_request(self):
        long_tags = ["t"] * 21
        cases = [("get_memory", ("",), {}), ("get_memory", (1,), {}), ("get_memory", (".",), {}), ("get_memory", ("..",), {}),
                 ("get_memory", ("\ud800",), {}), ("drift", ("",), {}), ("drift", ("..",), {}),
                 ("create_memory", ("", {"content": "x"}), {}), ("create_memory", ("r",), {"body": None}),
                 ("create_memory", ("r", []), {}), ("create_memory", ("r", {"tags": []}), {}),
                 ("create_memory", ("r", {"content": 1}), {}), ("create_memory", ("r", {"content": " \n"}), {}),
                 ("create_memory", ("r", {"content": "x" * 10001}), {}), ("create_memory", ("r", {"content": "x", "extra": 1}), {}),
                 ("create_memory", ("r", {"content": "x", "tags": "a"}), {}), ("create_memory", ("r", {"content": "x", "tags": long_tags}), {}),
                 ("create_memory", ("r", {"content": "x", "tags": ["t" * 65]}), {}), ("create_memory", ("r", {"content": "x", "tags": [1]}), {}),
                 ("create_memory", ("r", {"content": "x", "scope": "global"}), {}),
                 ("create_memory", ("r", {"content": "x"}), {"idempotency_key": 1}),
                 ("delete_memory", ("r", ""), {}), ("delete_memory", ("r", ".."), {}), ("delete_memory", ("", "m"), {}),
                 ("delete_memory", ("r", "m"), {"idempotency_key": 1})]
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply({}))
            runs = self.runs(self.client(server), asynchronous)
            for name, args, kwargs in cases:
                with self.subTest(asynchronous=asynchronous, name=name, args=args, kwargs=kwargs):
                    if name == "create_memory" and kwargs.get("body", 0) is None:
                        args, kwargs = ("r", None), {}
                    self.error(lambda: self.call(runs, name, *args, **kwargs), "invalid_request")
            self.assertEqual(server.calls, [])

    def test_lengths_count_utf16_units_like_the_server(self):
        emoji = "\U0001F600"
        refused = [("r", {"content": emoji * 5001}), ("r", {"content": "x", "tags": [emoji * 33]})]
        accepted = [("r", {"content": emoji * 5000}), ("r", {"content": "x", "tags": [emoji * 32]})]
        server = self.fixture(responder=lambda call: json_reply({"record": {"id": "m", "scope": "session", "content": "x", "tags": [], "createdAt": "t"}}, 201))
        runs = self.runs(self.client(server), False)
        for args in refused:
            self.error(lambda: self.call(runs, "create_memory", *args), "invalid_request")
        self.assertEqual(server.calls, [])
        for args in accepted:
            self.call(runs, "create_memory", *args)
        self.assertEqual(len(server.calls), 2)

    def test_server_refusals_are_raised_once_without_retry(self):
        for asynchronous in (False, True):
            server = self.fixture([json_reply({"error": {"code": "memory_unavailable", "message": "No store."}}, 409)])
            runs = self.runs(self.client(server), asynchronous)
            self.error(lambda: self.call(runs, "create_memory", "r_1", {"content": "x"}), "memory_unavailable", 409)
            self.assertEqual(len(server.calls), 1)
            server = self.fixture([json_reply({"error": {"code": "not_found", "message": "No run."}}, 404)])
            runs = self.runs(self.client(server), asynchronous)
            self.error(lambda: self.call(runs, "delete_memory", "r_1", "m"), "not_found", 404)
            self.assertEqual(len(server.calls), 1)


def new_suite():
    return unittest.TestSuite(RunMemoryDriftContracts(name) for name in sorted(RunMemoryDriftContracts.__dict__)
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
              "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
              "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
