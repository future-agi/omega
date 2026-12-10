"""Thread chat contracts (threads.chat) over deterministic loopback HTTP.

Reads and writes go to the existing chat routes, one request each, without
retries. This is protocol simulation, not a native-agent acceptance test. No
model or external API is used.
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
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
BASE_PATH = _helpers.BASE_PATH

CHAT = BASE_PATH + "/studio/v1/threads/t1/chat"
VIEW = {"protocol": "studio-chat/1", "threadId": "t1", "entryId": "echo", "leaf": None,
        "transcript": [], "transcriptHash": "sha256:00", "navigation": [], "activeRunId": None}
RUN = {"id": "r9", "status": "queued"}
LONG_OK = "x" * 32000


class ThreadChatContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.server = self.fixture(responder=lambda call: json_reply(RUN, 200))
        self.c = self.client(self.server)

    def one(self):
        self.assertEqual(len(self.server.calls), 1)
        return self.server.calls[0]

    def refused(self, operation, *args, **kwargs):
        with self.assertRaises((ValueError, TypeError, self.error_type)):
            operation(*args, **kwargs)
        self.assertEqual(self.server.calls, [])

    def test_get_reads_the_view_unchanged_with_and_without_leaf(self):
        server = self.fixture(responder=lambda call: json_reply(VIEW))
        client = self.client(server)
        self.assertEqual(client.threads.chat.get("t1"), VIEW)
        self.assertEqual(client.threads.chat.get("t1", leaf="r/1 é"), VIEW)
        self.assertEqual([(c["method"], c["path"], c["has_body"]) for c in server.calls],
                         [("GET", CHAT, False), ("GET", CHAT + "?leaf=r%2F1+%C3%A9", False)])
        for call in server.calls:
            self.assertNotIn("idempotency-key", call["headers"])

    def test_path_segments_are_encoded(self):
        self.c.threads.chat.send("a/b ?", "hi")
        self.assertEqual(self.one()["path"], BASE_PATH + "/studio/v1/threads/a%2Fb%20%3F/chat/messages")

    def test_send_body_keeps_absent_and_null_apart(self):
        chat = self.c.threads.chat
        chat.send("t1", "hello")
        chat.send("t1", "hello", after=None, preset=None)
        chat.send("t1", "hello", after="r1", model="m-1", preset={"id": "p", "version": 2})
        bodies = [c["body"] for c in self.server.calls]
        self.assertEqual(bodies, [{"message": "hello"}, {"message": "hello", "after": None, "preset": None},
                                  {"message": "hello", "after": "r1", "model": "m-1", "preset": {"id": "p", "version": 2}}])
        for call in self.server.calls:
            self.assertEqual((call["method"], call["path"]), ("POST", CHAT + "/messages"))
            self.assertEqual(call["headers"].get("prefer"), "respond-early")
            self.assertNotIn("idempotency-key", call["headers"])
        chat.send("t1", LONG_OK)

    def test_edit_and_retry_paths_and_bodies(self):
        chat = self.c.threads.chat
        self.assertEqual(chat.edit("t1", "u/1", "again", model="m", preset={"id": "p"}), RUN)
        self.assertEqual(chat.retry("t1", "r/1"), RUN)
        chat.retry("t1", "r1", model="m", preset=None)
        calls = self.server.calls
        self.assertEqual((calls[0]["path"], calls[0]["body"]), (CHAT + "/turns/u%2F1/edit", {"message": "again", "model": "m", "preset": {"id": "p"}}))
        self.assertEqual((calls[1]["path"], calls[1]["body"]), (CHAT + "/replies/r%2F1/retry", {}))
        self.assertEqual(calls[2]["body"], {"model": "m", "preset": None})

    def test_background_and_idempotency_key_become_headers(self):
        chat = self.c.threads.chat
        chat.send("t1", "m", background=True, idempotency_key="k1")
        chat.edit("t1", "u1", "m", idempotency_key="k2")
        chat.retry("t1", "r1", background=True)
        headers = [c["headers"] for c in self.server.calls]
        self.assertEqual((headers[0]["prefer"], headers[0]["idempotency-key"]), ("respond-async", "k1"))
        self.assertEqual(headers[1]["prefer"], "respond-early")
        self.assertEqual(headers[1]["idempotency-key"], "k2")
        self.assertEqual(headers[2]["prefer"], "respond-async")
        self.assertNotIn("idempotency-key", headers[2])

    def test_accepted_and_server_errors_pass_through_without_retry(self):
        server = self.fixture([json_reply(RUN, 202), json_reply({"error": {"code": "thread_busy", "message": "busy"}}, 409)])
        client = self.client(server)
        self.assertEqual(client.threads.chat.send("t1", "m", background=True), RUN)
        error = self.error(lambda: client.threads.chat.retry("t1", "r1"), "thread_busy", 409)
        self.masked(error)
        self.assertEqual(len(server.calls), 2)

    def test_bad_ids_refuse_before_any_request(self):
        chat = self.c.threads.chat
        for bad in ("", None, 5, b"t", "\ud800x"):
            self.refused(chat.get, bad)
            self.refused(chat.send, bad, "m")
            self.refused(chat.edit, bad, "u", "m")
            self.refused(chat.edit, "t", bad, "m")
            self.refused(chat.retry, bad, "r")
            self.refused(chat.retry, "t", bad)

    def test_bad_messages_refuse_before_any_request(self):
        chat = self.c.threads.chat
        for bad in (None, 5, "", "   ", "\n\t", "x" * 32001, ["a"]):
            self.refused(chat.send, "t", bad)
            self.refused(chat.edit, "t", "u", bad)

    def test_bad_options_refuse_before_any_request(self):
        chat = self.c.threads.chat
        for model in ("", "a b", "x" * 201, 5, "tab\t"):
            self.refused(chat.send, "t", "m", model=model)
            self.refused(chat.edit, "t", "u", "m", model=model)
            self.refused(chat.retry, "t", "r", model=model)
        presets = ({}, {"id": ""}, {"id": 1}, {"id": "p", "version": 0}, {"id": "p", "version": 1.5}, {"id": "p", "version": True},
                   {"id": "p", "version": "1"}, {"id": "p", "extra": 1}, {"version": 1}, "p", [], 3)
        for preset in presets:
            self.refused(chat.send, "t", "m", preset=preset)
            self.refused(chat.edit, "t", "u", "m", preset=preset)
            self.refused(chat.retry, "t", "r", preset=preset)
        for after in ("", 5, [], {}):
            self.refused(chat.send, "t", "m", after=after)
        for leaf in ("", 5):
            self.refused(chat.get, "t", leaf=leaf)
        for key in ("", 5, "a b", "k" * 256, "clé", "a\nb"):
            self.refused(chat.send, "t", "m", idempotency_key=key)
            self.refused(chat.edit, "t", "u", "m", idempotency_key=key)
            self.refused(chat.retry, "t", "r", idempotency_key=key)
        for background in ("yes", 1, None):
            self.refused(chat.send, "t", "m", background=background)

    def test_unknown_and_positional_options_refuse_before_any_request(self):
        chat = self.c.threads.chat
        self.refused(chat.get, "t", limit=1)
        self.refused(chat.send, "t", "m", extra=1)
        self.refused(chat.edit, "t", "u", "m", after="r")
        self.refused(chat.retry, "t", "r", after="r")
        self.refused(chat.retry, "t", "r", message="m")
        self.refused(chat.send, "t", "m", "r1")
        self.refused(chat.get, "t", "r1")

    def test_async_facade_covers_the_resource(self):
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(self.c)
        self.assertEqual(asyncio.run(asynchronous.threads.chat.send("t1", "hi", background=True)), RUN)
        call = self.one()
        self.assertEqual((call["path"], call["body"], call["headers"]["prefer"]), (CHAT + "/messages", {"message": "hi"}, "respond-async"))
        with self.assertRaises(ValueError):
            asyncio.run(asynchronous.threads.chat.send("t1", " "))
        self.assertEqual(len(self.server.calls), 1)


def new_suite():
    return unittest.TestSuite(ThreadChatContracts(name) for name in sorted(ThreadChatContracts.__dict__)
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
