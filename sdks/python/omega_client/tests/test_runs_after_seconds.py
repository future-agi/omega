"""The after_seconds run option, over deterministic loopback HTTP.

This is protocol simulation against the run routes, not a native-agent
acceptance test. No model or external API is used. Both the synchronous client
and its asyncio facade must send the same requests and refuse the same values
before any request.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest


HERE = Path(__file__).resolve().parent
# Explicit sibling import also works under python -I, without admitting cwd.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
sse_reply = _helpers.sse_reply
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult
BASE_PATH, RUN_BODY, END = _helpers.BASE_PATH, _helpers.RUN_BODY, _helpers.END

RUNS = BASE_PATH + "/studio/v1/runs"
ON_THREAD = BASE_PATH + "/studio/v1/threads/t%2F1/runs"
METHODS = ("create", "wait", "stream")
REFUSED = (True, False, 1.0, 0.0, 2.5, -1, -0.5, float("inf"), float("nan"), "5", b"5", [5], {"seconds": 5})


def responder(call):
    if call["method"] == "POST":
        status = "queued" if call["headers"].get("prefer") == "respond-async" else "succeeded"
        return json_reply(run_record("r1", status), 202 if status == "queued" else 200)
    return sse_reply(END)


class RunAfterSecondsContracts(_helpers.RemoteClientTests):
    def runs(self, server, asynchronous=False):
        client = self.client(server)
        if asynchronous:
            return importlib.import_module("omega_client.aio").AsyncClient(client).runs
        return client.runs

    def read_stream(self, stream):
        if hasattr(stream, "__aiter__"):
            async def collect():
                async with stream:
                    return [part async for part in stream]
            return asyncio.run(collect())
        try:
            return list(stream)
        finally:
            stream.close()

    def call(self, runs, method, body, **options):
        if method == "create":
            result = runs.create(body, **options)
        elif method == "wait":
            result = runs.wait(body, thread_id="t/1", **options)
        else:
            result = runs.stream(body, reconnect_delay=0, idle_timeout=0.5, **options)
        if inspect.isawaitable(result):
            result = asyncio.run(result)
        if method == "stream":
            self.read_stream(result)
            return result.run
        return result

    def test_the_keyword_is_keyword_only_and_the_same_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        facade = importlib.import_module("omega_client.aio").AsyncClient(client).runs
        for name in METHODS:
            with self.subTest(method=name):
                parameter = inspect.signature(getattr(client.runs, name)).parameters["after_seconds"]
                self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
                self.assertIsNone(parameter.default)
                self.assertEqual(inspect.signature(getattr(facade, name)), inspect.signature(getattr(client.runs, name)))
        self.assertEqual(server.calls, [])

    def test_the_keyword_reaches_the_body_as_after_seconds_on_create_wait_and_stream(self):
        for asynchronous in (False, True):
            with self.subTest(asynchronous=asynchronous):
                body = {**RUN_BODY, "metadata": {"note": "Hello café"}}
                given = json.loads(json.dumps(body))
                server = self.fixture(responder=responder)
                runs = self.runs(server, asynchronous)
                self.assertEqual(self.call(runs, "create", body, after_seconds=30)["status"], "queued")
                self.assertEqual(self.call(runs, "wait", body, after_seconds=30)["status"], "succeeded")
                self.assertEqual(self.call(runs, "stream", body, after_seconds=30)["id"], "r1")
                sent = {**given, "afterSeconds": 30}
                self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
                    ("POST", RUNS, sent),
                    ("POST", ON_THREAD, sent),
                    ("POST", RUNS, sent),
                    ("GET", RUNS + "/r1/stream", None)])
                self.assertEqual([call["headers"].get("prefer") for call in server.calls],
                                 ["respond-async", "respond-early", "respond-async", None])
                for call in server.calls[:3]:
                    self.assertIs(type(call["body"]["afterSeconds"]), int)
                # The caller's body is never changed.
                self.assertEqual(body, given)
                self.assertNotIn("afterSeconds", body)

    def test_zero_is_sent_as_zero_and_means_start_now(self):
        for asynchronous in (False, True):
            for method in METHODS:
                with self.subTest(asynchronous=asynchronous, method=method):
                    server = self.fixture(responder=responder)
                    self.call(self.runs(server, asynchronous), method, RUN_BODY, after_seconds=0)
                    self.assertEqual(server.calls[0]["body"], {**RUN_BODY, "afterSeconds": 0})
                    self.assertIs(type(server.calls[0]["body"]["afterSeconds"]), int)

    def test_none_sends_the_body_as_given(self):
        held = {**RUN_BODY, "afterSeconds": 5}
        for asynchronous in (False, True):
            with self.subTest(asynchronous=asynchronous):
                server = self.fixture(responder=responder)
                runs = self.runs(server, asynchronous)
                self.call(runs, "create", RUN_BODY, after_seconds=None)
                self.call(runs, "wait", held)
                self.call(runs, "stream", held, after_seconds=None)
                self.assertEqual([call["body"] for call in server.calls], [RUN_BODY, held, held, None])

    def test_the_keyword_combines_with_the_other_run_options(self):
        server = self.fixture(responder=responder)
        self.runs(server).create(RUN_BODY, thread_id="t/1", idempotency_key="k1", multitask_strategy="enqueue",
                                 interrupt_before=["review"], after_seconds=60)
        self.assertEqual(server.calls[0]["path"], ON_THREAD)
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "k1")
        self.assertEqual(server.calls[0]["body"], {**RUN_BODY, "multitaskStrategy": "enqueue",
                                                   "breakpoints": {"before": ["review"]}, "afterSeconds": 60})

    def test_anything_but_a_whole_number_of_seconds_from_zero_is_refused_before_any_request(self):
        for asynchronous in (False, True):
            for method in METHODS:
                for value in REFUSED:
                    with self.subTest(asynchronous=asynchronous, method=method, value=value):
                        server = self.fixture(responder=responder)
                        runs = self.runs(server, asynchronous)
                        with self.assertRaises(ValueError) as raised:
                            self.call(runs, method, RUN_BODY, after_seconds=value)
                        self.assertIn("after_seconds", str(raised.exception))
                        self.assertEqual(server.calls, [])

    def test_the_keyword_and_the_body_field_together_are_refused_before_any_request(self):
        for asynchronous in (False, True):
            for method in METHODS:
                for in_body, keyword in ((5, 5), (5, 0), (None, 5), ("5", 5)):
                    with self.subTest(asynchronous=asynchronous, method=method, in_body=in_body, keyword=keyword):
                        server = self.fixture(responder=responder)
                        runs = self.runs(server, asynchronous)
                        with self.assertRaises(ValueError) as raised:
                            self.call(runs, method, {**RUN_BODY, "afterSeconds": in_body}, after_seconds=keyword)
                        self.assertIn("afterSeconds", str(raised.exception))
                        self.assertIn("after_seconds", str(raised.exception))
                        self.assertEqual(server.calls, [])

    def test_a_body_that_is_not_an_object_is_refused_with_the_keyword(self):
        server = self.fixture(responder=responder)
        with self.assertRaises(ValueError):
            self.runs(server).create(["not", "an", "object"], after_seconds=5)
        self.assertEqual(server.calls, [])

    def test_join_stream_has_no_after_seconds_keyword(self):
        server = self.fixture()
        self.assertNotIn("after_seconds", inspect.signature(self.client(server).runs.join_stream).parameters)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(RunAfterSecondsContracts(name) for name in sorted(RunAfterSecondsContracts.__dict__)
                              if name.startswith("test_"))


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
