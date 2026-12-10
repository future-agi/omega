"""The webhook and webhook_context run options, over deterministic loopback HTTP.

This is protocol simulation against the run routes, not a native-agent
acceptance test. No webhook is delivered, and no model or external API is used.
"""

import argparse
import importlib.util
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
Reply = _helpers.Reply
json_reply = _helpers.json_reply
sse_reply = _helpers.sse_reply
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult
BASE_PATH, RUN_BODY, END = _helpers.BASE_PATH, _helpers.RUN_BODY, _helpers.END

ENDPOINT = "whep_01HZY3M7Q8V5K2N4P6R8T0W9XA"
ADDRESS = "https://hooks.example.com/runs/done?team=ops"
CONTEXT = {"ticket": "T-1", "note": "Hello café", "attempt": 2, "score": 0.5, "urgent": True, "owner": None}
RUNS = BASE_PATH + "/studio/v1/runs"
ON_THREAD = BASE_PATH + "/studio/v1/threads/t%2F1/runs"
METHODS = ("create", "wait", "stream")


def responder(call):
    if call["method"] == "POST":
        status = "running" if call["headers"].get("prefer") == "respond-async" else "succeeded"
        return json_reply(run_record("r1", status), 202 if status == "running" else 200)
    return sse_reply(END)


def refusal(status, code, message, details=None):
    error = {"code": code, "message": message, **({} if details is None else {"details": details})}
    return json_reply({"error": error}, status)


