"""runs.list takes one status or a sequence of statuses, checked before any request."""

import argparse
import asyncio
import importlib
import json
import sys
import typing
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers

PAGE = {"runs": [], "total": 0, "nextOffset": None}
RUNS_PATH = helpers.BASE_PATH + "/studio/v1/runs"
THREAD_PATH = helpers.BASE_PATH + "/studio/v1/threads/t%201/runs"
STATUSES = ("succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued")


class MultiStatusTests(helpers.RemoteClientTests):
    def read(self, call, path=RUNS_PATH):
        url = urlsplit(call["path"])
        self.assertEqual((call["method"], url.path, call["has_body"]), ("GET", path, False))
        return parse_qs(url.query, keep_blank_values=True)

    def test_several_statuses_are_one_comma_separated_value_in_order(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        self.assertEqual(client.runs.list(status=["failed", "succeeded"]), PAGE)
        client.runs.list(status=("queued", "running", "paused"), limit=5, offset=2)
        self.assertEqual(self.read(server.calls[0]), {"status": ["failed,succeeded"], "limit": ["10"], "offset": ["0"]})
        self.assertEqual(self.read(server.calls[1]), {"status": ["queued,running,paused"], "limit": ["5"], "offset": ["2"]})

    def test_every_known_status_at_once(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        self.client(server).runs.list(status=list(STATUSES))
        self.assertEqual(self.read(server.calls[0])["status"], [",".join(STATUSES)])

    def test_thread_scope_and_trace_id(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        client.runs.list(thread_id="t 1", status=["failed", "cancelled"])
        client.runs.list(status=["failed", "cancelled"], trace_id="trace-1")
        self.assertEqual(self.read(server.calls[0], THREAD_PATH), {"status": ["failed,cancelled"], "limit": ["10"], "offset": ["0"]})
        self.assertEqual(self.read(server.calls[1]),
                         {"status": ["failed,cancelled"], "traceId": ["trace-1"], "limit": ["10"], "offset": ["0"]})

    def test_one_member_sequence_matches_the_single_status(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        client.runs.list(status=["failed"])
        client.runs.list(status="failed")
        self.assertEqual([call["path"] for call in server.calls], [RUNS_PATH + "?status=failed&limit=10&offset=0"] * 2)

    def test_single_status_is_byte_identical_on_the_wire(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        client.runs.list(status="queued")
        client.runs.list(thread_id="t 1", status="succeeded", limit=3, offset=1)
        self.assertEqual([call["path"] for call in server.calls],
                         [RUNS_PATH + "?status=queued&limit=10&offset=0", THREAD_PATH + "?status=succeeded&limit=3&offset=1"])

    def test_refusals_happen_before_any_request(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        bad = ([], (), [1], ["failed", 1], [None], ["failed", None], [b"failed"], [["failed"]], b"failed", bytearray(b"failed"),
               ["failed", "failed"], ("succeeded", "failed", "succeeded"),
               ["unknown"], ["failed", "timeout"], ["Failed"], ["failed "], [""], ["failed,succeeded"], "failed,succeeded",
               {"failed"}, frozenset({"failed"}), {"failed": True}, iter(["failed"]), (status for status in ["failed"]))
        for scope in ({}, {"thread_id": "t 1"}):
            for status in bad:
                with self.subTest(scope=scope, status=status):
                    self.error(lambda: client.runs.list(**scope, status=status), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_caller_sequence_is_not_changed(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        statuses = ["cancelled", "failed"]
        self.client(server).runs.list(status=statuses)
        self.assertEqual(statuses, ["cancelled", "failed"])

    def test_async_facade_takes_the_sequence(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(client)
        self.assertEqual(asyncio.run(asynchronous.runs.list(status=["failed", "succeeded"])), PAGE)
        self.assertEqual(self.read(server.calls[0])["status"], ["failed,succeeded"])

    def test_status_annotation_names_one_status_or_a_sequence(self):
        types = importlib.import_module("omega_client.types")
        client_module = importlib.import_module("omega_client")
        hint = typing.get_type_hints(client_module._Runs.list)["status"]
        members = typing.get_args(hint)
        self.assertIn(types.RunStatus, members)
        self.assertIn(typing.Sequence[types.RunStatus], members)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(MultiStatusTests(name) for name in MultiStatusTests.__dict__ if name.startswith("test_"))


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
