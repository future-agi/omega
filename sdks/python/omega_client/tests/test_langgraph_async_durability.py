"""LangGraph's durability="async" on a run and checkpoint_during on a cron, sent the way langgraph-sdk sends them.

The server takes "async": a LangGraph bridge entry saves checkpoints in the background, any other entry saves them as
"sync". LangGraph pairs checkpoint_during=True with "async" and False with "exit". Protocol simulation over
deterministic loopback HTTP, not a native-agent acceptance test. No model or external API is used.
"""

import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
from urllib.parse import urlsplit
import unittest


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, sse_reply, frame, run_record, JsonResult = (_helpers.json_reply, _helpers.sse_reply, _helpers.frame,
                                                       _helpers.run_record, _helpers.JsonResult)
BASE = _helpers.BASE_PATH + "/studio/v1"
NOT_FOUND = {"error": {"code": "not_found", "message": "No such assistant."}}
CRON = {"id": "cron_1", "schedule": "@daily", "timezone": "UTC", "entry": "greet", "threadId": None, "paused": False}
ASSISTANT = {"id": "asst/1", "entryId": "greet", "name": "Greeter", "versions": [], "activeVersion": 1}
END = frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"})


def responder(call):
    path = urlsplit(call["path"]).path
    if call["method"] == "GET" and path == BASE + "/presets/agent":
        return json_reply(NOT_FOUND, 404)
    if call["method"] == "GET" and path.startswith(BASE + "/presets/"):
        return json_reply(ASSISTANT)
    if call["method"] == "GET" and path.endswith("/stream"):
        return sse_reply(END)
    if call["method"] == "POST" and path.endswith("/crons"):
        return json_reply(CRON, 201)
    if call["method"] == "POST":
        queued = call["headers"].get("prefer") == "respond-async"
        return json_reply(run_record("r1", "queued" if queued else "succeeded", output={"answer": 42}), 202 if queued else 200)
    return json_reply(run_record("r1", "succeeded", output={"answer": 42}, threadId="t1"))


class AsyncDurability(_helpers.RemoteClientTests):
    def started(self, method, asynchronous=False, **keywords):
        """The body of the one run start a LangGraph-form call sends."""
        server = self.fixture(responder=responder)
        client = self.client(server)
        runs = importlib.import_module("omega_client.aio").AsyncClient(client).runs if asynchronous else client.runs
        if method == "stream":
            stream = runs.stream("t1", "agent", input={}, reconnect_delay=0, idle_timeout=0.5, **keywords)
            if asynchronous:
                async def collect():
                    async with stream:
                        return [part async for part in stream]
                asyncio.run(collect())
            else:
                self.addCleanup(stream.close)
                list(stream)
        else:
            result = getattr(runs, method)("t1", "agent", input={}, **keywords)
            if asyncio.iscoroutine(result):
                asyncio.run(result)
        starts = [call for call in server.calls if call["method"] == "POST" and urlsplit(call["path"]).path.endswith("/runs")]
        self.assertEqual(len(starts), 1)
        return starts[0]["body"]

    def native(self, method, **keywords):
        """The body of the one run start a native-form call sends."""
        server = self.fixture(responder=responder)
        runs = self.client(server).runs
        body = {"entry": "echo", "input": "x"}
        if method == "stream":
            stream = runs.stream(body, thread_id="t1", reconnect_delay=0, idle_timeout=0.5, **keywords)
            self.addCleanup(stream.close)
            list(stream)
        else:
            getattr(runs, method)(body, thread_id="t1", **keywords)
        starts = [call for call in server.calls if call["method"] == "POST"]
        self.assertEqual(len(starts), 1)
        return starts[0]["body"]

    def cron(self, thread, **keywords):
        """The body of the one cron create a keyword call sends after the assistant lookup."""
        server = self.fixture(responder=responder)
        crons = self.client(server).crons
        if thread:
            crons.create_for_thread("thr/1", "asst/1", schedule="@daily", **keywords)
        else:
            crons.create("asst/1", schedule="@daily", **keywords)
        posts = [call for call in server.calls if call["method"] == "POST"]
        self.assertEqual(len(posts), 1)
        return posts[0]["body"]

    def test_runs_create_durability_async_is_sent_as_async(self):
        for method in ("create", "wait", "stream"):
            for asynchronous in (False, True):
                with self.subTest(method=method, asynchronous=asynchronous):
                    self.assertEqual(self.started(method, asynchronous, durability="async")["durability"], "async")

    def test_native_form_durability_async_is_sent_as_async(self):
        for method in ("create", "wait", "stream"):
            with self.subTest(method=method):
                self.assertEqual(self.native(method, durability="async")["durability"], "async")

    def test_durability_sync_and_exit_are_sent_as_given(self):
        for method in ("create", "wait", "stream"):
            for value in ("sync", "exit"):
                with self.subTest(method=method, value=value):
                    self.assertEqual(self.started(method, durability=value)["durability"], value)
                    self.assertEqual(self.native(method, durability=value)["durability"], value)

    def test_a_call_without_durability_sends_no_durability_field(self):
        for method in ("create", "wait", "stream"):
            with self.subTest(method=method):
                self.assertNotIn("durability", self.started(method))
                self.assertNotIn("durability", self.native(method))

    def test_a_durability_outside_the_three_is_refused_before_any_request(self):
        server = self.fixture(responder=responder)
        with self.assertRaises(Exception) as caught:
            self.client(server).runs.create({"entry": "echo", "input": "x"}, thread_id="t1", durability="background")
        self.assertIn("durability", str(caught.exception))
        self.assertIn("async", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_a_cron_with_checkpoint_during_true_sends_durability_async(self):
        for thread in (False, True):
            with self.subTest(thread=thread):
                self.assertEqual(self.cron(thread, checkpoint_during=True)["durability"], "async")
                self.assertNotIn("checkpoint_during", self.cron(thread, checkpoint_during=True))

    def test_a_cron_with_checkpoint_during_false_sends_durability_exit(self):
        for thread in (False, True):
            with self.subTest(thread=thread):
                self.assertEqual(self.cron(thread, checkpoint_during=False)["durability"], "exit")

    def test_durability_async_beside_checkpoint_during_true_is_taken(self):
        for thread in (False, True):
            with self.subTest(thread=thread):
                self.assertEqual(self.cron(thread, durability="async", checkpoint_during=True)["durability"], "async")

    def test_durability_sync_with_checkpoint_during_true_is_refused_as_a_conflict(self):
        for thread in (False, True):
            for durability, during in (("sync", True), ("exit", True), ("async", False)):
                with self.subTest(thread=thread, durability=durability, during=during):
                    server = self.fixture(responder=responder)
                    crons = self.client(server).crons
                    with self.assertRaises(ValueError) as caught:
                        if thread:
                            crons.create_for_thread("thr/1", "asst/1", schedule="@daily", durability=durability,
                                                    checkpoint_during=during)
                        else:
                            crons.create("asst/1", schedule="@daily", durability=durability, checkpoint_during=during)
                    self.assertIn("conflicts with checkpoint_during", str(caught.exception))
                    self.assertEqual(server.calls, [])

    def test_durability_exit_without_checkpoint_during_is_sent_as_exit(self):
        for thread in (False, True):
            with self.subTest(thread=thread):
                self.assertEqual(self.cron(thread, durability="exit")["durability"], "exit")


def new_suite():
    return unittest.TestSuite(AsyncDurability(name) for name in sorted(AsyncDurability.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path (optional)")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    if args.report is not None:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {status: sum(case["status"] == status for case in result.cases)
                             for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
