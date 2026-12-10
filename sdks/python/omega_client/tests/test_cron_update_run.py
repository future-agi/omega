"""Cron update and run-now contracts over deterministic loopback HTTP.

This is protocol simulation, not native-agent or hosted acceptance evidence.
No model or external API is used.
"""

import argparse
import asyncio
import copy
import importlib.util
import inspect
import json
from pathlib import Path
import sys
from typing import get_type_hints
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
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN = _helpers.BASE_PATH, _helpers.TOKEN

CRONS = "/studio/v1/crons"
ID = "c /?#%é"
ID_SEGMENT = "c%20%2F%3F%23%25%C3%A9"
PATH = BASE_PATH + CRONS + "/" + ID_SEGMENT
VIEW = {"id": "cron_1", "schedule": "*/5 * * * *", "timezone": "Europe/Berlin", "entry": "greet",
        "threadId": None, "paused": False, "nextRunAt": "2026-11-12T10:05:00.000Z", "lastRunAt": None,
        "lastRunId": None, "lastSkippedAt": None, "createdAt": "2026-11-12T10:00:30.000Z",
        "createdBy": "sha256:0123456789ab"}
RUN = {"id": "run_1", "workflowId": "greet", "traceId": "trace_1", "status": "running",
       "createdAt": "2026-11-12T10:01:00.000Z", "updatedAt": "2026-11-12T10:01:00.000Z",
       "startedAt": "2026-11-12T10:01:00.000Z", "endedAt": None, "output": None,
       "supersteps": 0, "steps": [], "checkpoints": [], "threadId": "thread_1", "entryId": "greet",
       "metadata": {"team": "ops"}, "preset": {"id": "preset_1", "name": "Greeting", "version": 1}}
FIELDS = ("paused", "enabled", "schedule", "timezone", "input", "metadata", "stream_mode", "stream_subgraphs", "stream_resumable",
          "end_time", "config", "context", "interrupt_before", "interrupt_after", "webhook", "durability", "multitask_strategy",
          "on_run_completed")


def refusal(status, code, message, details=None):
    error = {"code": code, "message": message, **({} if details is None else {"details": details})}
    return json_reply({"error": error}, status)


def invalid_patches():
    yield {}
    for value in (None, 0, 1, "true", [], {}):
        yield {"paused": value}
    for field in ("schedule", "timezone"):
        for value in (None, "", 0, True, [], {}, b"UTC"):
            yield {field: value}
    for value in (None, "", 0, False, [], [("team", "ops")]):
        yield {"metadata": value}
    # A valid field cannot hide an invalid sibling.
    yield {"paused": False, "schedule": ""}
    # None is not given, so a patch of only None fields has no field to change.
    yield {"paused": None, "schedule": None, "timezone": None, "metadata": None}


