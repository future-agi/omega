"""Thread search by current state values, with extract, over deterministic loopback HTTP; no live providers.

values and extract travel as compact JSON query parameters on GET /studio/v1/threads. A malformed values or extract
is refused with invalid_request before any request, through the async facade too.
"""
import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("thread_values_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply

THREADS = _helpers.BASE_PATH + "/studio/v1/threads"
THREAD = {"id": "thread_1", "entryId": "support", "name": "Ada", "metadata": {"team": "a"}, "status": "idle",
          "runs": [], "runCount": 0, "lastRunId": None, "lastRunStatus": None,
          "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z",
          "extracted": {"topic": "refunds", "stage": None}}
PAGE = {"threads": [THREAD], "total": 1, "nextOffset": None}
SEARCH_PATH = (THREADS + "?metadata=%7B%22team%22%3A%22a%22%7D"
               "&values=%7B%22stage%22%3A%22review%22,%22attempts%22%3A2%7D"
               "&extract=%7B%22topic%22%3A%22messages.0.content%22,%22stage%22%3A%22stage%22%7D"
               "&status=idle&limit=5&offset=0&sort=name")
SEARCH = {"metadata": {"team": "a"}, "values": {"stage": "review", "attempts": 2},
          "extract": {"topic": "messages.0.content", "stage": "stage"}, "status": "idle", "sort_by": "name", "limit": 5}
ELEVEN = {f"a{index}": f"p{index}" for index in range(11)}
TEN = {f"a{index}": f"p{index}" for index in range(10)}
MALFORMED_VALUES = [[1, 2], "{\"stage\":\"review\"}", 3, True]
MALFORMED_EXTRACT = ["topic", ["messages.0"], ELEVEN, {"topic": 0}, {"topic": None}, {1: "topic"}]


class ThreadValuesContracts(_helpers.RemoteClientTests):
    def threads(self, server):
        return self.client(server).threads

    def refused(self, operation):
        error = self.error(operation, "invalid_request")
        self.assertIsNone(error.status)
        return error

    def test_search_sends_values_and_extract_as_compact_json_and_passes_extracted_through(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        result = self.threads(server).search(**SEARCH)
        self.assertEqual(result, PAGE["threads"])
        self.assertEqual(result[0]["extracted"], {"topic": "refunds", "stage": None})
        self.assertEqual([(call["method"], call["path"], call["has_body"]) for call in server.calls],
                         [("GET", SEARCH_PATH, False)])

    def test_list_sends_values_alone_and_extract_alone(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.threads(server)
        threads.list(values={"done": True})
        threads.list(extract={"last": "messages.1"}, limit=2)
        self.assertEqual([call["path"] for call in server.calls], [
            THREADS + "?values=%7B%22done%22%3Atrue%7D",
            THREADS + "?extract=%7B%22last%22%3A%22messages.1%22%7D&limit=2"])

    def test_count_posts_values_to_the_count_route_and_returns_the_count(self):
        server = self.fixture(responder=lambda call: json_reply({"count": 37}))
        self.assertEqual(self.threads(server).count(entry="support", values={"stage": "review"}), 37)
        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls],
                         [("POST", THREADS + "/count", {"entry": "support", "values": {"stage": "review"}})])

    def test_search_accepts_an_extract_with_10_entries(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        self.threads(server).search(extract=TEN)
        self.assertEqual(len(server.calls), 1)
        self.assertEqual(json.loads(parse_qs(urlsplit(server.calls[0]["path"]).query)["extract"][0]), TEN)

    def test_search_and_list_refuse_malformed_values_and_extract_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.threads(server)
        cases = [{"values": value} for value in MALFORMED_VALUES] + [{"extract": value} for value in MALFORMED_EXTRACT]
        for filters in cases:
            for name, operation in (("search", threads.search), ("list", threads.list)):
                with self.subTest(method=name, filters=filters):
                    error = self.refused(lambda: operation(**filters))
                    self.assertRegex(str(error), "values|extract")
        self.assertEqual(server.calls, [])

    def test_count_refuses_malformed_values_and_any_extract_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.threads(server)
        for value in MALFORMED_VALUES:
            with self.subTest(values=value):
                with self.assertRaises(ValueError):
                    threads.count(values=value)
        with self.assertRaises(ValueError) as refused:
            threads.count(extract={"topic": "topic"})
        self.assertIn("extract", str(refused.exception))
        self.assertEqual(server.calls, [])

    def test_async_facade_forwards_values_and_extract_and_refuses_a_bad_extract(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = importlib.import_module("omega_client.aio").AsyncClient(self.client(server)).threads

        async def run():
            with self.assertRaises(self.error_type) as caught:
                await threads.search(values={"stage": "review"}, extract=ELEVEN)
            self.assertEqual(caught.exception.code, "invalid_request")
            self.assertEqual(server.calls, [])
            self.assertEqual(await threads.search(**SEARCH), PAGE["threads"])

        asyncio.run(run())
        self.assertEqual([call["path"] for call in server.calls], [SEARCH_PATH])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ThreadValuesContracts(name) for name in sorted(ThreadValuesContracts.__dict__)
                              if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
            "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
