"""LangGraph's assistant_id, if_exists, context, graph_id, name and description on assistants.create and .update.

They are sent, not refused: the caller's id and conflict policy go on the create body, context goes into the
version's config, and an update may rename, describe, move or set context without a config (the server keeps the
latest one). Protocol simulation of the request bodies over deterministic loopback HTTP, not hosted acceptance
evidence. The bodies are the ones the JavaScript client sends (packages/sdk/src/remote/assistants-ids-names.test.ts).
"""

import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
BASE_PATH = _helpers.BASE_PATH

CREATE = BASE_PATH + "/studio/v1/entries/support/presets"
VERSIONS = BASE_PATH + "/studio/v1/presets/pro-support/versions"
ASSISTANT = {"id": "pro-support", "entryId": "support", "name": "Pro", "description": None, "activeVersion": 1,
             "latestVersion": 1, "default": False, "createdAt": "2026-11-01T00:00:00.000Z",
             "updatedAt": "2026-11-01T00:00:00.000Z", "versions": []}


class AssistantIdsAndNames(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.server = self.fixture(responder=lambda call: json_reply(ASSISTANT, 201))
        self.client_ = self.client(self.server)

    def bodies(self):
        return [call["body"] for call in self.server.calls]

    def test_create_sends_the_callers_id_its_conflict_policy_and_context_in_the_config(self):
        assistants = self.client_.assistants
        self.assertEqual(assistants.create("support", assistant_id="pro-support", if_exists="do_nothing", name="Pro",
                                           context={"tier": "pro"}), ASSISTANT)
        assistants.create("support", assistant_id="pro-support", if_exists="raise", context={"tier": "free"},
                          config={"configurable": {"locale": "fr"}}, metadata={"a": 1})
        assistants.create("support", assistant_id="only-id")
        self.assertEqual([(c["method"], c["path"]) for c in self.server.calls], [("POST", CREATE)] * 3)
        self.assertEqual(self.bodies(), [
            {"id": "pro-support", "ifExists": "do_nothing", "name": "Pro", "config": {"context": {"tier": "pro"}}},
            {"id": "pro-support", "ifExists": "raise", "name": "support",
             "config": {"configurable": {"locale": "fr"}, "metadata": {"a": 1}, "context": {"tier": "free"}}},
            {"id": "only-id", "name": "support", "config": {}},
        ])

    def test_if_exists_without_an_assistant_id_is_not_sent(self):
        self.client_.assistants.create("support", if_exists="raise")
        self.assertEqual(self.bodies(), [{"name": "support", "config": {}}])

    def test_create_refuses_a_malformed_id_if_exists_or_context_before_any_request(self):
        for assistant_id in ("", "-x", ".x", "a/b", "a b", "a" * 129, 7):
            with self.subTest(assistant_id=assistant_id):
                error = self.error(lambda: self.client_.assistants.create("support", assistant_id=assistant_id), "invalid_request")
                self.assertIn("assistant_id must be 1–128 ASCII id characters, without a leading dot or dash.", str(error))
        for if_exists in ("ignore", "", 1):
            with self.subTest(if_exists=if_exists):
                error = self.error(lambda: self.client_.assistants.create("support", assistant_id="ok", if_exists=if_exists), "invalid_request")
                self.assertIn("if_exists is raise or do_nothing.", str(error))
        for context in ([], "x", 1):
            with self.subTest(context=context):
                error = self.error(lambda: self.client_.assistants.create("support", context=context), "invalid_request")
                self.assertIn("context is a dict.", str(error))
        self.assertEqual(self.server.calls, [])

    def test_the_server_answers_for_do_nothing_are_returned_as_given(self):
        for status in (201, 200):
            server = self.fixture(responder=lambda call, status=status: json_reply(ASSISTANT, status))
            made = self.client(server).assistants.create("support", assistant_id="pro-support", if_exists="do_nothing")
            self.assertEqual(made, ASSISTANT)
            self.assertEqual(len(server.calls), 1)
        server = self.fixture(responder=lambda call: json_reply(
            {"error": {"code": "preset_exists", "message": "A preset already has this id", "details": {"field": "id"}}}, 409))
        self.error(lambda: self.client(server).assistants.create("support", assistant_id="pro-support", if_exists="do_nothing"), "preset_exists", 409)
        self.assertEqual(len(server.calls), 1)

    def test_a_taken_id_is_the_servers_409_and_is_not_retried(self):
        server = self.fixture(responder=lambda call: json_reply(
            {"error": {"code": "preset_exists", "message": "The preset id is unavailable", "details": {"id": "pro-support"}}}, 409))
        client = self.client(server)
        self.error(lambda: client.assistants.create("support", assistant_id="pro-support", if_exists="raise"), "preset_exists", 409)
        self.assertEqual(len(server.calls), 1)

    def test_update_sends_graph_id_name_description_and_context_with_or_without_config(self):
        assistants = self.client_.assistants
        assistants.update("pro-support", name="Renamed")
        assistants.update("pro-support", description="Now described")
        assistants.update("pro-support", graph_id="router")
        assistants.update("pro-support", context={"tier": "pro"})
        assistants.update("pro-support", config={"configurable": {"instructions": "Be brief"}}, context={"tier": "free"},
                          name="N", description="D", graph_id="router", metadata={"v": 2})
        self.assertEqual([(c["method"], c["path"]) for c in self.server.calls], [("POST", VERSIONS)] * 5)
        self.assertEqual(self.bodies(), [
            {"name": "Renamed"}, {"description": "Now described"}, {"entryId": "router"}, {"context": {"tier": "pro"}},
            {"config": {"instructions": "Be brief", "metadata": {"v": 2}}, "context": {"tier": "free"}, "name": "N",
             "description": "D", "entryId": "router"},
        ])

    def test_update_refuses_a_malformed_graph_id_name_description_or_context_before_any_request(self):
        for graph_id in ("", "-x", "a/b", "a" * 65, 1):
            with self.subTest(graph_id=graph_id):
                error = self.error(lambda: self.client_.assistants.update("pro-support", graph_id=graph_id), "invalid_request")
                self.assertIn("graph_id is the entry id: 1–64 ASCII letters, digits, _, . or -, starting with a letter or digit.", str(error))
        for name in ("", 1):
            with self.subTest(name=name):
                self.assertIn("name is a non-empty string.", str(self.error(
                    lambda: self.client_.assistants.update("pro-support", name=name), "invalid_request")))
        self.assertIn("description is a string.", str(self.error(
            lambda: self.client_.assistants.update("pro-support", description=1), "invalid_request")))
        self.assertIn("context is a dict.", str(self.error(
            lambda: self.client_.assistants.update("pro-support", context=[]), "invalid_request")))
        self.assertEqual(self.server.calls, [])

    def test_an_entry_the_deployment_lacks_is_the_servers_404(self):
        server = self.fixture(responder=lambda call: json_reply(
            {"error": {"code": "entry_not_found", "message": "No entry has the id \"router\"", "details": {"entryId": "router"}}}, 404))
        client = self.client(server)
        self.error(lambda: client.assistants.update("pro-support", graph_id="router"), "entry_not_found", 404)


def new_suite():
    return unittest.TestSuite(AssistantIdsAndNames(name) for name in sorted(AssistantIdsAndNames.__dict__)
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
