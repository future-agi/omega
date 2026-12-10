"""LangGraph-style client constructors over deterministic loopback HTTP.

The exported get_sync_client and get_client factories must preserve connect and
async_connect requests. This is protocol simulation, not native-agent acceptance.
No model or external API is used.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest
from unittest import mock


HERE = Path(__file__).resolve().parent
# Explicit sibling import also works under python -I, without admitting cwd.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN = _helpers.BASE_PATH, _helpers.TOKEN

RESOURCES = ("assistants", "threads", "runs", "crons", "store", "interrupts", "evaluators")
BODY = {"entryId": "echo", "name": "Hello café", "metadata": {"team": "ops", "urgent": True}}
# Exercise every resource, all ordinary HTTP verbs, query strings, escaped ids,
# request bodies and per-request headers through the existing public facade.
OPERATIONS = (
    lambda client: client.info(),
    lambda client: client.assistants.get("a/1"),
    lambda client: client.threads.create(BODY, idempotency_key="constructor-thread"),
    lambda client: client.threads.update("t/1", {"name": "Renamed"}),
    lambda client: client.threads.delete("t/1"),
    lambda client: client.runs.create({"entry": "echo", "input": "hello"}, thread_id="t/1",
                                     idempotency_key="constructor-run"),
    lambda client: client.crons.list(),
    lambda client: client.store.put_item(["people", "reader"], "k", {"value": "café"}),
    lambda client: client.interrupts.list(status="pending", thread_id="t/1"),
    lambda client: client.evaluators.list(limit=2),
    lambda client: client.request("POST", "/custom?limit=2", {"nested": [1, None, True]},
                                  {"x-constructor": "fixture"}),
)


class LangGraphConstructorContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.module = importlib.import_module("omega_client")
        self.aio = importlib.import_module("omega_client.aio")

    def constructor(self, name):
        factory = getattr(self.module, name, None)
        # Missing exports fail as reported assertions, not import-time crashes.
        self.assertTrue(callable(factory), f"omega_client.{name} must be exported and callable")
        return factory

    def invoke(self, name, operation, client):
        if name == "get_sync_client":
            return operation(client)

        async def run():
            return await operation(client)

        return asyncio.run(run())

    def equivalent(self, name, server, **options):
        factory = self.connect if name == "get_sync_client" else self.aio.async_connect
        return factory(server.url + "///", TOKEN, **options)

    def assert_signature(self, name):
        factory = self.constructor(name)
        parameters = inspect.signature(factory).parameters
        self.assertEqual(list(parameters), ["url", "api_key", "headers", "timeout", "connect_timeout"])
        self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY
                            for parameter in parameters.values()))
        self.assertIsNone(parameters["url"].default)  # every keyword is optional, as langgraph_sdk's
        self.assertIsNone(parameters["api_key"].default)
        self.assertEqual(parameters["timeout"].default, 45)
        self.assertFalse(inspect.iscoroutinefunction(factory), "The factory returns a client, not a coroutine")
        # Exercise the package-level import used by existing LangGraph callers.
        exports = {}
        exec(f"from omega_client import {name}", exports)
        self.assertIs(exports[name], factory)

    def test_get_sync_client_is_exported_with_required_keyword_only_arguments(self):
        self.assert_signature("get_sync_client")

    def test_get_client_is_exported_with_required_keyword_only_arguments(self):
        self.assert_signature("get_client")

    def assert_defaults_and_timeout(self, name):
        factory = self.constructor(name)
        server = self.fixture()
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=AssertionError("Constructor sent a request")) as opened:
            for options in ({}, {"timeout": 45}, {"timeout": 0.75}, {"timeout": 120}):
                with self.subTest(options=options):
                    client = factory(url=server.url + "///", api_key=TOKEN, **options)
                    reference = self.equivalent(name, server, **options)
                    self.assertIs(type(client), type(reference))
                    self.assertEqual(client.url, reference.url)
                    self.assertEqual(client.url, server.url)
                    self.assertEqual(client.timeout, options.get("timeout", 45))
                    self.assertEqual(client.timeout, reference.timeout)
                    for resource in RESOURCES:
                        self.assertIs(type(getattr(client, resource)), type(getattr(reference, resource)))
            opened.assert_not_called()
        self.assertEqual(server.calls, [])

    def test_get_sync_client_returns_the_existing_lazy_client_with_default_and_custom_timeout(self):
        self.assert_defaults_and_timeout("get_sync_client")

    def test_get_client_returns_the_existing_lazy_async_client_with_default_and_custom_timeout(self):
        self.assert_defaults_and_timeout("get_client")

    def assert_request_equivalence(self, name):
        factory = self.constructor(name)
        answer = {"id": "fixture", "value": ["unchanged", None, {"ok": True}]}
        server = self.fixture(responder=lambda _call: json_reply(answer))
        client = factory(url=server.url + "///", api_key=TOKEN, timeout=0.75)
        reference = self.equivalent(name, server, timeout=0.75)
        self.assertEqual(server.calls, [])
        original_body = json.loads(json.dumps(BODY))
        for index, operation in enumerate(OPERATIONS):
            with self.subTest(operation=index):
                self.assertEqual(self.invoke(name, operation, client), answer)
                self.assertEqual(self.invoke(name, operation, reference), answer)
                self.assertEqual(len(server.calls), (index + 1) * 2)
                actual, expected = server.calls[-2:]
                # Full headers include Host, so equality covers URL authority as
                # well as the exact path/query, method, body and bearer token.
                self.assertEqual(actual, expected)
                self.assertTrue(actual["path"].startswith(BASE_PATH + "/"))
                self.assertEqual(actual["headers"].get("authorization"), "Bearer " + TOKEN)
                self.assertEqual(actual["headers"].get("accept"), "application/json")
                self.assertNotIn(TOKEN, actual["path"])
                if actual["has_body"]:
                    self.assertEqual(actual["headers"].get("content-type"), "application/json")
        self.assertEqual(BODY, original_body)
        self.assertEqual(server.calls[4]["body"], BODY)
        self.assertEqual(server.calls[4]["headers"].get("idempotency-key"), "constructor-thread")
        self.assertEqual(server.calls[10]["headers"].get("prefer"), "respond-async")
        self.assertEqual(server.calls[10]["headers"].get("idempotency-key"), "constructor-run")
        self.assertEqual(server.calls[-2]["headers"].get("x-constructor"), "fixture")

    def test_get_sync_client_sends_exactly_the_same_requests_as_connect(self):
        self.assert_request_equivalence("get_sync_client")

    def test_get_client_sends_exactly_the_same_requests_as_async_connect(self):
        self.assert_request_equivalence("get_client")

    def assert_required_keywords(self, name):
        factory = self.constructor(name)
        server = self.fixture()
        cases = (
            ((server.url,), {"api_key": TOKEN}), ((server.url, TOKEN), {}),
            ((server.url, TOKEN, 1), {}),
            ((), {"url": server.url, "api_key": TOKEN, "token": TOKEN}),
        )
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=AssertionError("Invalid call sent a request")) as opened:
            for args, kwargs in cases:
                with self.subTest(args=args, kwargs=kwargs):
                    with self.assertRaises(TypeError):
                        factory(*args, **kwargs)
            opened.assert_not_called()
        self.assertEqual(server.calls, [])

    def test_get_sync_client_refuses_missing_and_positional_arguments_before_any_request(self):
        self.assert_required_keywords("get_sync_client")

    def test_get_client_refuses_missing_and_positional_arguments_before_any_request(self):
        self.assert_required_keywords("get_client")

    def assert_string_arguments(self, name):
        factory = self.constructor(name)
        server = self.fixture()
        invalid = (True, False, 0, 1, 1.5, b"value", bytearray(b"value"), [], {}, (), object())
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=AssertionError("Invalid call sent a request")) as opened:
            for field in ("url", "api_key"):
                for value in invalid:
                    with self.subTest(field=field, value=value):
                        options = {"url": server.url, "api_key": TOKEN, field: value}
                        # Even the async factory rejects immediately, without an await.
                        with self.assertRaises(ValueError):
                            factory(**options)
            opened.assert_not_called()
        self.assertEqual(server.calls, [])

    def test_get_sync_client_refuses_non_string_url_and_api_key_before_any_request(self):
        self.assert_string_arguments("get_sync_client")

    def test_get_client_refuses_non_string_url_and_api_key_before_any_request(self):
        self.assert_string_arguments("get_client")

    def assert_existing_validation(self, name):
        factory = self.constructor(name)
        server = self.fixture()
        cases = (
            ({"url": ""}, "invalid_url"),
            ({"url": "ftp://example.invalid"}, "invalid_url"),
            ({"url": server.url + "?query=1"}, "invalid_url"),
            ({"api_key": ""}, "invalid_token"),
            ({"api_key": "not a bearer token"}, "invalid_token"),
            ({"timeout": 0}, "invalid_request"),
            ({"timeout": -1}, "invalid_request"),
            ({"timeout": "45"}, "invalid_request"),
            ({"timeout": float("nan")}, "invalid_request"),
            ({"timeout": float("inf")}, "invalid_request"),
        )
        with mock.patch("urllib.request.OpenerDirector.open", side_effect=AssertionError("Invalid call sent a request")) as opened:
            for options, code in cases:
                with self.subTest(options=options):
                    self.error(lambda: factory(**{"url": server.url, "api_key": TOKEN, **options}), code)
            opened.assert_not_called()
        self.assertEqual(server.calls, [])

    def test_get_sync_client_preserves_existing_url_token_and_timeout_validation(self):
        self.assert_existing_validation("get_sync_client")

    def test_get_client_preserves_existing_url_token_and_timeout_validation(self):
        self.assert_existing_validation("get_client")

    def assert_refusals(self, name):
        factory = self.constructor(name)
        details = {"reason": "fixture refusal", "limit": 2}
        for failure in ("http", "disconnect", "truncated_body"):
            with self.subTest(failure=failure):
                reply = {"http": json_reply({"error": {"code": "fixture_busy", "message": "Try later.",
                                                      "details": details}}, 503),
                         "disconnect": Reply(disconnect=True),
                         "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                server = self.fixture([reply, reply, json_reply({"unexpected_retry": True})])
                client = factory(url=server.url, api_key=TOKEN, timeout=0.75)
                reference = self.equivalent(name, server, timeout=0.75)
                errors = []
                for current in (client, reference):
                    error = self.error(lambda: self.invoke(name, lambda c: c.info(), current),
                                       "fixture_busy" if failure == "http" else "network_error",
                                       503 if failure == "http" else None)
                    self.masked(error)
                    errors.append((type(error), error.status, error.code, str(error), error.details))
                self.assertEqual(errors[0], errors[1])
                if failure == "http":
                    self.assertEqual(errors[0][3:], ("Try later.", details))
                self.assertEqual(len(server.calls), 2, "One request per call, with no retries")
                self.assertEqual(server.calls[0], server.calls[1])

    def test_get_sync_client_preserves_server_refusals_and_transport_errors_without_retry(self):
        self.assert_refusals("get_sync_client")

    def test_get_client_preserves_server_refusals_and_transport_errors_without_retry(self):
        self.assert_refusals("get_client")


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(LangGraphConstructorContracts(name) for name in sorted(LangGraphConstructorContracts.__dict__)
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
