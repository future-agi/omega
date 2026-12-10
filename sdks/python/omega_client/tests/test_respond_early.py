"""The respond-early opt-in of a run start that waits for its run.

A waiting start (runs.wait, runs.rerun and the chat writes without background) sends
`Prefer: respond-early`: the server answers 200 as soon as the run has its id and the body
is the run as it ended, or the error document {"status": ..., "error": {...}} when the run
cannot be answered after the head. The client raises the same RemoteAgentError for that
document as for the status it stands for. A background start sends respond-async, as before.
Protocol simulation only; no model or external API is used.
"""

import argparse
import asyncio
import importlib
import importlib.util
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
json_reply, run_record, TOKEN = _helpers.json_reply, _helpers.run_record, _helpers.TOKEN

FAILURES = (
    {"status": 503, "error": {"code": "worker_exited", "message": "The worker stopped; the run is interrupted.", "details": {"pid": 7, "reason": "close"}}},
    {"status": 500, "error": {"code": "run_failed", "message": "disk full"}},
)

STARTS = (
    ("runs.wait", lambda client: client.runs.wait({"input": "hi"})),
    ("runs.wait on a thread", lambda client: client.runs.wait({"input": "hi"}, thread_id="t1")),
    ("runs.rerun", lambda client: client.runs.rerun("r0")),
    ("threads.chat.send", lambda client: client.threads.chat.send("t1", "hi")),
    ("threads.chat.edit", lambda client: client.threads.chat.edit("t1", "turn1", "hi")),
    ("threads.chat.retry", lambda client: client.threads.chat.retry("t1", "r0")),
)


def described(error):
    return (type(error).__name__, error.status, error.code, str(error), error.details)


class RespondEarly(_helpers.RemoteClientTests):
    def raised(self, operation):
        try:
            operation()
        except Exception as error:  # classified by the assertion below
            self.assertIsInstance(error, self.error_type, f"the call raised {error!r}, not a RemoteAgentError")
            return error
        self.fail("the call raised nothing")

    def test_each_start_that_waits_sends_prefer_respond_early(self):
        for label, start in STARTS:
            with self.subTest(start=label):
                server = self.fixture([json_reply(run_record(threadId="t1"))])
                start(self.client(server))
                self.assertEqual((server.calls[0]["method"], server.calls[0]["headers"].get("prefer")), ("POST", "respond-early"))

    def test_a_background_start_sends_respond_async_a_join_sends_respond_early_and_a_plain_cancel_sends_no_prefer(self):
        running = run_record(status="running", threadId="t1")
        server = self.fixture([json_reply(running, 202), json_reply(running, 202), json_reply(running, 202), json_reply(running), json_reply(running)])
        client = self.client(server)
        client.runs.create({"input": "hi"})
        client.runs.rerun("r0", background=True)
        client.threads.chat.send("t1", "hi", background=True)
        client.runs.join("r1")
        client.runs.cancel("r1")
        self.assertEqual([call["headers"].get("prefer") for call in server.calls], ["respond-async", "respond-async", "respond-async", "respond-early", None])

    def test_the_join_of_a_cancel_that_waits_sends_respond_early_too(self):
        running = run_record(status="running", threadId="t1")
        server = self.fixture([json_reply(running), json_reply(run_record(status="succeeded", threadId="t1"))])
        self.client(server).runs.cancel("r1", wait=True)
        self.assertEqual([(call["method"], call["headers"].get("prefer")) for call in server.calls], [("POST", None), ("GET", "respond-early")])

    def test_a_join_whose_200_body_is_the_failure_document_raises_the_error_the_status_stands_for(self):
        for document in FAILURES:
            with self.subTest(status=document["status"]):
                direct = self.raised(lambda: self.client(self.fixture([json_reply({"error": document["error"]}, document["status"])])).runs.join("r1"))
                early = self.raised(lambda: self.client(self.fixture([json_reply(document, 200)])).runs.join("r1"))
                self.assertEqual(described(early), described(direct))
                self.assertEqual(early.status, document["status"])

    def test_a_200_error_document_raises_the_same_error_as_the_status_it_stands_for(self):
        for document in FAILURES:
            for label, start in STARTS:
                with self.subTest(start=label, status=document["status"]):
                    direct = self.raised(lambda: start(self.client(self.fixture([json_reply({"error": document["error"]}, document["status"])]))))
                    early = self.raised(lambda: start(self.client(self.fixture([json_reply(document, 200, **{"Content-Location": "/studio/v1/runs/r1"})]))))
                    self.assertEqual(described(early), described(direct))
                    self.assertEqual(early.status, document["status"])

    def test_a_run_view_under_the_200_is_the_run_also_a_failed_one(self):
        failed = run_record(status="failed", threadId="t1")
        server = self.fixture([json_reply(failed, 200, **{"Content-Location": "/studio/v1/runs/r1"})])
        self.assertEqual(self.client(server).runs.wait({"input": "hi"}, thread_id="t1"), failed)

    def test_on_run_created_is_called_from_the_head_and_a_failure_document_after_it_still_raises(self):
        server = self.fixture([json_reply(FAILURES[0], 200, **{"Content-Location": "/studio/v1/runs/r1", "Studio-Thread-Id": "t1"})])
        created = []
        error = self.raised(lambda: self.client(server).runs.wait({"input": "hi"}, thread_id="t1", on_run_created=created.append))
        self.assertEqual(created, [{"run_id": "r1", "thread_id": "t1"}])
        self.assertEqual((error.status, error.code), (503, "worker_exited"))

    def test_a_request_that_did_not_ask_for_an_early_head_reads_an_error_shaped_200_as_data(self):
        server = self.fixture([json_reply(FAILURES[1])])
        self.assertEqual(self.client(server).request("GET", "/studio/v1/runs/r1"), FAILURES[1])

    def test_the_asyncio_client_raises_the_same_error(self):
        aio = importlib.import_module("omega_client.aio")
        document = FAILURES[0]
        direct = self.raised(lambda: asyncio.run(aio.async_connect(self.fixture([json_reply({"error": document["error"]}, 503)]).url, TOKEN, timeout=0.5).runs.wait({"input": "hi"})))
        server = self.fixture([json_reply(document)])
        early = self.raised(lambda: asyncio.run(aio.async_connect(server.url, TOKEN, timeout=0.5).runs.wait({"input": "hi"})))
        self.assertEqual(described(early), described(direct))
        self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-early")


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(RespondEarly(name) for name in sorted(RespondEarly.__dict__) if name.startswith("test_"))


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
