"""Run breakpoint controls and LangGraph names over deterministic loopback HTTP.

This is protocol simulation against the deployment routes, not a native-agent
acceptance test. No model or external API is used. Both the synchronous client
and its asyncio facade must send the same requests and preserve refusals.
"""

import argparse
import asyncio
import copy
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import typing
import unittest


HERE = Path(__file__).resolve().parent
# Explicit sibling import also works under python -I, without admitting cwd.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
sse_reply = _helpers.sse_reply
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult
BASE_PATH, END = _helpers.BASE_PATH, _helpers.END

RUN_ID = "r/1 ?#é"
RUN_PATH = BASE_PATH + "/studio/v1/runs/r%2F1%20%3F%23%C3%A9"
BREAKPOINT_PATH = RUN_PATH + "/breakpoints"
INVALID_NODES = ("", "review", b"review", ("review",), {"review"}, {}, 0, False,
                 [""], [1], [False], [None], [["review"]], ["review", ""])


def breakpoint_record(before=None, after=None, live=True):
    return {"runId": RUN_ID, "breakpoints": {"before": before or [], "after": after or []}, "live": live}


class BreakpointContracts(_helpers.RemoteClientTests):
    def runs(self, client, asynchronous):
        if asynchronous:
            return importlib.import_module("omega_client.aio").AsyncClient(client).runs
        return client.runs

    def call(self, runs, name, *args, **kwargs):
        result = getattr(runs, name)(*args, **kwargs)
        return asyncio.run(result) if inspect.isawaitable(result) else result

    def drain(self, result):
        """A stream starts its run on the first read; read it so a server refusal raises here."""
        if hasattr(result, "run") or hasattr(result, "__aiter__") or hasattr(result, "last_event_id"):
            self.read_stream(result)
        return result

    def read_stream(self, stream):
        self.addCleanup(stream.close)
        if hasattr(stream, "__aiter__"):
            async def collect():
                async with stream:
                    return [part async for part in stream]
            return asyncio.run(collect())
        try:
            return list(stream)
        finally:
            stream.close()

    def assert_headers(self, call, client, *, body=False, background=False, key=None, stream=False, early=False):
        headers = call["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + client._token)
        self.assertEqual(headers.get("accept"), "text/event-stream" if stream else "application/json")
        self.assertEqual(headers.get("content-type"), "application/json" if body else None)
        self.assertEqual(headers.get("prefer"), "respond-async" if background else "respond-early" if early else None)
        self.assertEqual(headers.get("idempotency-key"), key)

    def test_signatures_and_typed_results_match_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        types = importlib.import_module("omega_client.types")
        self.assertIn("RunBreakpoints", types.__all__)
        self.assertEqual(typing.get_type_hints(types.RunBreakpoints),
                         {"runId": str, "breakpoints": types.Breakpoints, "live": bool})
        self.assertEqual(types.RunBreakpoints.__required_keys__, {"runId", "breakpoints", "live"})
        self.assertEqual(typing.get_type_hints(types.RunRequest)["breakpoints"], types.Breakpoints)
        for asynchronous in (False, True):
            runs = self.runs(client, asynchronous)
            for name in ("get_breakpoints", "set_breakpoints", "create", "wait", "stream"):
                method = getattr(runs, name)
                self.assertEqual(inspect.iscoroutinefunction(method), asynchronous and name != "stream")
                self.assertEqual(inspect.signature(method), inspect.signature(getattr(client.runs, name)))
                parameters = inspect.signature(method).parameters
                if name == "get_breakpoints":
                    self.assertEqual(list(parameters), ["run_id"])
                elif name == "set_breakpoints":
                    self.assertEqual(list(parameters), ["run_id", "before", "after"])
                keywords = () if name == "get_breakpoints" else (
                    ("before", "after") if name == "set_breakpoints" else ("interrupt_before", "interrupt_after"))
                for keyword in keywords:
                    self.assertIs(parameters[keyword].kind, inspect.Parameter.KEYWORD_ONLY)
                    self.assertIsNone(parameters[keyword].default)
            for name in ("get_breakpoints", "set_breakpoints"):
                self.assertEqual(typing.get_type_hints(getattr(client.runs, name))["return"], types.RunBreakpoints)
        self.assertEqual(server.calls, [])

    def test_get_reads_the_encoded_run_route_without_a_body(self):
        for asynchronous in (False, True):
            for live in (False, True):
                with self.subTest(asynchronous=asynchronous, live=live):
                    expected = breakpoint_record(["review"], ["summarize"], live)
                    server = self.fixture([json_reply(expected)])
                    client = self.client(server)
                    self.assertEqual(self.call(self.runs(client, asynchronous), "get_breakpoints", RUN_ID), expected)
                    self.assertEqual([(call["method"], call["path"], call["has_body"]) for call in server.calls],
                                     [("GET", BREAKPOINT_PATH, False)])
                    self.assert_headers(server.calls[0], client)

    def test_set_always_puts_both_sides_and_keeps_the_callers_lists(self):
        cases = ({}, {"before": None, "after": None}, {"before": [], "after": []},
                 {"before": ["review"]}, {"after": ["summarize"]},
                 {"before": ["review", "café/step"], "after": ["summarize"]})
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply(
                {"runId": RUN_ID, "breakpoints": call["body"], "live": True}))
            client = self.client(server)
            runs = self.runs(client, asynchronous)
            for options in cases:
                with self.subTest(asynchronous=asynchronous, options=options):
                    original = copy.deepcopy(options)
                    expected = {"before": options.get("before") or [], "after": options.get("after") or []}
                    self.assertEqual(self.call(runs, "set_breakpoints", RUN_ID, **options),
                                     {"runId": RUN_ID, "breakpoints": expected, "live": True})
                    call = server.calls[-1]
                    self.assertEqual((call["method"], call["path"], call["has_body"], call["body"]),
                                     ("PUT", BREAKPOINT_PATH, True, expected))
                    self.assert_headers(call, client, body=True)
                    self.assertEqual(options, original)
            self.assertEqual(len(server.calls), len(cases))

    def test_set_rejects_invalid_lists_before_any_request(self):
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply(breakpoint_record()))
            runs = self.runs(self.client(server), asynchronous)
            for side in ("before", "after"):
                for value in INVALID_NODES:
                    with self.subTest(asynchronous=asynchronous, side=side, value=value):
                        with self.assertRaises(ValueError):
                            self.call(runs, "set_breakpoints", RUN_ID, **{side: value})
                        self.assertEqual(server.calls, [])

    def test_start_names_map_only_the_given_sides_without_mutating_the_body(self):
        cases = [
            ({}, {}, {}),
            ({}, {"interrupt_before": None, "interrupt_after": None}, {}),
            ({}, {"interrupt_before": ["review"]}, {"before": ["review"]}),
            ({}, {"interrupt_after": ["summarize"]}, {"after": ["summarize"]}),
            ({}, {"interrupt_before": [], "interrupt_after": []}, {"before": [], "after": []}),
            ({}, {"interrupt_before": ["review"], "interrupt_after": ["summarize"]},
             {"before": ["review"], "after": ["summarize"]}),
            ({"breakpoints": {"before": ["review"]}}, {}, {"before": ["review"]}),
            ({"breakpoints": {"before": []}}, {"interrupt_before": None}, {"before": []}),
            ({"breakpoints": {"after": ["summarize"]}}, {"interrupt_before": ["review"]},
             {"before": ["review"], "after": ["summarize"]}),
            ({"breakpoints": {"before": ["review"]}}, {"interrupt_after": []},
             {"before": ["review"], "after": []}),
        ]
        started = {**run_record(RUN_ID), "status": "paused"}
        for asynchronous in (False, True):
            for name in ("create", "wait", "stream"):
                for thread_id in (None, "t/1"):
                    server = self.fixture(responder=lambda call: sse_reply(END) if "/stream" in call["path"]
                                          else json_reply(started))
                    client = self.client(server)
                    runs = self.runs(client, asynchronous)
                    for extra, keywords, breakpoints in cases:
                        with self.subTest(asynchronous=asynchronous, method=name, thread=thread_id, keywords=keywords,
                                          extra=extra):
                            body = {"input": {"text": "Hello"}, "entry": "echo", "metadata": {"source": "example"},
                                    **copy.deepcopy(extra)}
                            original, original_keywords = copy.deepcopy(body), copy.deepcopy(keywords)
                            expected = {**original, "multitaskStrategy": "enqueue", "webhook": "https://receiver.example/hook",
                                        "webhookContext": {"team": "ops"}}
                            if breakpoints or "breakpoints" in body:
                                expected["breakpoints"] = breakpoints
                            options = {"stream_mode": ["updates", "values"], "subgraphs": False, "last_event_id": "7",
                                       "max_reconnects": 0, "reconnect_delay": 0, "idle_timeout": 0.5} if name == "stream" else {}
                            count = len(server.calls)
                            result = self.call(runs, name, body, thread_id=thread_id, idempotency_key="breakpoint-start",
                                               multitask_strategy="enqueue", webhook="https://receiver.example/hook",
                                               webhook_context={"team": "ops"}, **keywords, **options)
                            if name == "stream":
                                self.assertEqual(self.read_stream(result)[-1]["event"], "studio.end")
                                self.assertEqual(result.run, started)
                            else:
                                self.assertEqual(result, started)
                            sent = server.calls[count:]
                            self.assertEqual(len(sent), 2 if name == "stream" else 1)
                            path = BASE_PATH + ("/studio/v1/runs" if thread_id is None else "/studio/v1/threads/t%2F1/runs")
                            self.assertEqual((sent[0]["method"], sent[0]["path"], sent[0]["body"]), ("POST", path, expected))
                            self.assert_headers(sent[0], client, body=True, background=name != "wait", key="breakpoint-start", early=name == "wait")
                            if name == "stream":
                                self.assertEqual((sent[1]["method"], sent[1]["path"], sent[1]["has_body"]),
                                                 ("GET", RUN_PATH + "/stream?streamMode=updates,values&subgraphs=false", False))
                                self.assert_headers(sent[1], client, stream=True)
                                self.assertEqual(sent[1]["headers"].get("last-event-id"), "7")
                            self.assertEqual(body, original)
                            self.assertEqual(keywords, original_keywords)

    def test_wait_still_joins_a_queued_or_running_run(self):
        finished = {**run_record(RUN_ID), "status": "paused"}
        for asynchronous in (False, True):
            for status in ("queued", "running"):
                with self.subTest(asynchronous=asynchronous, status=status):
                    server = self.fixture([json_reply({**finished, "status": status}), json_reply(finished)])
                    client = self.client(server)
                    result = self.call(self.runs(client, asynchronous), "wait", {"input": "Hello"},
                                       interrupt_before=["review"])
                    self.assertEqual(result, finished)
                    self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                                     [("POST", BASE_PATH + "/studio/v1/runs"), ("GET", RUN_PATH + "/join")])
                    self.assertEqual(server.calls[0]["body"], {"input": "Hello", "breakpoints": {"before": ["review"]}})
                    self.assert_headers(server.calls[0], client, body=True, early=True)
                    self.assert_headers(server.calls[1], client, early=True)

    def test_start_rejects_duplicate_sides_even_when_empty_or_none(self):
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply(run_record(RUN_ID)))
            runs = self.runs(self.client(server), asynchronous)
            for name in ("create", "wait", "stream"):
                for side in ("before", "after"):
                    for existing in ([], ["review"], None):
                        for given in ([], ["review"]):
                            with self.subTest(asynchronous=asynchronous, method=name, side=side,
                                              existing=existing, given=given):
                                body = {"input": "Hello", "breakpoints": {side: existing}}
                                original = copy.deepcopy(body)
                                with self.assertRaises(ValueError):
                                    self.call(runs, name, body, **{"interrupt_" + side: given})
                                self.assertEqual(body, original)
                                self.assertEqual(server.calls, [])

    def test_start_rejects_invalid_keyword_lists_before_any_request(self):
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply(run_record(RUN_ID)))
            runs = self.runs(self.client(server), asynchronous)
            for name in ("create", "wait", "stream"):
                for side in ("before", "after"):
                    for value in INVALID_NODES:
                        with self.subTest(asynchronous=asynchronous, method=name, side=side, value=value):
                            with self.assertRaises(ValueError):
                                self.call(runs, name, {"input": "Hello"}, **{"interrupt_" + side: value})
                            self.assertEqual(server.calls, [])

    def test_start_does_not_overwrite_a_non_object_breakpoints_body(self):
        for asynchronous in (False, True):
            server = self.fixture(responder=lambda call: json_reply(run_record(RUN_ID)))
            runs = self.runs(self.client(server), asynchronous)
            for name in ("create", "wait", "stream"):
                for body in (None, [], {"input": "Hello", "breakpoints": None},
                             {"input": "Hello", "breakpoints": []}, {"input": "Hello", "breakpoints": "review"}):
                    with self.subTest(asynchronous=asynchronous, method=name, body=body):
                        original = copy.deepcopy(body)
                        with self.assertRaises(ValueError):
                            self.call(runs, name, body, interrupt_before=["review"])
                        self.assertEqual(body, original)
                        self.assertEqual(server.calls, [])

    def test_server_refusals_keep_status_and_code_without_retries(self):
        operations = {
            "get_breakpoints": (RUN_ID,),
            "set_breakpoints": (RUN_ID,),
            "create": ({"input": "Hello"},),
            "wait": ({"input": "Hello"},),
            "stream": ({"input": "Hello"},),
        }
        refusals = [(400, "invalid_request"), (404, "run_not_found"), (409, "run_ended"),
                    (422, "breakpoint_before_entry"), (422, "breakpoint_after_terminal"),
                    (422, "breakpoint_unknown_node"), (503, "temporarily_unavailable")]
        for asynchronous in (False, True):
            for name, args in operations.items():
                for status, code in refusals:
                    with self.subTest(asynchronous=asynchronous, method=name, status=status, code=code):
                        server = self.fixture([json_reply({"error": {"code": code, "message": "Breakpoint refused.",
                                                                     "details": {"nodeId": "review"}}}, status),
                                               json_reply(breakpoint_record())])
                        runs = self.runs(self.client(server), asynchronous)
                        options = {} if name == "get_breakpoints" else (
                            {"before": ["review"]} if name == "set_breakpoints" else {"interrupt_before": ["review"]})
                        error = self.error(lambda: self.drain(self.call(runs, name, *args, **options)), code, status)
                        self.assertEqual(str(error), "Breakpoint refused.")
                        self.assertEqual(error.details, {"nodeId": "review"})
                        self.assertEqual(len(server.calls), 1)

    def test_transport_failures_and_unstructured_503_are_not_retried(self):
        for asynchronous in (False, True):
            for name in ("get_breakpoints", "set_breakpoints", "create", "wait", "stream"):
                for failure in ("http", "disconnect", "truncated_body"):
                    with self.subTest(asynchronous=asynchronous, method=name, failure=failure):
                        reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                                 "truncated_body": Reply(200, b'{"runId":', declared_length=100)}[failure]
                        server = self.fixture([reply, json_reply(breakpoint_record())])
                        runs = self.runs(self.client(server), asynchronous)
                        args = (RUN_ID,) if name.endswith("breakpoints") else ({"input": "Hello"},)
                        options = {} if name == "get_breakpoints" else (
                            {"after": []} if name == "set_breakpoints" else {"interrupt_after": []})
                        self.error(lambda: self.drain(self.call(runs, name, *args, **options)),
                                   "http_503" if failure == "http" else "network_error",
                                   503 if failure == "http" else None)
                        self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(BreakpointContracts(name) for name in sorted(BreakpointContracts.__dict__)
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
