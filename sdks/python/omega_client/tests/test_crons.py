"""Cron contracts over deterministic loopback HTTP.

This is protocol simulation against the deployment's cron routes, not a
native-agent acceptance test. No model or external API is used.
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
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN = _helpers.BASE_PATH, _helpers.TOKEN

CRONS = "/studio/v1/crons"
# One hostile id for crons and threads; its encoded form is written out, not computed.
ID = "c /?#%é"
ID_SEGMENT = "c%20%2F%3F%23%25%C3%A9"
CREATE = {"schedule": "*/5 * * * *", "timezone": "Europe/Berlin", "entry": "greet",
          "input": {"name": "Hello café"}, "metadata": {"team": "ops"}, "newThread": True,
          "onRunCompleted": "delete", "webhook": None, "webhookContext": {"ticket": "T-1"}}
ON_THREAD = {"schedule": "@daily", "input": {"name": "x"}}
VIEW = {"id": "cron_1", "schedule": "*/5 * * * *", "timezone": "Europe/Berlin", "entry": "greet",
        "threadId": None, "paused": False, "nextRunAt": "2026-11-12T10:05:00.000Z", "lastRunAt": None,
        "lastRunId": None, "lastSkippedAt": None, "createdAt": "2026-11-12T10:00:30.000Z",
        "createdBy": "sha256:0123456789ab"}
LISTED = {"crons": [VIEW], "limit": 50}
DELETED = {"id": ID, "deleted": True}


def refusal(status, code, message, details=None):
    error = {"code": code, "message": message, **({} if details is None else {"details": details})}
    return json_reply({"error": error}, status)


class CronContracts(_helpers.RemoteClientTests):
    def calls(self, server):
        """The raw wire: method, undecoded path, body and whether a body was sent."""
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
            self.assertEqual(call["headers"].get("accept"), "application/json")
            self.assertEqual(call["headers"].get("content-type"),
                             "application/json" if call["has_body"] else None)
            self.assertNotIn("idempotency-key", call["headers"])
            self.assertNotIn("prefer", call["headers"])
            self.assertNotIn("cookie", call["headers"])
            self.assertNotIn(TOKEN, call["path"])
        return [(call["method"], call["path"], call["body"], call["has_body"]) for call in server.calls]

    def test_create_and_create_for_thread_post_the_body_as_given(self):
        server = self.fixture([json_reply(VIEW, 201), json_reply({**VIEW, "threadId": ID}, 201)])
        crons = self.client(server).crons
        self.assertEqual(crons.create(CREATE), VIEW)
        self.assertEqual(crons.create_for_thread(ID, ON_THREAD), {**VIEW, "threadId": ID})
        self.assertEqual(self.calls(server), [
            ("POST", BASE_PATH + CRONS, CREATE, True),
            ("POST", BASE_PATH + "/studio/v1/threads/" + ID_SEGMENT + "/crons", ON_THREAD, True)])
        self.assertIsNone(server.calls[0]["body"]["webhook"])

    def test_list_get_and_delete_send_no_body(self):
        server = self.fixture([json_reply(LISTED), json_reply(VIEW), json_reply(DELETED)])
        crons = self.client(server).crons
        self.assertEqual(crons.list(), LISTED)
        self.assertEqual(crons.get(ID), VIEW)
        self.assertEqual(crons.delete(ID), DELETED)
        self.assertEqual(self.calls(server), [
            ("GET", BASE_PATH + CRONS, None, False),
            ("GET", BASE_PATH + CRONS + "/" + ID_SEGMENT, None, False),
            ("DELETE", BASE_PATH + CRONS + "/" + ID_SEGMENT, None, False)])

    def test_pause_and_resume_send_exactly_paused_true_and_false(self):
        paused, resumed = {**VIEW, "paused": True, "nextRunAt": None}, VIEW
        server = self.fixture([json_reply(paused), json_reply(resumed)])
        crons = self.client(server).crons
        self.assertEqual(crons.pause(ID), paused)
        self.assertEqual(crons.resume(ID), resumed)
        self.assertEqual(self.calls(server), [
            ("PATCH", BASE_PATH + CRONS + "/" + ID_SEGMENT, {"paused": True}, True),
            ("PATCH", BASE_PATH + CRONS + "/" + ID_SEGMENT, {"paused": False}, True)])
        # The server takes a boolean only; 1 and 0 would compare equal above.
        self.assertIs(server.calls[0]["body"]["paused"], True)
        self.assertIs(server.calls[1]["body"]["paused"], False)

    def test_create_takes_no_idempotency_key(self):
        server = self.fixture(responder=lambda _call: json_reply(VIEW, 201))
        crons = self.client(server).crons
        with self.assertRaises(TypeError):
            crons.create(CREATE, idempotency_key="cron-key")
        with self.assertRaises(TypeError):
            crons.create_for_thread(ID, ON_THREAD, idempotency_key="cron-key")
        self.assertEqual(server.calls, [])

    def test_cron_refusals_raise_remote_agent_error(self):
        missing = "No cron has the id \"cron_missing\" on this deployment."
        server = self.fixture([
            refusal(400, "invalid_cron", "schedule has six fields; a cron takes five (minute, hour, day of month, month and day of week) and no seconds field."),
            refusal(404, "entry_not_found", "No entry has the id \"nope\""),
            refusal(404, "thread_not_found", "No thread has the id \"thread_missing\""),
            refusal(400, "webhook_unavailable", "Run webhooks are not available on this deployment. They are delivered by Future AGI: "
                    "deploy this agent on Future AGI to use them, or send the run again with \"webhook\": null."),
            refusal(409, "cron_limit", "This deployment has 50 crons, its limit; delete one first."),
            refusal(403, "forbidden", "Crons are read-only here."),
            refusal(404, "not_found", missing, {"cronId": "cron_missing"}),
            refusal(400, "invalid_cron", "cron update takes a JSON object with one or more of paused, schedule, timezone, input, metadata, endTime, config, context, breakpoints, webhook, durability, multitaskStrategy, onRunCompleted, streamMode, streamSubgraphs and streamResumable."),
            refusal(404, "not_found", missing, {"cronId": "cron_missing"}),
            refusal(404, "not_found", "No such cron for you.")])
        crons = self.client(server).crons
        self.error(lambda: crons.create({**CREATE, "schedule": "0 * * * * *"}), "invalid_cron", 400)
        self.error(lambda: crons.create({**CREATE, "entry": "nope"}), "entry_not_found", 404)
        self.error(lambda: crons.create_for_thread("thread_missing", ON_THREAD), "thread_not_found", 404)
        self.error(lambda: crons.create({**CREATE, "webhook": "https://hooks.example.com/done"}),
                   "webhook_unavailable", 400)
        self.error(lambda: crons.create(CREATE), "cron_limit", 409)
        self.error(lambda: crons.list(), "forbidden", 403)
        gone = self.error(lambda: crons.get("cron_missing"), "not_found", 404)
        self.assertEqual(str(gone), missing)
        self.assertEqual(gone.details, {"cronId": "cron_missing"})
        self.error(lambda: crons.pause("cron_missing"), "invalid_cron", 400)
        self.error(lambda: crons.resume("cron_missing"), "not_found", 404)
        self.masked(self.error(lambda: crons.delete("cron_x"), "not_found", 404))
        self.assertEqual(len(server.calls), 10)
        self.calls(server)

    def test_cron_requests_are_never_automatically_retried(self):
        for kind in ("create", "create_for_thread", "list", "get", "pause", "resume", "delete"):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(kind=kind, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(VIEW)])
                    crons = self.client(server).crons
                    action = {"create": lambda: crons.create(CREATE),
                              "create_for_thread": lambda: crons.create_for_thread(ID, ON_THREAD),
                              "list": lambda: crons.list(),
                              "get": lambda: crons.get(ID),
                              "pause": lambda: crons.pause(ID),
                              "resume": lambda: crons.resume(ID),
                              "delete": lambda: crons.delete(ID)}[kind]
                    self.error(action, "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(CronContracts(name) for name in sorted(CronContracts.__dict__)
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
