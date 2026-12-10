"""Cron updates and keywords, over deterministic loopback HTTP: crons.update takes the stream fields the server's
PATCH takes, a None value is absent, and a create's keyword type checks and conflicts run before the timezone conversion.
Refusals raise ValueError before any request. Protocol simulation, no model or external API."""

import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest
import zoneinfo


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
BASE = _helpers.BASE_PATH
VIEW = {"id": "cron_1", "schedule": "@daily", "timezone": "UTC", "entry": "greet", "threadId": None, "paused": False}
ASSISTANT = {"id": "asst/1", "entryId": "greet", "name": "Greeter", "versions": [], "activeVersion": 1}


def answer(call):
    if call["method"] == "GET" and "/studio/v1/presets/" in call["path"]:
        return json_reply(ASSISTANT)
    return json_reply(VIEW, 200 if call["method"] == "PATCH" else 201)


class CronMergedR2(_helpers.RemoteClientTests):
    def patched(self, **keywords):
        server = self.fixture(responder=answer)
        self.client(server).crons.update("cron_1", **keywords)
        self.assertEqual([call["method"] for call in server.calls], ["PATCH"])
        return server.calls[0]["body"]

    def test_update_sends_the_stream_fields(self):
        self.assertEqual(self.patched(stream_mode="values"), {"streamMode": ["values"]})
        self.assertEqual(self.patched(stream_mode=["values", "updates"], stream_subgraphs=False, stream_resumable=True, schedule="@hourly"),
                         {"schedule": "@hourly", "streamMode": ["values", "updates"], "streamSubgraphs": False, "streamResumable": True})

    def test_update_refuses_a_bad_stream_field_by_name_before_any_request(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        for name, value in (("stream_mode", 5), ("stream_mode", []), ("stream_mode", [1]), ("stream_subgraphs", "no"),
                            ("stream_subgraphs", 1), ("stream_resumable", "true")):
            with self.subTest(**{name: value}):
                with self.assertRaises(ValueError) as caught:
                    try:
                        crons.update("cron_1", **{name: value})
                    except TypeError as error:
                        self.fail(f"the keyword was not taken: {error}")
                self.assertIn(name, str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_update_takes_none_as_absent(self):
        self.assertEqual(self.patched(enabled=None, paused=True), {"paused": True})
        self.assertEqual(self.patched(enabled=None, schedule="@hourly", stream_mode=None, stream_subgraphs=None, stream_resumable=None),
                         {"schedule": "@hourly"})

    def test_update_takes_none_as_absent_for_paused_schedule_timezone_and_metadata(self):
        self.assertEqual(self.patched(paused=None, schedule="@hourly"), {"schedule": "@hourly"})
        self.assertEqual(self.patched(schedule=None, timezone=None, metadata=None, paused=True), {"paused": True})
        self.assertEqual(self.patched(timezone=None, metadata={"team": "a"}), {"metadata": {"team": "a"}})
        server = self.fixture(responder=answer)
        with self.assertRaises(ValueError) as caught:
            self.client(server).crons.update("cron_1", paused=None, schedule=None, timezone=None, metadata=None)
        self.assertIn("at least one", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_update_with_only_none_fields_needs_a_field(self):
        server = self.fixture(responder=answer)
        with self.assertRaises(ValueError) as caught:
            self.client(server).crons.update("cron_1", enabled=None)
        self.assertIn("at least one", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_keyword_checks_run_before_the_timezone_conversion(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons

        import datetime

        class NoKey(datetime.tzinfo):
            def utcoffset(self, value): return datetime.timedelta(hours=1)
            def dst(self, value): return datetime.timedelta(0)
            def tzname(self, value): return "X"

        with self.assertRaises(ValueError) as caught:
            crons.create("asst/1", schedule="@daily", timezone=NoKey(), enabled="yes")
        self.assertIn("enabled", str(caught.exception))
        self.assertNotIn("IANA", str(caught.exception))
        with self.assertRaises(ValueError) as caught:
            crons.create("asst/1", schedule="@daily", timezone=NoKey(), checkpoint_during=True, durability="exit")
        self.assertIn("durability", str(caught.exception))
        self.assertEqual(server.calls, [])


def new_suite():
    return unittest.TestSuite(CronMergedR2(name) for name in sorted(CronMergedR2.__dict__) if name.startswith("test_"))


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
