"""Run list pages from a deterministic loopback HTTP server."""

import argparse
import asyncio
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers
from omega_client.aio import AsyncClient


PAGE = {"runs": [helpers.run_record("r4", "failed"), helpers.run_record("r5", "failed")],
        "total": 11, "nextOffset": 5, "extra": "preserved"}


class ServerPagingTests(helpers.RemoteClientTests):
    def assert_page_request(self, server, path, params):
        self.assertEqual(len(server.calls), 1)
        call = server.calls[0]
        url = urlsplit(call["path"])
        self.assertEqual((call["method"], url.path, call["has_body"]), ("GET", helpers.BASE_PATH + path, False))
        self.assertEqual(parse_qs(url.query, keep_blank_values=True), {k: [str(v)] for k, v in params.items()})

    def test_global_page(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        options = {"status": "failed", "limit": 2, "offset": 3}
        result = self.client(server).runs.list(**options)
        self.assert_page_request(server, "/studio/v1/runs", options)
        self.assertEqual(result, PAGE)

    def test_async_thread_page(self):
        page = {**PAGE, "total": 5, "nextOffset": None}
        server = self.fixture([helpers.json_reply(page)])
        options = {"status": "failed", "limit": 2, "offset": 3}
        result = asyncio.run(AsyncClient(self.client(server)).runs.list(thread_id="t/1", **options))
        self.assert_page_request(server, "/studio/v1/threads/t%2F1/runs", options)
        self.assertEqual(result, page)

    def test_status_uses_default_page_size_and_offset(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        self.client(server).runs.list(status="failed")
        self.assert_page_request(server, "/studio/v1/runs", {"status": "failed", "limit": 10, "offset": 0})

    def test_no_options_keeps_query_free_route(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        self.assertEqual(self.client(server).runs.list(), PAGE)
        self.wire(server, [("GET", "/studio/v1/runs")])

    def test_invalid_options_fail_before_request(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        for options in ({"status": "unknown"}, {"status": "failed,running"}, {"limit": 0},
                        {"limit": 1001}, {"offset": -1}, {"offset": 2 ** 53}):
            self.error(lambda: client.runs.list(**options), "invalid_request")
        self.assertEqual(server.calls, [])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ServerPagingTests(name) for name in ServerPagingTests.__dict__ if name.startswith("test_"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {s: sum(c["status"] == s for c in result.cases) for s in ("PASS", "FAIL", "ERROR", "SKIP")},
                  "cases": result.cases}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
