"""LangGraph's assistants.update over deterministic loopback HTTP.

The update name creates and activates a version through the same request as
create_version. This is protocol simulation, not hosted acceptance evidence.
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
JsonResult = _helpers.JsonResult
BASE_PATH = _helpers.BASE_PATH

ASSISTANT_ID = "as 1/a?#"
VERSIONS = BASE_PATH + "/studio/v1/presets/as%201%2Fa%3F%23/versions"
BODY = {
    "config": {
        "model": "model-2", "instructions": "Answer briefly, café included.", "tools": [],
        "metadata": {"team": "support", "flags": [True, False], "previous": None},
        "context": {"locale": "fr"}, "nodes": {"reply": {"temperature": 0}},
    },
    "note": "Replace the configuration",
}
ASSISTANT = {
    "id": ASSISTANT_ID, "entryId": "support", "name": "Support", "description": None,
    "activeVersion": 2, "latestVersion": 2, "default": False,
    "createdAt": "2026-11-01T00:00:00.000Z", "updatedAt": "2026-11-02T00:00:00.000Z",
    "versions": [
        {"version": 1, "config": {"instructions": "Previous instructions", "metadata": {"old": True}},
         "note": None, "createdAt": "2026-11-01T00:00:00.000Z"},
        {"version": 2, "config": BODY["config"], "note": BODY["note"], "createdAt": "2026-11-02T00:00:00.000Z"},
    ],
}
METHODS = ("update", "create_version")


class AssistantUpdateContracts(_helpers.RemoteClientTests):
    def assert_request(self, call, client, body):
        self.assertEqual((call["method"], call["path"], call["body"], call["has_body"]),
                         ("POST", VERSIONS, body, True))
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("content-type"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("idempotency-key", "prefer", "cookie"):
            self.assertNotIn(header, call["headers"])
        self.assertNotIn(client._token, call["path"])

    def test_update_has_the_langgraph_signature_and_typed_result_without_a_request(self):
        server = self.fixture()
        client = self.client(server)
        parameters = inspect.signature(client.assistants.update).parameters
        names = list(parameters)
        self.assertEqual(names[:2], ["assistant_id", "body"])
        self.assertEqual(parameters["assistant_id"].default, inspect.Parameter.empty)
        self.assertTrue(all(parameters[name].kind is inspect.Parameter.POSITIONAL_OR_KEYWORD for name in names[:2]))
        # LangGraph's keywords follow, keyword-only; the body form above them is unchanged.
        self.assertTrue(all(parameters[name].kind is inspect.Parameter.KEYWORD_ONLY for name in names[2:]))
        types = importlib.import_module("omega_client.types")
        self.assertEqual(typing.get_type_hints(type(client.assistants).update)["return"], types.Assistant)
        self.assertEqual(server.calls, [])

    def test_update_sends_the_exact_create_version_request_and_returns_the_entire_answer(self):
        answer = {**ASSISTANT, "serverNote": "retained"}
        server = self.fixture(responder=lambda call: json_reply(answer, 201))
        client = self.client(server)
        before = json.dumps(BODY)
        self.assertEqual(client.assistants.update(ASSISTANT_ID, BODY), answer)
        self.assertEqual(client.assistants.create_version(ASSISTANT_ID, BODY), answer)
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_request(call, client, BODY)
        self.assertEqual(server.calls[0]["headers"], server.calls[1]["headers"])
        self.assertEqual(json.dumps(BODY), before)

    def test_update_sends_only_the_given_configuration_without_read_merge_or_separate_activation(self):
        server = self.fixture([json_reply(ASSISTANT, 201)])
        client = self.client(server)
        body = {"config": {"instructions": "Replacement only"}}
        before = json.dumps(body)
        client.assistants.update(assistant_id=ASSISTANT_ID, body=body)
        self.assertEqual(len(server.calls), 1)
        self.assert_request(server.calls[0], client, {"config": {"instructions": "Replacement only"}})
        self.assertEqual(json.dumps(body), before)

    def test_both_names_accept_empty_objects_and_leave_configuration_validation_to_the_server(self):
        server = self.fixture(responder=lambda call: json_reply(ASSISTANT, 201))
        client = self.client(server)
        bodies = ({"config": {}}, {})
        for method in METHODS:
            for body in bodies:
                self.assertEqual(getattr(client.assistants, method)(ASSISTANT_ID, body), ASSISTANT)
        self.assertEqual(len(server.calls), 4)
        for call, body in zip(server.calls, bodies * 2):
            self.assert_request(call, client, body)

    def test_both_names_refuse_non_object_bodies_before_any_request(self):
        bodies = (None, True, False, 0, 3, 1.5, float("nan"), "", "marker-body", [], [{"config": {}}],
                  (), ("config",), b"body", {"config"}, object())
        server = self.fixture(responder=lambda call: json_reply(ASSISTANT, 201))
        client = self.client(server)
        for method in METHODS:
            for body in bodies:
                with self.subTest(method=method, body=repr(body)):
                    error = self.error(lambda: getattr(client.assistants, method)(ASSISTANT_ID, body),
                                       "invalid_request")
                    self.assertIsNone(error.status)
                    self.assertIsNone(error.details)
                    self.assertRegex(str(error), r"body.*object")
                    self.assertNotIn("marker-body", str(error))
                    self.masked(error)
                    self.assertEqual(server.calls, [])

    def test_both_names_preserve_server_refusal_status_code_and_details(self):
        for method in METHODS:
            for status, code in ((404, "preset_not_found"), (422, "invalid_config")):
                with self.subTest(method=method, status=status):
                    failure = {"code": code, "message": "The assistant configuration was refused.",
                               "details": {"field": "config"}}
                    server = self.fixture([json_reply({"error": failure}, status)])
                    client = self.client(server)
                    error = self.error(lambda: getattr(client.assistants, method)(ASSISTANT_ID, BODY), code, status)
                    self.assertEqual(error.details, failure["details"])
                    self.assertEqual(str(error), failure["message"])
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)
                    self.assert_request(server.calls[0], client, BODY)

    def test_both_names_never_retry_503_or_an_uncertain_dispatch_or_response(self):
        for method in METHODS:
            for failure in ("html", "json", "disconnect", "truncated_body"):
                with self.subTest(method=method, failure=failure):
                    reply = {
                        "html": Reply(503, b"<html>Service unavailable</html>"),
                        "json": json_reply({"error": {"code": "service_unavailable", "message": "Try later."}}, 503),
                        "disconnect": Reply(disconnect=True),
                        "truncated_body": Reply(201, b'{"id":', declared_length=100),
                    }[failure]
                    server = self.fixture([reply, json_reply(ASSISTANT, 201)])
                    client = self.client(server)
                    code = {"html": "http_503", "json": "service_unavailable"}.get(failure, "network_error")
                    status = 503 if failure in ("html", "json") else None
                    error = self.error(lambda: getattr(client.assistants, method)(ASSISTANT_ID, BODY), code, status)
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)
                    self.assert_request(server.calls[0], client, BODY)

    def test_async_update_uses_the_same_request_and_result_as_create_version(self):
        server = self.fixture(responder=lambda call: json_reply(ASSISTANT, 201))
        client = self.client(server)
        async_client = importlib.import_module("omega_client.aio").AsyncClient(client)

        async def run():
            self.assertEqual(await async_client.assistants.update(ASSISTANT_ID, BODY), ASSISTANT)
            self.assertEqual(await async_client.assistants.create_version(ASSISTANT_ID, BODY), ASSISTANT)

        asyncio.run(run())
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_request(call, client, BODY)
        self.assertEqual(server.calls[0]["headers"], server.calls[1]["headers"])

    def test_async_update_refuses_invalid_bodies_when_awaited_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(ASSISTANT, 201))
        client = self.client(server)
        async_client = importlib.import_module("omega_client.aio").AsyncClient(client)
        remote_error = importlib.import_module("omega_client").RemoteAgentError

        async def run():
            for method in METHODS:
                for body in (None, [], "marker-body", 0, False):
                    pending = getattr(async_client.assistants, method)(ASSISTANT_ID, body)
                    self.assertTrue(inspect.isawaitable(pending))
                    self.assertEqual(server.calls, [])
                    with self.assertRaises(remote_error) as caught:
                        await pending
                    self.assertEqual((caught.exception.status, caught.exception.code), (None, "invalid_request"))
                    self.assertEqual(server.calls, [])

        asyncio.run(run())

    def test_async_update_preserves_refusals_without_retrying(self):
        for status, code in ((404, "preset_not_found"), (503, "service_unavailable")):
            with self.subTest(status=status):
                failure = {"code": code, "message": "The assistant configuration was refused.",
                           "details": {"field": "config"}}
                server = self.fixture([json_reply({"error": failure}, status), json_reply(ASSISTANT, 201)])
                client = self.client(server)
                async_client = importlib.import_module("omega_client.aio").AsyncClient(client)
                error = self.error(lambda: asyncio.run(async_client.assistants.update(ASSISTANT_ID, BODY)), code, status)
                self.assertEqual(error.details, failure["details"])
                self.assertEqual(len(server.calls), 1)
                self.assert_request(server.calls[0], client, BODY)


def new_suite():
    return unittest.TestSuite(AssistantUpdateContracts(name) for name in sorted(AssistantUpdateContracts.__dict__)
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
