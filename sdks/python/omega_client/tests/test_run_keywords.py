"""The if_not_exists, on_disconnect and durability run keywords, over deterministic loopback HTTP.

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
# Each keyword, the body field it is sent as, and its allowed values.
KEYWORDS = (("if_not_exists", "ifNotExists", ("create", "reject")),
            ("on_disconnect", "onDisconnect", ("cancel", "continue")),
            ("durability", "durability", ("sync", "exit")))
REFUSED = ("", "CREATE", "Create", " sync", "yes", True, False, 0, 1, 1.5, b"create", ["create"], {"value": "create"})


def responder(call):
    if call["method"] == "POST":
        status = "queued" if call["headers"].get("prefer") == "respond-async" else "succeeded"
        return json_reply(run_record("r1", status), 202 if status == "queued" else 200)
    return sse_reply(END)


class RunKeywordContracts(_helpers.RemoteClientTests):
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
            result = runs.wait(body, **options)
        else:
            result = runs.stream(body, reconnect_delay=0, idle_timeout=0.5, **options)
        if inspect.isawaitable(result):
            result = asyncio.run(result)
        if method == "stream":
            self.read_stream(result)
            return result.run
        return result

    def test_the_keywords_are_keyword_only_and_the_same_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        facade = importlib.import_module("omega_client.aio").AsyncClient(client).runs
        for name in METHODS:
            for keyword, _field, _values in KEYWORDS:
                with self.subTest(method=name, keyword=keyword):
                    parameter = inspect.signature(getattr(client.runs, name)).parameters[keyword]
                    self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
                    self.assertIsNone(parameter.default)
            self.assertEqual(inspect.signature(getattr(facade, name)), inspect.signature(getattr(client.runs, name)))
        self.assertEqual(server.calls, [])

    def test_each_allowed_value_reaches_the_body_as_its_camel_case_field(self):
        for asynchronous in (False, True):
            for keyword, field, values in KEYWORDS:
                for value in values:
                    with self.subTest(asynchronous=asynchronous, keyword=keyword, value=value):
                        body = {**RUN_BODY, "metadata": {"note": "Hello café"}}
                        given = json.loads(json.dumps(body))
                        server = self.fixture(responder=responder)
                        runs = self.runs(server, asynchronous)
                        for method in METHODS:
                            self.call(runs, method, body, thread_id="t/1", **{keyword: value})
                        sent = {**given, field: value}
                        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
                            ("POST", ON_THREAD, sent),
                            ("POST", ON_THREAD, sent),
                            ("POST", ON_THREAD, sent),
                            ("GET", RUNS + "/r1/stream", None)])
                        self.assertEqual([call["headers"].get("prefer") for call in server.calls],
                                         ["respond-async", "respond-early", "respond-async", None])
                        # The caller's body is not changed.
                        self.assertEqual(body, given)

    def test_the_three_combine_with_the_other_run_options(self):
        server = self.fixture(responder=responder)
        self.runs(server).create(RUN_BODY, thread_id="t/1", idempotency_key="k1", multitask_strategy="enqueue",
                                 interrupt_before=["review"], after_seconds=60, if_not_exists="create",
                                 on_disconnect="continue", durability="exit")
        self.assertEqual(server.calls[0]["path"], ON_THREAD)
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "k1")
        self.assertEqual(server.calls[0]["body"], {**RUN_BODY, "multitaskStrategy": "enqueue",
                                                   "breakpoints": {"before": ["review"]}, "afterSeconds": 60,
                                                   "ifNotExists": "create", "onDisconnect": "continue",
                                                   "durability": "exit"})

    def test_on_disconnect_and_durability_are_sent_on_a_stateless_run(self):
        for asynchronous in (False, True):
            for method in METHODS:
                with self.subTest(asynchronous=asynchronous, method=method):
                    server = self.fixture(responder=responder)
                    self.call(self.runs(server, asynchronous), method, RUN_BODY, on_disconnect="cancel", durability="sync")
                    self.assertEqual(server.calls[0]["path"], RUNS)
                    self.assertEqual(server.calls[0]["body"], {**RUN_BODY, "onDisconnect": "cancel", "durability": "sync"})

    def test_none_sends_the_body_as_given(self):
        held = {**RUN_BODY, "ifNotExists": "create", "onDisconnect": "cancel", "durability": "exit"}
        for asynchronous in (False, True):
            for method in METHODS:
                with self.subTest(asynchronous=asynchronous, method=method):
                    server = self.fixture(responder=responder)
                    runs = self.runs(server, asynchronous)
                    self.call(runs, method, RUN_BODY, if_not_exists=None, on_disconnect=None, durability=None)
                    self.call(runs, method, held, thread_id="t/1")
                    self.assertEqual([call["body"] for call in server.calls if call["method"] == "POST"], [RUN_BODY, held])

    def test_a_value_that_is_not_allowed_is_refused_before_any_request(self):
        for asynchronous in (False, True):
            for method in METHODS:
                for keyword, _field, values in KEYWORDS:
                    others = [value for _k, _f, allowed in KEYWORDS if allowed != values for value in allowed]
                    for value in (*REFUSED, *others):
                        with self.subTest(asynchronous=asynchronous, method=method, keyword=keyword, value=value):
                            server = self.fixture(responder=responder)
                            runs = self.runs(server, asynchronous)
                            with self.assertRaises(self.error_type) as raised:
                                self.call(runs, method, RUN_BODY, thread_id="t/1", **{keyword: value})
                            self.assertEqual(raised.exception.code, "invalid_request")
                            self.assertIn(f"{keyword} is {values[0]} or {values[1]}", str(raised.exception))
                            self.assertEqual(server.calls, [])

    def test_the_keyword_and_the_body_field_together_are_refused_before_any_request(self):
        for asynchronous in (False, True):
            for method in METHODS:
                for keyword, field, values in KEYWORDS:
                    for in_body in (values[0], values[1], None):
                        with self.subTest(asynchronous=asynchronous, method=method, keyword=keyword, in_body=in_body):
                            server = self.fixture(responder=responder)
                            runs = self.runs(server, asynchronous)
                            with self.assertRaises(self.error_type) as raised:
                                self.call(runs, method, {**RUN_BODY, field: in_body}, thread_id="t/1", **{keyword: values[0]})
                            self.assertEqual(raised.exception.code, "invalid_request")
                            self.assertIn(f"Set {field} in the body or as {keyword}, not both", str(raised.exception))
                            self.assertEqual(server.calls, [])

    def test_if_not_exists_without_a_thread_id_is_refused_before_any_request(self):
        for asynchronous in (False, True):
            for method in METHODS:
                for value in ("create", "reject"):
                    for thread_id in (None, ""):
                        with self.subTest(asynchronous=asynchronous, method=method, value=value, thread_id=thread_id):
                            server = self.fixture(responder=responder)
                            runs = self.runs(server, asynchronous)
                            with self.assertRaises(self.error_type) as raised:
                                self.call(runs, method, RUN_BODY, thread_id=thread_id, if_not_exists=value)
                            self.assertEqual(raised.exception.code, "invalid_request")
                            self.assertIn("if_not_exists needs a thread id (thread_id=)", str(raised.exception))
                            self.assertEqual(server.calls, [])

    def test_a_body_that_is_not_an_object_is_refused_with_a_keyword(self):
        for keyword, _field, values in KEYWORDS:
            with self.subTest(keyword=keyword):
                server = self.fixture(responder=responder)
                with self.assertRaises(self.error_type):
                    self.runs(server).create(["not", "an", "object"], thread_id="t/1", **{keyword: values[0]})
                self.assertEqual(server.calls, [])

    def test_a_command_resume_refuses_each_keyword_before_any_request(self):
        for asynchronous in (False, True):
            for method in METHODS:
                for keyword, _field, values in KEYWORDS:
                    with self.subTest(asynchronous=asynchronous, method=method, keyword=keyword):
                        server = self.fixture(responder=responder)
                        runs = self.runs(server, asynchronous)
                        with self.assertRaises(self.error_type) as raised:
                            self.call(runs, method, None, thread_id="t/1", command={"resume": "pro"}, **{keyword: values[0]})
                        self.assertEqual(raised.exception.code, "invalid_request")
                        self.assertIn("these run fields do not apply: " + keyword, str(raised.exception))
                        self.assertEqual(server.calls, [])

    def test_create_batch_refuses_if_not_exists_on_any_item_before_any_request(self):
        for asynchronous in (False, True):
            for value in ("create", "reject", None):
                with self.subTest(asynchronous=asynchronous, value=value):
                    server = self.fixture(responder=responder)
                    runs = self.runs(server, asynchronous)
                    with self.assertRaises(ValueError) as raised:
                        result = runs.create_batch([dict(RUN_BODY), {**RUN_BODY, "ifNotExists": value}])
                        if inspect.isawaitable(result):
                            asyncio.run(result)
                    self.assertIn("without thread fields", str(raised.exception))
                    self.assertEqual(server.calls, [])

    def test_join_stream_has_none_of_the_keywords(self):
        server = self.fixture()
        parameters = inspect.signature(self.client(server).runs.join_stream).parameters
        for keyword, _field, _values in KEYWORDS:
            self.assertNotIn(keyword, parameters)


def new_suite():
    # Load only this module's contracts, not the inherited ones, also when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(RunKeywordContracts(name) for name in sorted(RunKeywordContracts.__dict__)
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
