"""Cancellation after rollback, over deterministic loopback HTTP."""

import argparse
import asyncio
import json
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers
from omega_client.aio import AsyncClient

RUN_ID = "r/1"
PATH = helpers.BASE_PATH + "/studio/v1/runs/r%2F1"
CANCELLED = helpers.run_record(RUN_ID, "cancelled", extra={"checkpoint": "c1"})
MISSING = {"error": {"code": "run_not_found", "message": "Run not found.", "details": {"runId": RUN_ID}}}


class RollbackWait(helpers.RemoteClientTests):
    def assert_requests(self, server, *requests):
        self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                         [(method, PATH + suffix) for method, suffix in requests])

    def rollback(self, asynchronous):
        server = self.fixture([helpers.json_reply(CANCELLED), helpers.json_reply(MISSING, 404)])
        client = self.client(server)
        if asynchronous:
            result = asyncio.run(AsyncClient(client).runs.cancel(RUN_ID, action="rollback", wait=True))
        else:
            result = client.runs.cancel(RUN_ID, action="rollback", wait=True)
        self.assertEqual(result, CANCELLED)
        self.assert_requests(server, ("POST", "/cancel?action=rollback"))

    def test_sync_rollback_returns_cancel_without_joining(self):
        self.rollback(False)

    def test_async_rollback_returns_cancel_without_joining(self):
        self.rollback(True)

    def test_refused_rollback_preserves_the_post_error(self):
        server = self.fixture([helpers.json_reply(MISSING, 404)])
        client = self.client(server)
        error = self.error(lambda: client.runs.cancel(RUN_ID, action="rollback", wait=True), "run_not_found", 404)
        self.assertEqual(error.details, MISSING["error"]["details"])
        self.assert_requests(server, ("POST", "/cancel?action=rollback"))

    def test_interrupt_with_wait_returns_the_joined_response(self):
        joined = {**CANCELLED, "extra": {"checkpoint": "c2"}}
        server = self.fixture([helpers.json_reply(CANCELLED), helpers.json_reply(joined)])
        self.assertEqual(self.client(server).runs.cancel(RUN_ID, action="interrupt", wait=True), joined)
        self.assert_requests(server, ("POST", "/cancel"), ("GET", "/join"))


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(RollbackWait(name) for name in sorted(RollbackWait.__dict__) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(load_tests(None, None, None))
    if args.report:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(), "cases": result.cases,
                  "counts": {s: sum(case["status"] == s for case in result.cases) for s in ("PASS", "FAIL", "ERROR", "SKIP")}}
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