class CronUpdateRunContracts(_helpers.RemoteClientTests):
    def calls(self, server):
        """Check headers and expose the undecoded URL and exact JSON body."""
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
            self.assertEqual(call["headers"].get("accept"), "application/json")
            self.assertEqual(call["headers"].get("content-type"), "application/json")
            self.assertNotIn("prefer", call["headers"])
            self.assertNotIn("cookie", call["headers"])
            self.assertNotIn(TOKEN, call["path"])
        return [(call["method"], call["path"], call["body"], call["has_body"],
                 call["headers"].get("idempotency-key")) for call in server.calls]

    def test_method_names_keyword_only_options_and_return_types(self):
        server = self.fixture(responder=lambda _call: json_reply(VIEW))
        client = self.client(server)
        from omega_client.aio import AsyncClient
        from omega_client.types import Cron, Run

        for crons in (client.crons, AsyncClient(client).crons):
            update = inspect.signature(crons.update)
            self.assertEqual(tuple(update.parameters), ("cron_id", *FIELDS))
            defaults = [update.parameters[field].default for field in FIELDS]
            self.assertIsNot(defaults[0], None)
            self.assertIsNot(defaults[0], inspect.Parameter.empty)
            self.assertTrue(all(default is defaults[0] for default in defaults))
            for field in FIELDS:
                self.assertEqual(update.parameters[field].kind, inspect.Parameter.KEYWORD_ONLY)
            run = inspect.signature(crons.run)
            self.assertEqual(tuple(run.parameters), ("cron_id", "idempotency_key"))
            self.assertEqual(run.parameters["idempotency_key"].kind, inspect.Parameter.KEYWORD_ONLY)
            self.assertIsNone(run.parameters["idempotency_key"].default)
            self.assertIs(get_type_hints(crons.update)["return"], Cron)
            self.assertIs(get_type_hints(crons.run)["return"], Run)
        self.assertEqual(server.calls, [])

    def test_update_sends_only_supplied_fields_and_returns_the_cron_view(self):
        patch = {"paused": False, "schedule": "0 9 * * *", "timezone": "America/New_York",
                 "input": {"message": "Hello café", "values": [None, False, 0]},
                 "metadata": {"team": "ops", "nested": {"enabled": True}}}
        original = copy.deepcopy(patch)
        updated = {**VIEW, "schedule": patch["schedule"], "timezone": patch["timezone"]}
        server = self.fixture([json_reply(updated)])
        result = self.client(server).crons.update(cron_id=ID, **patch)
        self.assertEqual(result, updated)
        self.assertNotIn("input", result)
        self.assertEqual(self.calls(server), [("PATCH", PATH, original, True, None)])
        self.assertIs(server.calls[0]["body"]["paused"], False)
        self.assertEqual(patch, original)

    def test_update_distinguishes_omission_from_null_and_empty_values(self):
        patches = [{"paused": True}, {"paused": False}, {"schedule": "@daily"},
                   {"timezone": "UTC"}, {"metadata": {}}, {"metadata": {"team": "ops"}}]
        patches += [{"input": value} for value in (None, False, 0, 1.5, "", "café", [], {}, [1, None])]
        server = self.fixture(responder=lambda _call: json_reply(VIEW))
        crons = self.client(server).crons
        for patch in patches:
            with self.subTest(patch=patch):
                self.assertEqual(crons.update(ID, **patch), VIEW)
        self.assertEqual(self.calls(server), [("PATCH", PATH, patch, True, None) for patch in patches])
        self.assertIs(server.calls[0]["body"]["paused"], True)
        self.assertIs(server.calls[1]["body"]["paused"], False)
        self.assertIsNone(server.calls[6]["body"]["input"])
        self.assertIs(server.calls[7]["body"]["input"], False)

    def test_invalid_update_values_raise_before_any_request(self):
        server = self.fixture(responder=lambda _call: json_reply(VIEW))
        crons = self.client(server).crons
        for patch in invalid_patches():
            with self.subTest(patch=patch):
                with self.assertRaises(ValueError):
                    crons.update(ID, **patch)
                self.assertEqual(server.calls, [])

    def test_unknown_options_and_positional_bodies_raise_before_any_request(self):
        server = self.fixture(responder=lambda _call: json_reply(VIEW))
        crons = self.client(server).crons
        actions = [lambda: crons.update(ID, {"paused": True}),
                   lambda: crons.update(ID, entry="greet"),
                   lambda: crons.update(ID, paused=True, idempotency_key="cron-key"),
                   lambda: crons.run(ID, {}),
                   lambda: crons.run(ID, input=None),
                   lambda: crons.run(ID, idempotencyKey="cron-key")]
        for index, action in enumerate(actions):
            with self.subTest(index=index):
                with self.assertRaises(TypeError):
                    action()
                self.assertEqual(server.calls, [])

    def test_run_maps_python_key_to_header_and_preserves_wire_names(self):
        server = self.fixture(responder=lambda _call: json_reply(RUN, 202))
        crons = self.client(server).crons
        self.assertEqual(crons.run(cron_id=ID), RUN)
        self.assertEqual(crons.run(ID, idempotency_key=None), RUN)
        key = "manual run/" + "x" * 244
        result = crons.run(ID, idempotency_key=key)
        self.assertEqual(result, RUN)
        self.assertEqual(result["threadId"], "thread_1")
        self.assertEqual(result["preset"], RUN["preset"])
        self.assertNotIn("run_id", result)
        self.assertNotIn("assistant_id", result)
        self.assertEqual(self.calls(server), [
            ("POST", PATH + "/run", {}, True, None),
            ("POST", PATH + "/run", {}, True, None),
            ("POST", PATH + "/run", {}, True, key)])
        self.assertNotIn("idempotency-key", server.calls[0]["headers"])
        self.assertNotIn("idempotency-key", server.calls[1]["headers"])

    def test_pause_and_resume_keep_their_existing_requests(self):
        paused = {**VIEW, "paused": True, "nextRunAt": None}
        server = self.fixture([json_reply(paused), json_reply(VIEW)])
        crons = self.client(server).crons
        self.assertEqual(crons.pause(ID), paused)
        self.assertEqual(crons.resume(ID), VIEW)
        self.assertEqual(self.calls(server), [
            ("PATCH", PATH, {"paused": True}, True, None),
            ("PATCH", PATH, {"paused": False}, True, None)])
        self.assertIs(server.calls[0]["body"]["paused"], True)
        self.assertIs(server.calls[1]["body"]["paused"], False)

    def test_run_does_not_read_or_resume_a_paused_cron(self):
        paused = {**VIEW, "paused": True, "nextRunAt": None}
        server = self.fixture([json_reply(paused), json_reply(RUN, 202)])
        crons = self.client(server).crons
        self.assertEqual(crons.update(ID, paused=True), paused)
        self.assertEqual(crons.run(ID, idempotency_key="paused-run"), RUN)
        self.assertEqual(self.calls(server), [
            ("PATCH", PATH, {"paused": True}, True, None),
            ("POST", PATH + "/run", {}, True, "paused-run")])

    def test_server_refusals_preserve_status_code_message_and_details(self):
        cases = [("update", {"schedule": "0 * * * * *"}, 400, "invalid_cron", {"field": "schedule"}),
                 ("update", {"schedule": " "}, 400, "invalid_cron", {"field": "schedule"}),
                 ("update", {"timezone": "Not/AZone"}, 400, "invalid_cron", {"field": "timezone"}),
                 ("update", {"timezone": " "}, 400, "invalid_cron", {"field": "timezone"}),
                 ("update", {"input": None}, 404, "cron_not_found", {"cronId": ID}),
                 ("update", {"paused": True}, 403, "forbidden", {"resource": "runs"}),
                 ("run", {}, 404, "cron_not_found", {"cronId": ID}),
                 ("run", {"idempotency_key": "manual-run"}, 403, "forbidden", {"resource": "runs"})]
        for kind, options, status, code, details in cases:
            with self.subTest(kind=kind, options=options, status=status):
                message = "The server refused this cron request."
                server = self.fixture([refusal(status, code, message, details)])
                method = getattr(self.client(server).crons, kind)
                error = self.error(lambda: method(ID, **options), code, status)
                self.assertEqual(str(error), message)
                self.assertEqual(error.details, details)
                expected = ("PATCH", PATH, options, True, None) if kind == "update" else (
                    "POST", PATH + "/run", {}, True, options.get("idempotency_key"))
                self.assertEqual(self.calls(server), [expected])

    def test_updates_and_runs_never_retry_http_or_transport_failures(self):
        for kind, options in (("update", {"metadata": {}}), ("run", {}),
                              ("run", {"idempotency_key": "manual-run"})):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(kind=kind, options=options, failure=failure):
                    reply = {"http": refusal(503, "service_unavailable", "Try again later."),
                             "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(VIEW if kind == "update" else RUN)])
                    method = getattr(self.client(server).crons, kind)
                    self.error(lambda: method(ID, **options),
                               "service_unavailable" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)
                    self.calls(server)

    def test_async_update_and_run_use_the_same_routes_and_results(self):
        paused = {**VIEW, "paused": True, "nextRunAt": None}
        server = self.fixture([json_reply(paused), json_reply(RUN, 202), json_reply(RUN, 202)])
        client = self.client(server)
        from omega_client.aio import AsyncClient
        crons = AsyncClient(client).crons

        async def exercise():
            self.assertTrue(inspect.iscoroutinefunction(crons.update))
            self.assertTrue(inspect.iscoroutinefunction(crons.run))
            self.assertEqual(await crons.update(ID, paused=True, input=None, metadata={}), paused)
            self.assertEqual(await crons.run(ID, idempotency_key="async-run"), RUN)
            self.assertEqual(await crons.run(ID), RUN)

        asyncio.run(exercise())
        self.assertEqual(self.calls(server), [
            ("PATCH", PATH, {"paused": True, "input": None, "metadata": {}}, True, None),
            ("POST", PATH + "/run", {}, True, "async-run"),
            ("POST", PATH + "/run", {}, True, None)])

    def test_async_invalid_updates_raise_when_awaited_without_dispatch(self):
        server = self.fixture(responder=lambda _call: json_reply(VIEW))
        client = self.client(server)
        from omega_client.aio import AsyncClient
        crons = AsyncClient(client).crons

        async def exercise():
            for patch in invalid_patches():
                with self.subTest(patch=patch):
                    call = crons.update(ID, **patch)
                    self.assertEqual(server.calls, [])
                    with self.assertRaises(ValueError):
                        await call
                    self.assertEqual(server.calls, [])

        asyncio.run(exercise())

    def test_async_server_refusals_keep_status_and_code_without_retries(self):
        server = self.fixture([refusal(404, "cron_not_found", "No such cron."),
                               refusal(503, "service_unavailable", "Try again later.")])
        client = self.client(server)
        from omega_client import RemoteAgentError
        from omega_client.aio import AsyncClient
        crons = AsyncClient(client).crons

        async def exercise():
            with self.assertRaises(RemoteAgentError) as missing:
                await crons.update(ID, input=None)
            self.assertEqual((missing.exception.status, missing.exception.code), (404, "cron_not_found"))
            with self.assertRaises(RemoteAgentError) as unavailable:
                await crons.run(ID, idempotency_key="async-run")
            self.assertEqual((unavailable.exception.status, unavailable.exception.code),
                             (503, "service_unavailable"))

        asyncio.run(exercise())
        self.assertEqual(self.calls(server), [
            ("PATCH", PATH, {"input": None}, True, None),
            ("POST", PATH + "/run", {}, True, "async-run")])


def new_suite():
    # Do not run the inherited original contracts a second time.
    return unittest.TestSuite(CronUpdateRunContracts(name) for name in sorted(CronUpdateRunContracts.__dict__)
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
