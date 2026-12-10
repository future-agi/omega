"""LangGraph's keyword form of crons.create and crons.create_for_thread over deterministic loopback HTTP.

An assistant id is looked up once, then one create is sent; refused keywords send nothing.
This is protocol simulation, not a native-agent acceptance test. No model or
external API is used.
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
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
CRONS_PATH = _helpers.BASE_PATH + "/studio/v1/crons"

BASE = _helpers.BASE_PATH
VIEW = {"id": "cron_1", "schedule": "@daily", "timezone": "UTC", "entry": "greet", "threadId": None, "paused": False}
ASSISTANT = {"id": "asst/1", "entryId": "greet", "name": "Greeter", "versions": [], "activeVersion": 1}


def answer(call):
    if call["method"] == "GET" and "/studio/v1/presets/" in call["path"]:
        return json_reply(ASSISTANT)
    return json_reply(VIEW, 201)


class CronKeywordContracts(_helpers.RemoteClientTests):
    def wire(self, server):
        return [(call["method"], call["path"][len(BASE):], call["body"]) for call in server.calls]

    def test_create_looks_the_assistant_up_then_sends_one_create(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        self.assertEqual(client.crons.create("asst/1", schedule="@daily"), VIEW)
        self.assertEqual(self.wire(server), [
            ("GET", "/studio/v1/presets/asst%2F1", None),
            ("POST", "/studio/v1/crons", {"schedule": "@daily", "input": None, "entry": "greet", "preset": {"id": "asst/1"}})])

    def test_create_maps_every_keyword(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        client.crons.create("asst/1", schedule="0 9 * * *", input={"name": "Ada"}, metadata={"team": "a"},
                            webhook="https://hooks.example/x", webhook_context={"k": 1}, multitask_strategy="enqueue",
                            durability="exit", timezone="Europe/Berlin", on_run_completed="delete")
        self.assertEqual(self.wire(server)[1], ("POST", "/studio/v1/crons", {
            "schedule": "0 9 * * *", "input": {"name": "Ada"}, "metadata": {"team": "a"},
            "webhook": "https://hooks.example/x", "webhookContext": {"k": 1}, "multitaskStrategy": "enqueue",
            "durability": "exit", "timezone": "Europe/Berlin", "newThread": True, "onRunCompleted": "delete",
            "entry": "greet", "preset": {"id": "asst/1"}}))

    def test_a_dict_keeps_the_body_form_unchanged(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        client.crons.create({"schedule": "@daily", "input": "hi"})
        client.crons.create_for_thread("thr/1", {"schedule": "@hourly", "input": 1})
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/crons", {"schedule": "@daily", "input": "hi"}),
            ("POST", "/studio/v1/threads/thr%2F1/crons", {"schedule": "@hourly", "input": 1})])

    def test_create_for_thread_looks_the_assistant_up_then_sends_one_create(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        client.crons.create_for_thread("thr/1", "asst/1", schedule="@hourly", input={"n": 1}, multitask_strategy="reject")
        self.assertEqual(self.wire(server), [
            ("GET", "/studio/v1/presets/asst%2F1", None),
            ("POST", "/studio/v1/threads/thr%2F1/crons", {"schedule": "@hourly", "input": {"n": 1},
             "multitaskStrategy": "reject", "entry": "greet", "preset": {"id": "asst/1"}})])

    def test_end_time_config_context_and_interrupt_lists_are_sent_as_the_server_reads_them(self):
        from datetime import datetime, timezone
        server = self.fixture(responder=answer)
        client = self.client(server)
        client.crons.create("asst/1", schedule="@daily", end_time="2026-12-31T23:59:00Z", config={"configurable": {"tone": "dry"}},
                            context={"region": "eu"}, interrupt_before=["a"], interrupt_after=["b", "c"])
        client.crons.create("asst/1", schedule="@daily", end_time=datetime(2026, 12, 31, 23, 59, tzinfo=timezone.utc))
        posts = [body for method, _path, body in self.wire(server) if method == "POST"]
        self.assertEqual({key: posts[0][key] for key in ("endTime", "config", "context", "breakpoints")}, {
            "endTime": "2026-12-31T23:59:00Z", "config": {"configurable": {"tone": "dry"}}, "context": {"region": "eu"},
            "breakpoints": {"before": ["a"], "after": ["b", "c"]}})
        self.assertEqual(posts[1]["endTime"], "2026-12-31T23:59:00+00:00")

    def test_a_bad_value_for_the_new_keywords_is_named_and_sends_nothing(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        bad = [("end_time", True), ("end_time", ""), ("config", True), ("config", {"recursion_limit": 3}), ("config", {"configurable": 1}),
               ("context", "eu"), ("interrupt_before", "a"), ("interrupt_after", [1])]
        for name, value in bad:
            with self.subTest(name=name, value=value):
                with self.assertRaises(ValueError) as caught:
                    client.crons.create("asst/1", schedule="@daily", **{name: value})
                self.assertIn(name, str(caught.exception))
                with self.assertRaises(ValueError) as caught:
                    client.crons.create_for_thread("thr/1", "asst/1", schedule="@daily", **{name: value})
                self.assertIn(name, str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_the_body_form_takes_no_new_keywords(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        with self.assertRaises(TypeError):
            client.crons.create({"schedule": "@daily", "input": 1}, end_time="2026-12-31T23:59:00Z")
        self.assertEqual(server.calls, [])

    def test_update_sends_end_time_null_to_clear_it_and_replaces_the_rest(self):
        server = self.fixture(responder=lambda _call: json_reply(VIEW))
        crons = self.client(server).crons
        crons.update("cron_1", end_time="2026-12-31T23:59:00Z")
        crons.update("cron_1", end_time=None)
        crons.update("cron_1", config={"configurable": {"a": 1}}, context={"r": "eu"}, interrupt_before=["x"], interrupt_after=["y"])
        self.assertEqual([body for _method, _path, body in self.wire(server)], [
            {"endTime": "2026-12-31T23:59:00Z"}, {"endTime": None},
            {"config": {"configurable": {"a": 1}}, "context": {"r": "eu"}, "breakpoints": {"before": ["x"], "after": ["y"]}}])
        crons.update("cron_1", webhook="https://hooks.example/x", durability="exit", multitask_strategy="enqueue", on_run_completed="delete")
        crons.update("cron_1", webhook=None)
        self.assertEqual([body for _method, _path, body in self.wire(server)][3:], [
            {"webhook": "https://hooks.example/x", "durability": "exit", "multitaskStrategy": "enqueue", "onRunCompleted": "delete"},
            {"webhook": None}])
        before = len(server.calls)
        for kwargs in ({"end_time": 5}, {"config": []}, {"context": "eu"}, {"interrupt_before": "a"}, {"webhook": 5},
                       {"durability": "async"}, {"multitask_strategy": 3}, {"on_run_completed": "archive"}):
            with self.subTest(kwargs=kwargs):
                with self.assertRaises(ValueError) as caught:
                    crons.update("cron_1", **kwargs)
                self.assertIn(next(iter(kwargs)), str(caught.exception))
        self.assertEqual(len(server.calls), before)

    def test_unknown_names_and_a_missing_schedule_or_assistant_are_refused(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        with self.assertRaises(ValueError):
            client.crons.create("asst/1", schedule="@daily", bogus=1)
        with self.assertRaises(TypeError):
            client.crons.create("asst/1")
        with self.assertRaises(ValueError):
            client.crons.create("", schedule="@daily")
        self.assertEqual(server.calls, [])

    def test_the_body_keyword_is_still_taken(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        client.crons.create(body={"schedule": "@daily", "input": "hi"})
        client.crons.create_for_thread("thr/1", body={"schedule": "@hourly", "input": 1})
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/crons", {"schedule": "@daily", "input": "hi"}),
            ("POST", "/studio/v1/threads/thr%2F1/crons", {"schedule": "@hourly", "input": 1})])
        with self.assertRaises(TypeError):
            client.crons.create("asst/1", body={"schedule": "@daily"})
        with self.assertRaises(TypeError):
            client.crons.create()
        self.assertEqual(len(server.calls), 2)

    def test_a_body_form_takes_no_keywords(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        with self.assertRaises(TypeError):
            client.crons.create({"schedule": "@daily"}, timezone="UTC")
        with self.assertRaises(TypeError):
            client.crons.create_for_thread("thr/1", {"schedule": "@daily"}, config={})
        self.assertEqual(server.calls, [])

    def test_on_run_completed_is_refused_on_a_thread_before_any_request(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        with self.assertRaises(ValueError) as caught:
            client.crons.create_for_thread("thr/1", "asst/1", schedule="@daily", on_run_completed="keep")
        self.assertEqual(str(caught.exception),
                         "A cron on a thread takes no on_run_completed; it starts a new thread for each firing, so use crons.create.")
        self.assertEqual(server.calls, [])

    def test_an_assistant_without_an_entry_id_is_a_typed_error(self):
        server = self.fixture(responder=lambda call: json_reply({"id": "asst/1"}))
        client = self.client(server)
        with self.assertRaises(importlib.import_module("omega_client").RemoteAgentError) as caught:
            client.crons.create("asst/1", schedule="@daily")
        self.assertEqual(caught.exception.code, "invalid_response")
        self.assertEqual(len(server.calls), 1)

    def test_the_async_facade_takes_the_same_arguments(self):
        server = self.fixture(responder=answer)
        client = self.client(server)
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(client)
        self.assertEqual(asyncio.run(asynchronous.crons.create("asst/1", schedule="@daily")), VIEW)
        self.assertEqual(len(server.calls), 2)


def new_suite():
    return unittest.TestSuite(CronKeywordContracts(name) for name in sorted(CronKeywordContracts.__dict__)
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
