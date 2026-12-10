"""store.put_item(ttl=...) in minutes, as the LangGraph SDK names it, over deterministic loopback HTTP.

The client converts minutes to the server's whole-second ttlSeconds and refuses
values the server cannot hold before any request. Protocol simulation only; no
model or external API is used.
"""

import argparse
import importlib.util
import inspect
import json
import math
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
BASE_PATH = _helpers.BASE_PATH

ITEMS = "/studio/v1/store/items"
NS = ["people", "reader"]
KEY = "preference"
VALUE = {"color": "blue"}
ITEM = {"namespace": NS, "key": KEY, "value": VALUE, "expiresAt": 1_000_000,
        "created_at": "1970-01-01T00:00:01.000Z", "updated_at": "1970-01-01T00:00:01.000Z"}


class StoreTtlMinutesContracts(_helpers.RemoteClientTests):
    def put_body(self, server):
        self.assertEqual(len(server.calls), 1)
        call = server.calls[0]
        self.assertEqual((call["method"], call["path"], call["has_body"]), ("PUT", BASE_PATH + ITEMS, True))
        return call["body"]

    def test_ttl_is_a_keyword_only_option_defaulting_to_none(self):
        store = self.client(self.fixture()).store
        parameters = inspect.signature(store.put_item).parameters
        self.assertIn("ttl", parameters)
        self.assertIs(parameters["ttl"].default, None)
        self.assertIs(parameters["ttl"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIs(parameters["ttl_seconds"].kind, inspect.Parameter.KEYWORD_ONLY)

    def test_ttl_minutes_become_whole_ttl_seconds(self):
        for minutes, seconds in ((1, 60), (0.5, 30), (2.5, 150), (1 / 60, 1), (60, 3600), (0.1, 6), (525600, 31_536_000), (1.0, 60),
                                (2.05, 123), (4.1, 246), (8.3, 498), (31 / 60, 31)):
            with self.subTest(minutes=minutes):
                server = self.fixture(responder=lambda _call: json_reply(ITEM))
                self.assertEqual(self.client(server).store.put_item(NS, KEY, VALUE, ttl=minutes), ITEM)
                body = self.put_body(server)
                self.assertEqual(body, {"namespace": NS, "key": KEY, "value": VALUE, "ttlSeconds": seconds})
                self.assertIs(type(body["ttlSeconds"]), int)

    def test_ttl_goes_with_index(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        self.client(server).store.put_item(NS, KEY, VALUE, index=["color"], ttl=2)
        self.assertEqual(self.put_body(server), {"namespace": NS, "key": KEY, "value": VALUE, "ttlSeconds": 120, "index": ["color"]})

    def test_ttl_none_sends_no_ttl(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        self.client(server).store.put_item(NS, KEY, VALUE, ttl=None)
        self.assertEqual(self.put_body(server), {"namespace": NS, "key": KEY, "value": VALUE})

    def test_ttl_seconds_is_unchanged(self):
        for seconds in (1, 60, 31_536_000):
            with self.subTest(seconds=seconds):
                server = self.fixture(responder=lambda _call: json_reply(ITEM))
                self.client(server).store.put_item(NS, KEY, VALUE, ttl_seconds=seconds)
                self.assertEqual(self.put_body(server), {"namespace": NS, "key": KEY, "value": VALUE, "ttlSeconds": seconds})

    def test_invalid_ttl_is_refused_before_any_request(self):
        refused = (0, -1, -0.5, 0.0, math.nan, math.inf, -math.inf, 525600.5, 525601, 10 ** 9,
                   0.001, 1 / 120, 1 / 7, 0.21, True, False, "1", b"1", [], {}, 1j)
        for minutes in refused:
            with self.subTest(minutes=minutes):
                server = self.fixture(responder=lambda _call: json_reply(ITEM))
                store = self.client(server).store
                error = self.error(lambda: store.put_item(NS, KEY, VALUE, ttl=minutes), "invalid_request")
                self.assertIsNone(error.details)
                self.assertIn("ttl", str(error))
                self.masked(error)
                self.assertEqual(server.calls, [])

    def test_ttl_and_ttl_seconds_together_are_refused_before_any_request(self):
        for minutes, seconds in ((1, 60), (1, 30), (0.5, 30)):
            with self.subTest(minutes=minutes, seconds=seconds):
                server = self.fixture(responder=lambda _call: json_reply(ITEM))
                store = self.client(server).store
                error = self.error(lambda: store.put_item(NS, KEY, VALUE, ttl=minutes, ttl_seconds=seconds), "invalid_request")
                self.assertIn("ttl_seconds", str(error))
                self.assertEqual(server.calls, [])

    def test_server_refusal_keeps_status_code_and_details(self):
        details = {"field": "ttlSeconds"}
        server = self.fixture([json_reply({"error": {"code": "invalid_request", "message": "Bad TTL.", "details": details}}, 400)])
        store = self.client(server).store
        error = self.error(lambda: store.put_item(NS, KEY, VALUE, ttl=1), "invalid_request", 400)
        self.assertEqual(error.details, details)
        self.assertEqual(len(server.calls), 1)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(StoreTtlMinutesContracts(name) for name in sorted(StoreTtlMinutesContracts.__dict__)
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
