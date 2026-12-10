"""crons.create, crons.create_for_thread and crons.update with LangGraph's enabled, checkpoint_during, stream_mode,
stream_subgraphs and stream_resumable, over deterministic loopback HTTP.

Wire decisions held here:
  enabled=False -> "paused": True, enabled=True -> "paused": False, omitted -> no "paused" (create and update).
  checkpoint_during -> "durability". LangGraph's client sends checkpoint_during as given (langgraph-sdk 0.4.14,
    _sync/cron.py:150, deprecated there in favour of durability, Literal["sync", "async", "exit"] in schema.py:108).
    The server accepts "async" (background checkpoints on LangGraph bridge entries, "sync" elsewhere), so True
    (checkpoints saved during the run) is sent as "async", matching LangGraph's mapping, and False as "exit".
  stream_mode -> "streamMode", always a list (a str becomes a one-item list); stream_subgraphs -> "streamSubgraphs";
    stream_resumable -> "streamResumable".
Refusals raise ValueError before any request. This is protocol simulation, not a native-agent acceptance test. No model
or external API is used.
"""

import argparse
import asyncio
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
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult

BASE = _helpers.BASE_PATH
CHECKPOINT_TRUE = "async"
VIEW = {"id": "cron_1", "schedule": "@daily", "timezone": "UTC", "entry": "greet", "threadId": None, "paused": False}
ASSISTANT = {"id": "asst/1", "entryId": "greet", "name": "Greeter", "versions": [], "activeVersion": 1}
BASE_BODY = {"schedule": "@daily", "input": None, "entry": "greet", "preset": {"id": "asst/1"}}


def answer(call):
    if call["method"] == "GET" and "/studio/v1/presets/" in call["path"]:
        return json_reply(ASSISTANT)
    return json_reply(VIEW, 200 if call["method"] == "PATCH" else 201)


