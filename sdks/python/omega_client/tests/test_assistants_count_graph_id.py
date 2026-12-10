"""assistants.count takes LangGraph's graph_id as an alias of entry, with the rules of assistants.search.

The loopback replies are protocol fixtures, not native-agent acceptance evidence. No model or external API is used.
"""

import argparse
import asyncio
import importlib
import inspect
import json
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers

COUNT = helpers.BASE_PATH + "/studio/v1/presets/count"
SEARCH = helpers.BASE_PATH + "/studio/v1/presets/search"
ENTRY = "support /?#%é"


def reply(call):
    return helpers.json_reply({"count": 3} if call["path"] == COUNT else {"presets": [], "total": 0})


class AssistantCountGraphIdContracts(helpers.RemoteClientTests):
    def counting(self):
        server = self.fixture(responder=reply)
        return server, self.client(server)

    def bodies(self, server, path=COUNT):
        calls = helpers.canonical_calls(server.calls)
        self.assertTrue(all((call["method"], call["path"]) == ("POST", path) for call in calls))
        return [call["body"] for call in calls]

    def caught(self, operation):
        with self.assertRaises(Exception) as caught:
            operation()
        return caught.exception

    def test_count_signature_names_graph_id_after_entry(self):
        server, client = self.counting()
        parameters = inspect.signature(client.assistants.count).parameters
        self.assertEqual([(name, parameter.default) for name, parameter in parameters.items()],
                         [("entry", None), ("graph_id", None), ("name", None), ("metadata", None)])
        self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY for parameter in parameters.values()))
        self.assertEqual(server.calls, [])

    def test_graph_id_alone_sends_the_entry_filter(self):
        server, client = self.counting()
        self.assertEqual(client.assistants.count(graph_id=ENTRY), 3)
        self.assertEqual(self.bodies(server), [{"entryId": ENTRY}])

    def test_graph_id_with_an_agreeing_entry(self):
        server, client = self.counting()
        client.assistants.count(entry=ENTRY, graph_id=ENTRY, name="billing", metadata={"group": "a"})
        self.assertEqual(self.bodies(server), [{"entryId": ENTRY, "name": "billing", "metadata": {"group": "a"}}])

    def test_body_is_identical_to_count_with_entry(self):
        server, client = self.counting()
        client.assistants.count(entry=ENTRY, name="billing", metadata={"group": "a"})
        client.assistants.count(graph_id=ENTRY, name="billing", metadata={"group": "a"})
        client.assistants.count(entry=ENTRY, graph_id=ENTRY, name="billing", metadata={"group": "a"})
        client.assistants.count(entry=None, graph_id=ENTRY, name="billing", metadata={"group": "a"})
        bodies = self.bodies(server)
        self.assertEqual(len(bodies), 4)
        # Same keys in the same order as well as equal values: the JSON sent is the same text.
        self.assertEqual({json.dumps(body, separators=(",", ":"), ensure_ascii=False) for body in bodies},
                         {json.dumps(bodies[0], separators=(",", ":"), ensure_ascii=False)})

    def test_disagreeing_pair_is_refused_before_any_request_like_search(self):
        server, client = self.counting()
        counted = self.caught(lambda: client.assistants.count(entry="a", graph_id="b"))
        searched = self.caught(lambda: client.assistants.search(entry="a", graph_id="b"))
        self.assertEqual(server.calls, [])
        self.assertIs(type(counted), type(searched))
        self.assertEqual(str(counted), str(searched))

    def test_non_string_or_empty_graph_id_is_refused_before_any_request_like_search(self):
        server, client = self.counting()
        for graph_id in ("", 1, True, b"support", ["support"], {"id": "support"}):
            with self.subTest(graph_id=graph_id):
                counted = self.caught(lambda: client.assistants.count(graph_id=graph_id))
                searched = self.caught(lambda: client.assistants.search(graph_id=graph_id))
                self.assertIs(type(counted), type(searched))
                self.assertEqual(str(counted), str(searched))
        self.assertEqual(server.calls, [])

    def test_no_alias_sends_no_entry_id(self):
        server, client = self.counting()
        client.assistants.count(entry=None, graph_id=None)
        self.assertEqual(self.bodies(server), [{}])

    def test_async_facade_takes_graph_id(self):
        server, client = self.counting()
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(client)
        self.assertEqual(asyncio.run(asynchronous.assistants.count(graph_id=ENTRY)), 3)
        self.assertEqual(self.bodies(server), [{"entryId": ENTRY}])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(AssistantCountGraphIdContracts(name) for name in AssistantCountGraphIdContracts.__dict__
                              if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases)
                       for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
