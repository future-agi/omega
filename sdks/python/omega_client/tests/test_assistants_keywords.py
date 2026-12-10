"""LangGraph's keyword form of assistants.create and assistants.update over deterministic loopback HTTP.

Protocol simulation of the request bodies, not hosted acceptance evidence.
"""

import argparse
import asyncio
import importlib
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

CREATE = BASE_PATH + "/studio/v1/entries/support%2Fdesk/presets"
VERSIONS = BASE_PATH + "/studio/v1/presets/as%201/versions"
ASSISTANT = {"id": "as 1", "entryId": "support/desk", "name": "Support", "description": None, "activeVersion": 1,
             "latestVersion": 1, "default": False, "createdAt": "2026-11-01T00:00:00.000Z",
             "updatedAt": "2026-11-01T00:00:00.000Z", "versions": []}


class AssistantKeywordContracts(_helpers.RemoteClientTests):
    def sent(self, server):
        self.assertEqual(len(server.calls), 1)
        call = server.calls[0]
        return call["method"], call["path"], call["body"]

    def setUp(self):
        super().setUp()
        self.server = self.fixture(responder=lambda call: json_reply(ASSISTANT, 201))
        self.client_ = self.client(self.server)

    def test_a_positional_body_with_no_keyword_is_sent_as_given(self):
        body = {"name": "Support", "config": {"model": "m", "configurable": {"a": 1}}, "note": "n", "default": True}
        self.assertEqual(self.client_.assistants.create("support/desk", body), ASSISTANT)
        self.assertEqual(self.sent(self.server), ("POST", CREATE, body))

    def test_the_body_keyword_is_the_body_form(self):
        body = {"name": "Support", "config": {}}
        self.client_.assistants.create("support/desk", body=body)
        self.assertEqual(self.sent(self.server), ("POST", CREATE, body))

    def test_create_in_langgraph_form_maps_name_description_metadata_and_configurable(self):
        self.client_.assistants.create(
            "support/desk", name="Support", description="Answers questions", metadata={"team": "a"},
            config={"configurable": {"model": "m1", "instructions": "Be brief", "tools": ["search"],
                                     "nodes": {"reply": {"temperature": 0}}, "locale": "fr"}})
        self.assertEqual(self.sent(self.server), ("POST", CREATE, {
            "name": "Support", "description": "Answers questions",
            "config": {"model": "m1", "instructions": "Be brief", "tools": ["search"],
                       "nodes": {"reply": {"temperature": 0}}, "configurable": {"locale": "fr"}, "metadata": {"team": "a"}}}))

    def test_config_by_keyword_alone_is_the_langgraph_form_and_the_name_is_the_graph_id(self):
        self.client_.assistants.create("support/desk", config={"configurable": {"model": "m1"}})
        self.assertEqual(self.sent(self.server), ("POST", CREATE, {"name": "support/desk", "config": {"model": "m1"}}))

    def test_a_single_keyword_without_config_creates_with_an_empty_configuration(self):
        self.client_.assistants.create("support/desk", name="Plain")
        self.assertEqual(self.sent(self.server), ("POST", CREATE, {"name": "Plain", "config": {}}))

    def test_create_refuses_config_keys_other_than_configurable_before_any_request(self):
        error = self.error(lambda: self.client_.assistants.create("support/desk", config={"tags": ["x"]}), "invalid_request")
        self.assertIn("config.tags", str(error))
        error = self.error(lambda: self.client_.assistants.create("support/desk", config={"recursion_limit": 3}), "invalid_request")
        self.assertIn("config.recursion_limit", str(error))
        self.assertEqual(self.server.calls, [])

    def test_create_refuses_malformed_values_and_a_body_together_with_keywords(self):
        bad = ({"name": ""}, {"name": 3}, {"description": 3}, {"metadata": []}, {"config": []},
               {"config": {"configurable": []}})
        for keywords in bad:
            with self.subTest(keywords=keywords):
                self.error(lambda: self.client_.assistants.create("support/desk", **keywords), "invalid_request")
        self.error(lambda: self.client_.assistants.create("support/desk", {"name": "x", "config": {}}, name="y"), "invalid_request")
        self.error(lambda: self.client_.assistants.create("support/desk"), "invalid_request")
        self.assertEqual(self.server.calls, [])

    def test_update_in_langgraph_form_replaces_the_whole_configuration(self):
        self.client_.assistants.update("as 1", config={"configurable": {"instructions": "New", "locale": "de"}}, metadata={"v": 2})
        self.assertEqual(self.sent(self.server), ("POST", VERSIONS, {
            "config": {"instructions": "New", "configurable": {"locale": "de"}, "metadata": {"v": 2}}}))

    def test_update_with_a_positional_or_body_keyword_body_is_unchanged(self):
        body = {"config": {"instructions": "Only"}, "note": "n"}
        self.client_.assistants.update("as 1", body)
        self.client_.assistants.update("as 1", body=body)
        self.assertEqual([c["body"] for c in self.server.calls], [body, body])

    def test_update_sends_metadata_without_config_on_top_of_the_latest_configuration(self):
        self.client_.assistants.update("as 1", metadata={"a": 1})
        self.assertEqual(self.sent(self.server), ("POST", VERSIONS, {"metadata": {"a": 1}}))

    def test_update_refuses_config_keys_other_than_configurable_and_a_body_with_keywords(self):
        self.error(lambda: self.client_.assistants.update("as 1", config={"tags": []}), "invalid_request")
        self.error(lambda: self.client_.assistants.update("as 1", {"config": {}}, config={}), "invalid_request")
        self.assertEqual(self.server.calls, [])

    def test_config_by_keyword_alone_lifts_model_and_instructions_on_create_and_update(self):
        # The same request the JavaScript client sends for a request whose config holds only configurable.
        self.client_.assistants.create("support/desk", name="n", config={"configurable": {"model": "m", "instructions": "i"}})
        self.client_.assistants.update("as 1", config={"configurable": {"model": "m2", "tools": ["search"]}})
        self.assertEqual([c["body"] for c in self.server.calls], [
            {"name": "n", "config": {"model": "m", "instructions": "i"}}, {"config": {"model": "m2", "tools": ["search"]}}])

    def test_a_positional_dict_is_the_plain_body_even_when_its_config_holds_only_configurable(self):
        body = {"name": "n", "config": {"configurable": {"model": "kept flat"}}}
        self.client_.assistants.create("support/desk", body)
        self.client_.assistants.update("as 1", {"config": {"configurable": {"model": "kept flat"}}})
        self.assertEqual([c["body"] for c in self.server.calls], [body, {"config": {"configurable": {"model": "kept flat"}}}])

    def test_an_unknown_keyword_is_refused_by_name_before_any_request(self):
        for call, key in ((lambda: self.client_.assistants.create("support/desk", name="n", note="x"), "note"),
                          (lambda: self.client_.assistants.create("support/desk", name="n", default=True), "default"),
                          (lambda: self.client_.assistants.create("support/desk", name="n", metdata={"a": 1}), "metdata"),
                          (lambda: self.client_.assistants.update("as 1", config={}, bogus=1), "bogus")):
            with self.subTest(key=key):
                with self.assertRaises(TypeError) as raised:
                    call()
                self.assertIn(key, str(raised.exception))
        self.assertEqual(self.server.calls, [])

    def test_async_client_forwards_the_keyword_form(self):
        async_client = importlib.import_module("omega_client.aio").AsyncClient(self.client_)

        async def run():
            await async_client.assistants.create("support/desk", name="Support", metadata={"a": 1})
            await async_client.assistants.update("as 1", config={"configurable": {"model": "m"}})
        asyncio.run(run())
        self.assertEqual([c["body"] for c in self.server.calls],
                         [{"name": "Support", "config": {"metadata": {"a": 1}}}, {"config": {"model": "m"}}])


def new_suite():
    return unittest.TestSuite(AssistantKeywordContracts(name) for name in sorted(AssistantKeywordContracts.__dict__)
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