class CronEnabledContracts(_helpers.RemoteClientTests):
    def accepted(self, call, *args, **keywords):
        """Runs a call that must be taken; a refusal is a failed assertion about the missing feature."""
        try:
            return call(*args, **keywords)
        except (ValueError, TypeError) as error:
            self.fail(f"the call was refused: {error}")

    def untyped(self, call, *args, **keywords):
        """Runs a call that must raise ValueError; an unknown keyword (TypeError) fails the assertion instead of erroring."""
        try:
            return call(*args, **keywords)
        except TypeError as error:
            self.fail(f"the keyword was not taken: {error}")

    def made(self, thread, **keywords):
        """The one create body sent after the assistant lookup."""
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        if thread:
            self.accepted(crons.create_for_thread, "thr/1", "asst/1", schedule="@daily", **keywords)
        else:
            self.accepted(crons.create, "asst/1", schedule="@daily", **keywords)
        self.assertEqual(len(server.calls), 2)
        call = server.calls[1]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["path"][len(BASE):], "/studio/v1/threads/thr%2F1/crons" if thread else "/studio/v1/crons")
        return call["body"]

    def refused(self, thread, expect=(), **keywords):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        with self.assertRaises(ValueError) as caught:
            if thread:
                crons.create_for_thread("thr/1", "asst/1", schedule="@daily", **keywords)
            else:
                crons.create("asst/1", schedule="@daily", **keywords)
        message = str(caught.exception)
        for word in expect:
            self.assertIn(word, message)
        self.assertNotIn("takes no", message)
        self.assertEqual(server.calls, [])

    def for_both(self, check):
        for thread in (False, True):
            with self.subTest(thread=thread):
                check(thread)

    def test_enabled_false_creates_the_cron_paused_and_true_running(self):
        def check(thread):
            self.assertEqual(self.made(thread, enabled=False), {**BASE_BODY, "paused": True})
            self.assertEqual(self.made(thread, enabled=True), {**BASE_BODY, "paused": False})
            self.assertNotIn("paused", self.made(thread))
            self.assertIs(self.made(thread, enabled=False)["paused"], True)
        self.for_both(check)

    def test_checkpoint_during_maps_to_durability(self):
        def check(thread):
            self.assertEqual(self.made(thread, checkpoint_during=True)["durability"], CHECKPOINT_TRUE)
            self.assertEqual(self.made(thread, checkpoint_during=False)["durability"], "exit")
            self.assertNotIn("checkpointDuring", self.made(thread, checkpoint_during=True))
            self.assertNotIn("checkpoint_during", self.made(thread, checkpoint_during=True))
        self.for_both(check)

    def test_durability_with_an_agreeing_checkpoint_during_is_sent_once(self):
        def check(thread):
            self.assertEqual(self.made(thread, durability="exit", checkpoint_during=False)["durability"], "exit")
            self.assertEqual(self.made(thread, durability=CHECKPOINT_TRUE, checkpoint_during=True)["durability"], CHECKPOINT_TRUE)
        self.for_both(check)

    def test_durability_with_a_conflicting_checkpoint_during_is_refused(self):
        def check(thread):
            self.refused(thread, ("durability", "checkpoint_during"), durability="exit", checkpoint_during=True)
            self.refused(thread, ("durability", "checkpoint_during"), durability="sync", checkpoint_during=True)
            self.refused(thread, ("durability", "checkpoint_during"), durability="sync", checkpoint_during=False)
            self.refused(thread, ("durability", "checkpoint_during"), durability="async", checkpoint_during=False)
        self.for_both(check)

    def test_stream_mode_is_sent_as_a_list(self):
        def check(thread):
            self.assertEqual(self.made(thread, stream_mode="values")["streamMode"], ["values"])
            self.assertEqual(self.made(thread, stream_mode=["values", "updates"])["streamMode"], ["values", "updates"])
            self.assertNotIn("stream_mode", self.made(thread, stream_mode="values"))
        self.for_both(check)

    def test_stream_subgraphs_and_stream_resumable_use_their_wire_names(self):
        def check(thread):
            body = self.made(thread, stream_subgraphs=False, stream_resumable=True)
            self.assertIs(body["streamSubgraphs"], False)
            self.assertIs(body["streamResumable"], True)
            body = self.made(thread, stream_subgraphs=True, stream_resumable=False)
            self.assertIs(body["streamSubgraphs"], True)
            self.assertIs(body["streamResumable"], False)
            self.assertNotIn("stream_subgraphs", body)
            self.assertNotIn("stream_resumable", body)
        self.for_both(check)

    def test_every_new_keyword_with_the_old_ones_in_one_create(self):
        def check(thread):
            self.assertEqual(self.made(
                thread, input={"name": "Ada"}, metadata={"team": "a"}, multitask_strategy="enqueue", timezone="Europe/Berlin",
                enabled=False, checkpoint_during=False, stream_mode=["values"], stream_subgraphs=False, stream_resumable=True), {
                "schedule": "@daily", "input": {"name": "Ada"}, "metadata": {"team": "a"}, "multitaskStrategy": "enqueue",
                "timezone": "Europe/Berlin", "paused": True, "durability": "exit", "streamMode": ["values"],
                "streamSubgraphs": False, "streamResumable": True, "entry": "greet", "preset": {"id": "asst/1"}})
        self.for_both(check)

    def test_wrong_values_are_refused_by_name_before_any_request(self):
        cases = [("enabled", "yes"), ("enabled", 1), ("enabled", 0),
                 ("checkpoint_during", "yes"), ("checkpoint_during", 1),
                 ("stream_subgraphs", "no"), ("stream_subgraphs", 1), ("stream_resumable", "true"), ("stream_resumable", 0),
                 ("stream_mode", 5), ("stream_mode", []), ("stream_mode", [1]), ("stream_mode", ["values", None]), ("stream_mode", {})]
        def check(thread):
            for name, value in cases:
                with self.subTest(name=name, value=value):
                    self.refused(thread, (name,), **{name: value})
        self.for_both(check)

    def test_enabled_with_paused_is_refused_naming_both(self):
        def check(thread):
            for enabled, paused in ((False, True), (True, True), (False, False)):
                self.refused(thread, ("enabled", "paused"), enabled=enabled, paused=paused)
        self.for_both(check)

    def test_the_new_keywords_with_a_value_that_cannot_be_sent_are_named(self):
        def check(thread):
            for name in ("config", "context", "interrupt_before", "interrupt_after", "end_time"):
                server = self.fixture(responder=answer)
                crons = self.client(server).crons
                with self.assertRaises(ValueError) as caught:
                    if thread:
                        crons.create_for_thread("thr/1", "asst/1", schedule="@daily", enabled=False, **{name: True})
                    else:
                        crons.create("asst/1", schedule="@daily", enabled=False, **{name: True})
                self.assertIn(name, str(caught.exception))
                self.assertEqual(server.calls, [])
        self.for_both(check)

    def test_the_body_form_passes_paused_and_the_stream_fields_through(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        body = {"schedule": "@daily", "input": "hi", "paused": True, "streamMode": ["values"], "streamSubgraphs": False,
                "streamResumable": True}
        crons.create(body)
        crons.create_for_thread("thr/1", body)
        self.assertEqual([call["body"] for call in server.calls], [body, body])

    def test_the_async_facade_takes_the_same_keywords(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        from omega_client.aio import AsyncClient
        asynchronous = AsyncClient(client)
        self.assertEqual(self.accepted(lambda: asyncio.run(asynchronous.crons.create("asst/1", schedule="@daily", enabled=False, stream_mode="values"))), VIEW)
        self.assertEqual(server.calls[1]["body"], {**BASE_BODY, "paused": True, "streamMode": ["values"]})

    def test_update_enabled_maps_to_paused(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        self.assertEqual(self.accepted(crons.update, "cron_1", enabled=False), VIEW)
        self.accepted(crons.update, "cron_1", enabled=True)
        self.accepted(crons.update, "cron_1", enabled=True, schedule="@hourly", metadata={"a": 1})
        self.assertEqual([(call["method"], call["path"][len(BASE):], call["body"]) for call in server.calls], [
            ("PATCH", "/studio/v1/crons/cron_1", {"paused": True}),
            ("PATCH", "/studio/v1/crons/cron_1", {"paused": False}),
            ("PATCH", "/studio/v1/crons/cron_1", {"paused": False, "schedule": "@hourly", "metadata": {"a": 1}})])
        self.assertIs(server.calls[0]["body"]["paused"], True)
        self.assertIs(server.calls[1]["body"]["paused"], False)

    def test_update_still_takes_paused_alone(self):
        server = self.fixture(responder=answer)
        self.client(server).crons.update("cron_1", paused=True)
        self.assertEqual(server.calls[0]["body"], {"paused": True})

    def test_update_refuses_a_non_boolean_enabled_or_enabled_with_paused_before_any_request(self):
        server = self.fixture(responder=answer)
        crons = self.client(server).crons
        for value in (0, 1, "true", [], {}):
            with self.subTest(enabled=value):
                with self.assertRaises(ValueError) as caught:
                    self.untyped(crons.update, "cron_1", enabled=value)
                self.assertIn("enabled", str(caught.exception))
        for enabled, paused in ((True, False), (False, True), (False, False)):
            with self.subTest(enabled=enabled, paused=paused):
                with self.assertRaises(ValueError) as caught:
                    self.untyped(crons.update, "cron_1", enabled=enabled, paused=paused)
                self.assertIn("enabled", str(caught.exception))
                self.assertIn("paused", str(caught.exception))
        self.assertEqual(server.calls, [])


def new_suite():
    return unittest.TestSuite(CronEnabledContracts(name) for name in sorted(CronEnabledContracts.__dict__)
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
