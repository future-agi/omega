"""Run feedback transport contracts over deterministic loopback HTTP.

No server, model or external API is used; the replies are fixtures of the studio-run-feedback/1 answers.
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
json_reply, JsonResult = _helpers.json_reply, _helpers.JsonResult

RUN_ID = "run /café?#%"
PATH = _helpers.BASE_PATH + "/studio/v1/runs/run%20%2Fcaf%C3%A9%3F%23%25/feedback"
ITEM = {"protocol": "studio-run-feedback/1", "id": "fb_1", "runId": RUN_ID, "key": "correctness", "score": 1, "value": None,
        "comment": "Right answer.", "correction": None, "source": "api", "actor": "operator",
        "createdAt": "2026-11-15T10:00:00.000Z", "mine": True}


class RunFeedbackContracts(_helpers.RemoteClientTests):
    def feedback(self, client):
        return client.runs.feedback

    def test_create_posts_one_body_and_returns_the_stored_item(self):
        server = self.fixture([json_reply({"protocol": "studio-run-feedback/1", "feedback": ITEM}, 201)])
        client = self.client(server)
        self.assertEqual(self.feedback(client).create(RUN_ID, key="correctness", score=1, comment="Right answer."), ITEM)
        call = server.calls[0]
        self.assertEqual((len(server.calls), call["method"], call["path"]), (1, "POST", PATH))
        self.assertEqual(call["body"], {"key": "correctness", "score": 1, "comment": "Right answer."})
        self.assertNotIn("idempotency-key", call["headers"])

    def test_create_takes_a_boolean_score_a_value_a_correction_and_an_idempotency_key(self):
        server = self.fixture([json_reply({"protocol": "studio-run-feedback/1", "feedback": ITEM}, 201)])
        client = self.client(server)
        self.feedback(client).create(RUN_ID, key="thumbs", score=False, value="down", correction={"answer": "Fixed."},
                                     idempotency_key="fb-key-1")
        call = server.calls[0]
        self.assertEqual(call["body"], {"key": "thumbs", "score": False, "value": "down", "correction": {"answer": "Fixed."}})
        self.assertEqual(call["headers"].get("idempotency-key"), "fb-key-1")

    def test_list_sends_the_key_limit_and_cursor_and_returns_the_page(self):
        page = {"protocol": "studio-run-feedback/1", "feedback": [ITEM], "nextCursor": "c2"}
        server = self.fixture([json_reply(page), json_reply({**page, "feedback": [], "nextCursor": None})])
        client = self.client(server)
        self.assertEqual(self.feedback(client).list(RUN_ID, key="correctness", limit=10, cursor="c1"), page)
        self.feedback(client).list(RUN_ID)
        self.assertEqual(server.calls[0]["method"], "GET")
        self.assertEqual(server.calls[0]["path"], PATH + "?key=correctness&limit=10&cursor=c1")
        self.assertEqual(server.calls[1]["path"], PATH)

    def test_delete_sends_one_delete_with_the_idempotency_key(self):
        gone = {"protocol": "studio-run-feedback/1", "id": "fb 1", "runId": RUN_ID, "deleted": True}
        server = self.fixture([json_reply(gone)])
        client = self.client(server)
        self.assertEqual(self.feedback(client).delete(RUN_ID, "fb 1", idempotency_key="rm-key-1"), gone)
        call = server.calls[0]
        self.assertEqual((call["method"], call["path"]), ("DELETE", PATH + "/fb%201"))
        self.assertEqual(call["headers"].get("idempotency-key"), "rm-key-1")

    def test_bad_input_fails_locally_and_the_message_names_the_field(self):
        server = self.fixture(responder=lambda call: json_reply({"protocol": "studio-run-feedback/1", "feedback": ITEM}, 201))
        client = self.client(server)
        cases = [({"score": 1}, "key"), ({"key": "bad key", "score": 1}, "key"), ({"key": "a" * 129, "score": 1}, "key"),
                 ({"key": "k", "score": float("nan")}, "score"), ({"key": "k", "score": "1"}, "score"),
                 ({"key": "k"}, "score"), ({"key": "k", "comment": ""}, "comment"),
                 ({"key": "k", "comment": "x" * 10001}, "comment")]
        for body, field in cases:
            with self.subTest(body=body):
                error = self.error(lambda: self.feedback(client).create(RUN_ID, **body), "invalid_request")
                self.assertIsNone(error.status)
                self.assertIn(field, str(error))
        self.assertEqual(server.calls, [])

    def test_empty_ids_and_a_limit_out_of_range_fail_before_sending(self):
        server = self.fixture(responder=lambda call: json_reply({}))
        client = self.client(server)
        fb = self.feedback(client)
        for operation in (lambda: fb.create("", key="k", score=1), lambda: fb.list(""), lambda: fb.delete("", "fb_1"),
                          lambda: fb.delete(RUN_ID, ""), lambda: fb.list(RUN_ID, limit=0), lambda: fb.list(RUN_ID, limit=201),
                          lambda: fb.list(RUN_ID, key="bad key")):
            self.error(operation, "invalid_request")
        self.assertEqual(server.calls, [])

    def test_401_403_and_404_become_typed_errors_with_no_token(self):
        types = importlib.import_module("omega_client")
        for status, code, cls in ((401, "unauthorized", "AuthenticationError"), (403, "forbidden", "PermissionDeniedError"),
                                  (404, "run_not_found", "NotFoundError")):
            for name, operation in (("create", lambda fb: fb.create(RUN_ID, key="k", score=1)), ("list", lambda fb: fb.list(RUN_ID)),
                                    ("delete", lambda fb: fb.delete(RUN_ID, "fb_1"))):
                with self.subTest(status=status, method=name):
                    server = self.fixture([json_reply({"error": {"code": code, "message": "Refused"}}, status)])
                    client = self.client(server)
                    error = self.error(lambda: operation(self.feedback(client)), code, status)
                    self.assertIsInstance(error, getattr(types, cls))
                    self.masked(error)

    def test_401_says_the_next_step_and_holds_no_token(self):
        for name, operation in (("create", lambda fb: fb.create(RUN_ID, key="k", score=1)), ("list", lambda fb: fb.list(RUN_ID)),
                                ("delete", lambda fb: fb.delete(RUN_ID, "fb_1"))):
            with self.subTest(method=name):
                server = self.fixture([json_reply({"error": {"code": "unauthorized", "message": "Refused"}}, 401)])
                error = self.error(lambda: operation(self.feedback(self.client(server))), "unauthorized", 401)
                self.assertIn("token this server was started with", str(error))
                self.assertIn("connect(url, token=", str(error))
                self.masked(error)

    def test_async_client_has_the_same_requests(self):
        server = self.fixture([json_reply({"protocol": "studio-run-feedback/1", "feedback": ITEM}, 201),
                               json_reply({"protocol": "studio-run-feedback/1", "feedback": [ITEM], "nextCursor": None})])
        AsyncClient = importlib.import_module("omega_client.aio").AsyncClient
        remote = AsyncClient(self.client(server))

        async def exercise():
            self.assertEqual(await remote.runs.feedback.create(RUN_ID, key="correctness", score=1), ITEM)
            self.assertEqual((await remote.runs.feedback.list(RUN_ID))["feedback"], [ITEM])

        asyncio.run(exercise())
        self.assertEqual([call["method"] for call in server.calls], ["POST", "GET"])

    def test_public_types_are_exported(self):
        types = importlib.import_module("omega_client.types")
        for name in ("RunFeedback", "RunFeedbackList", "RunFeedbackDeleted"):
            self.assertIn(name, types.__all__)


def new_suite():
    return unittest.TestSuite(RunFeedbackContracts(name) for name in sorted(RunFeedbackContracts.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False, "tests_run": result.testsRun,
              "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
              "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