class RunWebhookContracts(_helpers.RemoteClientTests):
    def runs(self, server):
        return self.client(server).runs

    def stream(self, runs, body, **options):
        stream = runs.stream(body, reconnect_delay=0, idle_timeout=0.5, **options)
        self.addCleanup(stream.close)
        list(stream)
        return stream

    def call(self, runs, method, body, **options):
        return {"create": lambda: runs.create(body, **options),
                "wait": lambda: runs.wait(body, thread_id="t/1", **options),
                "stream": lambda: list(runs.stream(body, reconnect_delay=0, idle_timeout=0.5, **options))}[method]

    def refused(self, operation, field, value):
        error = self.error(operation, "invalid_request")
        self.masked(error)
        self.assertIn(field, str(error))
        # The refusal names the field and never repeats the value.
        if isinstance(value, str) and len(value) > 8:
            self.assertNotIn(value, str(error))
        for text in ("hooks.example.com", "whep_0", "marker"):
            self.assertNotIn(text, str(error))
        return error

    def test_webhook_and_context_reach_the_body_of_create_wait_and_stream(self):
        for webhook in (ENDPOINT, ADDRESS):
            with self.subTest(webhook=webhook):
                body = {**RUN_BODY, "metadata": {"note": "Hello café"}, "multitaskStrategy": "enqueue"}
                given = json.loads(json.dumps(body))
                server = self.fixture(responder=responder)
                runs = self.runs(server)
                self.assertEqual(runs.create(body, webhook=webhook, webhook_context=CONTEXT)["status"], "running")
                self.assertEqual(runs.create(body, thread_id="t/1", idempotency_key="k1", webhook=webhook,
                                             webhook_context=CONTEXT)["status"], "running")
                self.assertEqual(runs.wait(body, thread_id="t/1", webhook=webhook,
                                           webhook_context=CONTEXT)["status"], "succeeded")
                stream = self.stream(runs, body, thread_id="t/1", stream_mode="values", webhook=webhook,
                                     webhook_context=CONTEXT)
                self.assertEqual(stream.run["id"], "r1")
                sent = {**given, "webhook": webhook, "webhookContext": CONTEXT}
                self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
                    ("POST", RUNS, sent),
                    ("POST", ON_THREAD, sent),
                    ("POST", ON_THREAD, sent),
                    ("POST", ON_THREAD, sent),
                    ("GET", RUNS + "/r1/stream?streamMode=values", None)])
                self.assertEqual([call["headers"].get("prefer") for call in server.calls],
                                 ["respond-async", "respond-async", "respond-early", "respond-async", None])
                self.assertEqual(server.calls[1]["headers"].get("idempotency-key"), "k1")
                # JSON types survive as given: a boolean stays a boolean, an integer stays an integer.
                for call in server.calls[:4]:
                    self.assertIs(call["body"]["webhookContext"]["urgent"], True)
                    self.assertIs(type(call["body"]["webhookContext"]["attempt"]), int)
                    self.assertIs(type(call["body"]["webhookContext"]["score"]), float)
                # The caller's body and context are never changed.
                self.assertEqual(body, given)
                self.assertNotIn("webhook", body)
                self.assertNotIn("webhookContext", body)
                self.assertEqual(CONTEXT, {"ticket": "T-1", "note": "Hello café", "attempt": 2, "score": 0.5,
                                           "urgent": True, "owner": None})

    def test_each_option_may_be_given_alone(self):
        server = self.fixture(responder=responder)
        runs = self.runs(server)
        runs.create(RUN_BODY, webhook=ADDRESS)
        runs.wait(RUN_BODY, webhook_context={"ticket": "T-1"})
        self.stream(runs, RUN_BODY, webhook=ENDPOINT)
        self.stream(runs, RUN_BODY, webhook_context={})
        self.assertEqual([call["body"] for call in server.calls], [
            {**RUN_BODY, "webhook": ADDRESS},
            {**RUN_BODY, "webhookContext": {"ticket": "T-1"}},
            {**RUN_BODY, "webhook": ENDPOINT}, None,
            {**RUN_BODY, "webhookContext": {}}, None])

    def test_the_options_combine_with_multitask_strategy(self):
        server = self.fixture(responder=responder)
        runs = self.runs(server)
        runs.create(RUN_BODY, multitask_strategy="rollback", webhook=ADDRESS, webhook_context={"ticket": "T-1"})
        self.assertEqual(server.calls[0]["body"], {**RUN_BODY, "multitaskStrategy": "rollback", "webhook": ADDRESS,
                                                   "webhookContext": {"ticket": "T-1"}})

    def test_none_sends_the_body_as_given(self):
        server = self.fixture(responder=responder)
        runs = self.runs(server)
        held = {**RUN_BODY, "webhook": ENDPOINT, "webhookContext": {"ticket": "T-1"}}
        runs.create(RUN_BODY, webhook=None, webhook_context=None)
        runs.wait(held, webhook=None, webhook_context=None)
        self.stream(runs, held, webhook=None, webhook_context=None)
        self.assertEqual([call["body"] for call in server.calls], [RUN_BODY, held, held, None])

    def test_leaving_the_options_out_changes_nothing(self):
        server = self.fixture(responder=responder)
        runs = self.runs(server)
        held = {**RUN_BODY, "webhook": None, "webhookContext": {"ticket": "T-1"}}
        runs.create(RUN_BODY)
        runs.create(held, thread_id="t/1")
        runs.wait(RUN_BODY)
        runs.wait(held, thread_id="t/1")
        self.stream(runs, held, stream_mode=["values", "updates"])
        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
            ("POST", RUNS, RUN_BODY),
            ("POST", ON_THREAD, held),
            ("POST", RUNS, RUN_BODY),
            ("POST", ON_THREAD, held),
            ("POST", RUNS, held),
            ("GET", RUNS + "/r1/stream?streamMode=values,updates", None)])
        self.assertEqual([call["headers"].get("prefer") for call in server.calls],
                         ["respond-async", "respond-async", "respond-early", "respond-early", "respond-async", None])

    def test_a_body_that_sets_the_same_field_is_refused_before_any_request(self):
        cases = [("webhook", "webhook", ENDPOINT, {"webhook": ENDPOINT}),
                 ("webhook", "webhook", None, {"webhook": ENDPOINT}),
                 ("webhook", "webhook", ADDRESS, {"webhook": ENDPOINT}),
                 ("webhookContext", "webhook_context", {"ticket": "T-1"}, {"webhook_context": {"ticket": "T-1"}}),
                 ("webhookContext", "webhook_context", None, {"webhook_context": {"ticket": "T-1"}}),
                 ("webhookContext", "webhook_context", {"ticket": "T-2"}, {"webhook": ENDPOINT, "webhook_context": {"ticket": "T-1"}})]
        for field, keyword, held, options in cases:
            for method in METHODS:
                with self.subTest(field=field, held=held, options=sorted(options), method=method):
                    body = {**RUN_BODY, field: held}
                    given = json.loads(json.dumps(body))
                    server = self.fixture(responder=responder)
                    error = self.error(self.call(self.runs(server), method, body, **options), "invalid_request")
                    self.assertIn(field, str(error))
                    self.assertIn(keyword, str(error))
                    self.assertNotIn("hooks.example.com", str(error))
                    self.assertNotIn("T-1", str(error))
                    self.assertEqual(server.calls, [])
                    self.assertEqual(body, given)

    def test_a_body_with_the_other_field_is_no_conflict(self):
        server = self.fixture(responder=responder)
        runs = self.runs(server)
        runs.create({**RUN_BODY, "webhookContext": {"ticket": "T-1"}}, webhook=ADDRESS)
        runs.create({**RUN_BODY, "webhook": ENDPOINT}, webhook_context={"ticket": "T-2"})
        self.assertEqual([call["body"] for call in server.calls], [
            {**RUN_BODY, "webhookContext": {"ticket": "T-1"}, "webhook": ADDRESS},
            {**RUN_BODY, "webhook": ENDPOINT, "webhookContext": {"ticket": "T-2"}}])

    def test_a_body_that_is_not_an_object_is_refused_with_the_options(self):
        for body in (None, "marker-body", ["entry"]):
            for method in METHODS:
                with self.subTest(body=body, method=method):
                    server = self.fixture(responder=responder)
                    self.error(self.call(self.runs(server), method, body, webhook=ADDRESS), "invalid_request")
                    self.assertEqual(server.calls, [])

    def test_an_invalid_webhook_is_refused_before_any_request(self):
        values = ["", "marker", "http://hooks.example.com/done", "HTTPS://hooks.example.com/done", "https://",
                  "ftp://hooks.example.com/done", "//hooks.example.com/done",
                  "https://hooks.example.com/a b", "https://hooks.example.com/a\tb", "https://hooks.example.com/a　b",
                  "https://hooks.example.com/done\n", "https://user:marker@hooks.example.com/done",
                  "https://hooks.example.com/done#marker", "https://hooks.example.com/\ud800",
                  "https://hooks.example.com/" + "a" * (2048 - 26 + 1),
                  "whep_", "whep_01hzy3m7q8v5k2n4p6r8t0w9xa", "whep_01HZY3M7Q8V5K2N4P6R8T0W9X",
                  "whep_01HZY3M7Q8V5K2N4P6R8T0W9XAB", "whep_01HZY3M7Q8V5K2N4P6R8T0W9XI",
                  "whep_01HZY3M7Q8V5K2N4P6R8T0W9XU", ENDPOINT + "\n", " " + ENDPOINT,
                  1, True, b"https://hooks.example.com/done", [ADDRESS], {"url": ADDRESS}]
        for value in values:
            for method in METHODS:
                with self.subTest(value=value, method=method):
                    server = self.fixture(responder=responder)
                    self.refused(self.call(self.runs(server), method, RUN_BODY, webhook=value), "webhook", value)
                    self.assertEqual(server.calls, [])

    def test_webhook_addresses_at_the_limits_are_sent(self):
        longest = "https://hooks.example.com/" + "a" * (2048 - 26)
        self.assertEqual(len(longest), 2048)
        accepted = [longest, "https://h", "https://hooks.example.com:8443/done?x=1&y=%20", "https://hooks.example.com/café"]
        server = self.fixture(responder=responder)
        runs = self.runs(server)
        for value in accepted:
            runs.create(RUN_BODY, webhook=value)
        self.assertEqual([call["body"]["webhook"] for call in server.calls], accepted)

    def test_an_invalid_webhook_context_is_refused_before_any_request(self):
        many = {f"k{index}": index for index in range(17)}
        values = [[], (), "ticket=T-1", 1, True, [("ticket", "T-1")],
                  {"bad key": "x"}, {"": 1}, {"k" * 65: 1}, {"ok\n": 1}, {"marker/x": 1}, {"é": 1}, {1: "x"},
                  {("a",): "x"}, many,
                  {"k": "x" * 257}, {"k": "\ud800"}, {"k": float("nan")}, {"k": float("inf")}, {"k": float("-inf")},
                  {"k": [1]}, {"k": {"a": 1}}, {"k": b"marker"}, {"k": object()}]
        for value in values:
            for method in METHODS:
                with self.subTest(value=repr(value)[:40], method=method):
                    server = self.fixture(responder=responder)
                    self.refused(self.call(self.runs(server), method, RUN_BODY, webhook_context=value),
                                 "webhook_context", value)
                    self.assertEqual(server.calls, [])

    def test_contexts_at_the_limits_are_sent_and_the_size_is_judged_by_the_server(self):
        sixteen = {f"k{index}": index for index in range(16)}
        edges = {"k" * 64: "é" * 256, "A-Z_a.z-0": False, "n": -1.5e300, "z": 0}
        # Over 1024 bytes, but every key and value is valid: the server judges the size.
        large = {f"k{index}": "x" * 256 for index in range(5)}
        server = self.fixture([json_reply(run_record("r1", "running"), 202)] * 3 + [
            refusal(400, "invalid_run", "webhookContext must be an object of at most 16 keys and 1024 bytes; each "
                    "value is text of at most 256 characters, a number, true, false or null.", {"field": "webhookContext"})])
        runs = self.runs(server)
        runs.create(RUN_BODY, webhook_context=sixteen)
        runs.create(RUN_BODY, webhook_context=edges)
        runs.create(RUN_BODY, webhook_context={})
        error = self.error(lambda: runs.create(RUN_BODY, webhook_context=large), "invalid_run", 400)
        self.assertEqual(error.details, {"field": "webhookContext"})
        self.assertEqual([call["body"]["webhookContext"] for call in server.calls], [sixteen, edges, {}, large])

    def test_server_refusals_raise_remote_agent_error(self):
        unavailable = ("Run webhooks are not available on this deployment. They are delivered by Future AGI: deploy "
                       "this agent on Future AGI to use them, or send the run again with \"webhook\": null.")
        for method in METHODS:
            with self.subTest(method=method):
                server = self.fixture([refusal(400, "webhook_unavailable", unavailable)])
                error = self.error(self.call(self.runs(server), method, RUN_BODY, webhook=ADDRESS), "webhook_unavailable", 400)
                self.masked(error)
                self.assertEqual(str(error), unavailable)
                self.assertEqual(len(server.calls), 1)

    def test_runs_with_a_webhook_are_never_automatically_retried(self):
        for method in METHODS:
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(method=method, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(run_record("r1", "running"), 202), sse_reply(END)])
                    operation = self.call(self.runs(server), method, RUN_BODY, webhook=ENDPOINT, webhook_context=CONTEXT)
                    self.error(operation, "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)
                    self.assertEqual(server.calls[0]["method"], "POST")


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(RunWebhookContracts(name) for name in sorted(RunWebhookContracts.__dict__)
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
