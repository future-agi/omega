"""runs.list takes trace_id, checked before any request."""

import argparse
import json
import sys
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers

PAGE = {"runs": [], "total": 0, "nextOffset": None}


class TraceIdTests(helpers.RemoteClientTests):
    def query(self, server):
        self.assertEqual(len(server.calls), 1)
        call = server.calls[0]
        url = urlsplit(call["path"])
        self.assertEqual((call["method"], url.path, call["has_body"]), ("GET", helpers.BASE_PATH + "/studio/v1/runs", False))
        return parse_qs(url.query, keep_blank_values=True)

    def test_trace_id_alone_uses_default_page(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        self.assertEqual(self.client(server).runs.list(trace_id="trace-1"), PAGE)
        self.assertEqual(self.query(server), {"traceId": ["trace-1"], "limit": ["10"], "offset": ["0"]})

    def test_trace_id_with_status_is_encoded(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        self.client(server).runs.list(status="failed", trace_id="a b/c&d", limit=5)
        self.assertEqual(self.query(server), {"status": ["failed"], "traceId": ["a b/c&d"], "limit": ["5"], "offset": ["0"]})

    def test_256_characters_is_accepted(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        self.client(server).runs.list(trace_id="x" * 256)
        self.assertEqual(len(server.calls), 1)

    def test_length_counts_utf16_units_like_the_server(self):
        server = self.fixture([helpers.json_reply(PAGE)])
        client = self.client(server)
        client.runs.list(trace_id="\U0001F600" * 128)
        self.assertEqual(len(server.calls), 1)
        self.error(lambda: client.runs.list(trace_id="\U0001F600" * 256), "invalid_request")
        self.assertEqual(len(server.calls), 1)

    def test_bad_trace_id_fails_before_request(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        for options in ({"trace_id": ""}, {"trace_id": "x" * 257}, {"trace_id": 1}, {"trace_id": b"t"},
                        {"trace_id": ["a"]}, {"trace_id": "t", "thread_id": "th-1"}):
            self.error(lambda: client.runs.list(**options), "invalid_request")
        self.assertEqual(server.calls, [])


def new_suite():
    return unittest.TestSuite(TraceIdTests(name) for name in sorted(TraceIdTests.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
              "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
