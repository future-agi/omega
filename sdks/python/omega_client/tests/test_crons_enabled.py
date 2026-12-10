"""LangGraph's cron names on the server's own fields, over deterministic loopback HTTP.

search and count take enabled (sent as paused, inverted); search sorts by next_run_date (sent as nextRunAt);
update takes enabled; create, create_for_thread and update take a tzinfo timezone, sent as its IANA name.
This is protocol simulation, not a native-agent acceptance test. No model or external API is used.
"""

import argparse
import asyncio
import datetime
import importlib
import importlib.util
import inspect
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
VIEW = {"id": "c/1", "schedule": "@daily", "timezone": "UTC", "entry": "greet", "threadId": None, "paused": False}
ASSISTANT = {"id": "asst/1", "entryId": "greet", "name": "Greeter", "versions": [], "activeVersion": 1}


def answer(call):
    if call["method"] == "GET" and "/studio/v1/presets/" in call["path"]:
        return json_reply(ASSISTANT)
    if call["path"].endswith("/crons/search"):
        return json_reply({"crons": [VIEW], "total": 1})
    if call["path"].endswith("/crons/count"):
        return json_reply({"count": 3})
    return json_reply(VIEW, 201 if call["method"] == "POST" else 200)


class NoKey(datetime.tzinfo):
    """A tzinfo with no IANA key."""
    def utcoffset(self, _dt): return datetime.timedelta(hours=2)
    def dst(self, _dt): return datetime.timedelta(0)
    def tzname(self, _dt): return "Somewhere"


