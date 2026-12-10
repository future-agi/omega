"""The shared header rule on the generic request(), over deterministic loopback HTTP.

The rule on request(): last-event-id and the framing names are refused, an authorization that differs
from the token is refused, and the other names are allowed. A refused name is shown lower-cased and cut. These are protocol simulations, not native-agent or hosted acceptance tests.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import typing
import unittest


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult

SECRET = "value-that-must-not-be-echoed"
FRAMING = ["host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "upgrade", "expect",
           "proxy-authorization", "proxy-connection"]
ALLOWED = {"idempotency-key": "k1", "accept": "text/plain", "content-type": "application/merge-patch+json",
           "accept-encoding": "identity", "origin": "https://a.example", "cookie": "a=b", "prefer": "respond-async",
           "x-extra": "1", "traceparent": "00-aa-bb-01"}


class HeaderRuleContracts(_helpers.RemoteClientTests):
    def test_last_event_id_and_framing_names_are_refused_before_any_request(self):
        for name in ["last-event-id", *FRAMING]:
            for spelled in (name, name.upper()):
                with self.subTest(header=spelled):
                    server = self.fixture(responder=lambda call: json_reply({"ok": True}))
                    client = self.client(server)
                    error = self.error(lambda: client.request("POST", "/studio/v1/custom", {}, {spelled: SECRET}), "invalid_request")
                    self.assertNotIn(SECRET, str(error))
                    self.assertEqual(server.calls, [])

    def test_an_authorization_that_differs_from_the_token_is_refused_and_the_same_one_is_sent_once(self):
        server = self.fixture(responder=lambda call: json_reply({"ok": True}))
        client = self.client(server)
        error = self.error(lambda: client.request("GET", "/studio/v1/custom", headers={"Authorization": "Bearer " + SECRET}), "invalid_request")
        self.assertNotIn(SECRET, str(error))
        self.assertEqual(server.calls, [])
        self.assertEqual(client.request("GET", "/studio/v1/custom", headers={"Authorization": "Bearer " + client._token}), {"ok": True})
        self.assertEqual(server.calls[0]["headers"].get("authorization"), "Bearer " + client._token)

    def test_other_names_are_allowed_and_the_calls_value_wins(self):
        server = self.fixture(responder=lambda call: json_reply({"ok": True}))
        client = self.client(server)
        client.request("POST", "/studio/v1/custom", {"a": 1}, ALLOWED)
        headers = server.calls[0]["headers"]
        for name, value in ALLOWED.items():
            self.assertEqual(headers.get(name), value, name)

    def refusal(self, headers):
        server = self.fixture(responder=lambda call: json_reply({"ok": True}))
        client = self.client(server)
        error = self.error(lambda: client.request("GET", "/studio/v1/custom", headers=headers), "invalid_request")
        self.assertEqual(server.calls, [])
        return str(error)

    def test_a_refusal_for_a_name_given_twice_names_the_lower_cased_header(self):
        message = self.refusal({"X-Trace-Id": SECRET + "-a", "x-trace-id": SECRET + "-b"})
        self.assertIn("x-trace-id", message)
        self.assertNotIn(SECRET, message)

    def test_a_refusal_for_a_value_with_an_invalid_character_names_the_lower_cased_header(self):
        message = self.refusal({"X-Trace-Id": SECRET + "\n"})
        self.assertIn("x-trace-id", message)
        self.assertNotIn(SECRET, message)

    def test_a_refusal_for_a_value_that_is_not_a_string_names_the_lower_cased_header(self):
        message = self.refusal({"X-Trace-Id": SECRET.encode()})
        self.assertIn("x-trace-id", message)
        self.assertNotIn(SECRET, message)

    def test_a_refusal_for_an_invalid_name_says_which_name(self):
        message = self.refusal({"bad name": "1"})
        self.assertIn("bad name", message)

    def test_a_refusal_for_an_invalid_name_names_it_lower_cased(self):
        message = self.refusal({"Bad Name": "1"})
        self.assertIn("bad name", message)
        self.assertNotIn("Bad Name", message)

    def test_a_refusal_for_a_very_long_invalid_name_cuts_the_name(self):
        message = self.refusal({"Bad Name" + "X" * 500: "1"})
        self.assertIn("bad name", message)
        self.assertLess(len(message), 400)
        self.assertNotIn("x" * 100, message)

    def test_a_none_value_leaves_the_header_out(self):
        server = self.fixture(responder=lambda call: json_reply({"ok": True}))
        client = self.client(server)
        client.request("GET", "/studio/v1/custom", headers={"x-a": None})
        self.assertNotIn("x-a", server.calls[0]["headers"])

    def test_a_request_without_a_body_has_no_content_type(self):
        server = self.fixture(responder=lambda call: json_reply({"ok": True}))
        client = self.client(server)
        client.request("DELETE", "/studio/v1/custom")
        self.assertNotIn("content-type", server.calls[0]["headers"])


def new_suite():
    # Do not run inherited contracts a second time under discovery or script invocation.
    return unittest.TestSuite(HeaderRuleContracts(name) for name in sorted(HeaderRuleContracts.__dict__)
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
