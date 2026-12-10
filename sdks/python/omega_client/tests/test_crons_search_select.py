"""crons.search and crons.count by assistant_id, and crons.search's select, over deterministic loopback HTTP.

A bad filter or select sends nothing.
This is protocol simulation, not a native-agent acceptance test. No model or
external API is used.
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


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
CRONS_PATH = _helpers.BASE_PATH + "/studio/v1/crons"

BASE = _helpers.BASE_PATH


def reply(answer_body):
    return lambda _call: json_reply(answer_body)


class CronSelectContracts(_helpers.RemoteClientTests):
    def posted(self, server):
        return [(call["path"][len(BASE):], call["body"]) for call in server.calls]

    def test_assistant_id_is_the_servers_assistantId_filter_on_search_and_count(self):
        server = self.fixture(responder=reply({"crons": [], "total": 0, "count": 0}))
        crons = self.client(server).crons
        crons.search(assistant_id="asst-1")
        crons.count(assistant_id="asst-1")
        self.assertEqual(self.posted(server), [
            ("/studio/v1/crons/search", {"assistantId": "asst-1", "limit": 10, "offset": 0}),
            ("/studio/v1/crons/count", {"assistantId": "asst-1"})])

    def test_a_bad_assistant_id_or_select_sends_nothing(self):
        server = self.fixture(responder=reply({"crons": [], "total": 0, "count": 0}))
        crons = self.client(server).crons
        for bad in ("", 3):
            with self.subTest(assistant_id=bad):
                for call in (crons.search, crons.count):
                    with self.assertRaises(ValueError) as caught:
                        call(assistant_id=bad)
                    self.assertIn("assistant_id", str(caught.exception))
        for bad in ([], "schedule", ["payload"], ["user_id"], ["assistant_id"], ["now"], [3], ["schedule", ""]):
            with self.subTest(select=bad):
                with self.assertRaises(ValueError) as caught:
                    crons.search(select=bad)
                self.assertIn("select", str(caught.exception))
        with self.assertRaises(TypeError):
            crons.count(select=["schedule"])
        self.assertEqual(server.calls, [])

    def test_select_sends_wire_names_once_each_and_returns_the_server_page(self):
        page = {"crons": [{"id": "c1", "schedule": "@daily", "metadata": {"a": 1}, "updatedAt": "t"}], "total": 1}
        server = self.fixture(responder=reply(page))
        found = self.client(server).crons.search(select=["cron_id", "schedule", "metadata", "updated_at", "updatedAt", "next_run_date"])
        self.assertEqual(self.posted(server)[0][1]["select"], ["id", "schedule", "metadata", "updatedAt", "nextRunAt"])
        self.assertEqual(found, page["crons"])

    def test_select_keeps_working_for_crons_on_no_thread(self):
        page = {"crons": [{"id": "a", "threadId": None, "schedule": "x"}, {"id": "b", "threadId": "t1", "schedule": "y"}], "total": 2}
        server = self.fixture(responder=reply(page))
        found = self.client(server).crons.search(thread_id=None, select=["schedule"])
        self.assertEqual(self.posted(server)[0][1]["select"], ["schedule", "threadId"])
        self.assertEqual(found, [{"id": "a", "schedule": "x"}])
        server = self.fixture(responder=reply({"crons": [{"id": "a", "threadId": None}], "total": 1}))
        self.assertEqual(self.client(server).crons.search(thread_id=None, select=["thread_id"]), [{"id": "a", "threadId": None}])


def new_suite():
    return unittest.TestSuite(CronSelectContracts(name) for name in sorted(CronSelectContracts.__dict__)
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