class CronEnabledContracts(_helpers.RemoteClientTests):
    def wire(self, server):
        return [(call["method"], call["path"][len(BASE):], call["body"]) for call in server.calls]

    # enabled on search and count

    def test_search_sends_enabled_as_the_inverse_paused(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        self.assertEqual(crons.search(enabled=True), [VIEW])
        crons.search(enabled=False, entry="greet")
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/crons/search", {"paused": False, "limit": 10, "offset": 0}),
            ("POST", "/studio/v1/crons/search", {"entry": "greet", "paused": True, "limit": 10, "offset": 0})])
        self.assertIs(server.calls[0]["body"]["paused"], False)

    def test_count_sends_enabled_as_the_inverse_paused(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        self.assertEqual(crons.count(enabled=True), 3)
        self.assertEqual(crons.count(enabled=False, thread_id="t/1"), 3)
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/crons/count", {"paused": False}),
            ("POST", "/studio/v1/crons/count", {"paused": True, "threadId": "t/1"})])

    def test_enabled_none_sends_no_paused_filter(self):
        server = self.fixture(responder=answer)
        self.client(server).crons.search(enabled=None)
        self.assertEqual(self.wire(server), [("POST", "/studio/v1/crons/search", {"limit": 10, "offset": 0})])

    def test_invalid_enabled_or_enabled_with_paused_raises_before_any_request(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        for options in ({"enabled": 1}, {"enabled": "true"}, {"enabled": 0},
                        {"enabled": True, "paused": False}, {"enabled": False, "paused": False}):
            for method in (crons.search, crons.count):
                with self.subTest(options=options, method=method.__name__):
                    with self.assertRaises(ValueError):
                        method(**options)
        with self.assertRaisesRegex(ValueError, "paused or enabled, not both"):
            crons.search(enabled=True, paused=False)
        self.assertEqual(server.calls, [])

    def test_search_and_count_take_enabled_as_a_keyword_defaulting_to_none(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(client)
        for facade in (client, asynchronous):
            for method in (facade.crons.search, facade.crons.count):
                parameter = inspect.signature(method).parameters["enabled"]
                self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
                self.assertIsNone(parameter.default)
            update = inspect.signature(facade.crons.update).parameters
            self.assertIs(update["enabled"].kind, inspect.Parameter.KEYWORD_ONLY)
            self.assertIs(update["enabled"].default, update["paused"].default)
        self.assertEqual(asyncio.run(asynchronous.crons.count(enabled=False)), 3)
        self.assertEqual(self.wire(server), [("POST", "/studio/v1/crons/count", {"paused": True})])

    # sort_by next_run_date

    def test_search_sends_next_run_date_as_next_run_at(self):
        server = self.fixture(responder=answer)
        self.client(server).crons.search(sort_by="next_run_date", sort_order="asc")
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/crons/search", {"sortBy": "nextRunAt", "sortOrder": "asc", "limit": 10, "offset": 0})])

    def test_a_sort_the_server_lacks_still_raises_naming_next_run_date(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        for sort_by in ("cron_id", "updated_at", "end_time", "nextRunDate"):
            with self.subTest(sort_by=sort_by):
                with self.assertRaisesRegex(ValueError, "next_run_date"):
                    crons.search(sort_by=sort_by)
        self.assertEqual(server.calls, [])

    # enabled on update

    def test_update_sends_enabled_as_the_inverse_paused(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        self.assertEqual(crons.update("c/1", enabled=False), VIEW)
        crons.update("c/1", enabled=True, schedule="0 9 * * *")
        self.assertEqual(self.wire(server), [
            ("PATCH", "/studio/v1/crons/c%2F1", {"paused": True}),
            ("PATCH", "/studio/v1/crons/c%2F1", {"paused": False, "schedule": "0 9 * * *"})])

    def test_update_refuses_invalid_enabled_or_enabled_with_paused_before_any_request(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        for options in ({"enabled": "yes"}, {"enabled": None}, {"enabled": 0}, {"enabled": True, "paused": False}):
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    crons.update("c/1", **options)
        with self.assertRaisesRegex(ValueError, "paused or enabled, not both"):
            crons.update("c/1", enabled=False, paused=True)
        self.assertEqual(server.calls, [])

    # timezone as a tzinfo

    def test_create_and_create_for_thread_send_a_zoneinfo_as_its_iana_name(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        crons.create("asst/1", schedule="@daily", timezone=zoneinfo.ZoneInfo("America/New_York"))
        crons.create_for_thread("thr/1", "asst/1", schedule="@daily", timezone=zoneinfo.ZoneInfo("Europe/Berlin"))
        bodies = [body for method, _path, body in self.wire(server) if method == "POST"]
        self.assertEqual([body["timezone"] for body in bodies], ["America/New_York", "Europe/Berlin"])

    def test_update_sends_a_zoneinfo_as_its_iana_name(self):
        server = self.fixture(responder=answer)
        self.client(server).crons.update("c/1", timezone=zoneinfo.ZoneInfo("Asia/Kolkata"))
        self.assertEqual(self.wire(server), [("PATCH", "/studio/v1/crons/c%2F1", {"timezone": "Asia/Kolkata"})])

    def test_a_string_timezone_is_sent_unchanged(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        crons.create("asst/1", schedule="@daily", timezone="Europe/Paris")
        crons.update("c/1", timezone="UTC")
        self.assertEqual([body.get("timezone") for _method, _path, body in self.wire(server) if body],
                         ["Europe/Paris", "UTC"])

    def test_a_tzinfo_without_an_iana_key_raises_before_any_request(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        for zone in (datetime.timezone(datetime.timedelta(hours=5, minutes=30)), datetime.timezone(datetime.timedelta(0), "GMT"), NoKey()):
            with self.subTest(zone=zone):
                with self.assertRaisesRegex(ValueError, "IANA"):
                    crons.create("asst/1", schedule="@daily", timezone=zone)
                with self.assertRaisesRegex(ValueError, "IANA"):
                    crons.create_for_thread("thr/1", "asst/1", schedule="@daily", timezone=zone)
                with self.assertRaisesRegex(ValueError, "IANA"):
                    crons.update("c/1", timezone=zone)
        self.assertEqual(server.calls, [])

    def test_datetime_timezone_utc_is_sent_as_utc(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        crons.create("asst/1", schedule="@daily", timezone=datetime.timezone.utc)
        crons.create_for_thread("thr/1", "asst/1", schedule="@daily", timezone=datetime.timezone.utc)
        crons.update("c/1", timezone=datetime.timezone.utc)
        sent = [body.get("timezone") for method, _path, body in self.wire(server) if method in ("POST", "PATCH")]
        self.assertEqual(sent, ["UTC", "UTC", "UTC"])

    def test_the_async_facade_sends_a_zoneinfo_as_its_iana_name(self):
        server = self.fixture(responder=answer)
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(self.client(server))
        asyncio.run(asynchronous.crons.update("c/1", timezone=zoneinfo.ZoneInfo("UTC"), enabled=True))
        self.assertEqual(self.wire(server), [("PATCH", "/studio/v1/crons/c%2F1", {"paused": False, "timezone": "UTC"})])


def new_suite():
    return unittest.TestSuite(CronEnabledContracts(name) for name in sorted(CronEnabledContracts.__dict__)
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
