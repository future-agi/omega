"""Bulk run cancellation contracts over deterministic loopback HTTP; no live deployment."""
import argparse
import asyncio
import enum
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("runs_cancel_many_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
PATH = _helpers.BASE_PATH + "/studio/v1/runs/cancel"
RESULT = {"cancelled": ["r1"], "skipped": ["r2"]}


class _Status(str, enum.Enum):
    PENDING = "pending"


class _Text(str):
    def __str__(self):
        return "altered"


class RunsCancelManyContracts(_helpers.RemoteClientTests):
    def runs(self, server):
        runs = self.client(server).runs
        self.assertTrue(callable(getattr(runs, "cancel_many", None)), "runs.cancel_many is missing")
        return runs

    def test_run_ids_are_posted_in_order_with_the_default_action(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        self.assertEqual(self.runs(server).cancel_many(run_ids=["r2", "r1"]), RESULT)
        self.assertEqual(len(server.calls), 1)
        call = server.calls[0]
        self.assertEqual((call["method"], call["path"]), ("POST", PATH))
        self.assertEqual(call["body"], {"runIds": ["r2", "r1"], "action": "interrupt"})

    def test_thread_selector_with_each_status(self):
        for status in ("pending", "running", "all"):
            with self.subTest(status=status):
                server = self.fixture([_helpers.json_reply(RESULT)])
                self.runs(server).cancel_many(thread_id="t1", status=status)
                self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls],
                                 [("POST", PATH, {"threadId": "t1", "status": status, "action": "interrupt"})])

    def test_both_actions_for_both_selectors(self):
        for action in ("interrupt", "rollback"):
            with self.subTest(action=action):
                server = self.fixture([_helpers.json_reply(RESULT), _helpers.json_reply(RESULT)])
                runs = self.runs(server)
                runs.cancel_many(run_ids=("r1",), action=action)
                runs.cancel_many(thread_id="t1", status="all", action=action)
                self.assertEqual([call["body"] for call in server.calls],
                                 [{"runIds": ["r1"], "action": action}, {"threadId": "t1", "status": "all", "action": action}])

    def test_accepts_exactly_100_ids_and_returns_the_answer_unchanged(self):
        answer = {"cancelled": [], "skipped": ["done-1", "done-2"]}
        server = self.fixture([_helpers.json_reply(answer)])
        ids = [f"r{index}" for index in range(100)]
        self.assertEqual(self.runs(server).cancel_many(run_ids=ids), answer)
        self.assertEqual(server.calls[0]["body"], {"runIds": ids, "action": "interrupt"})

    def test_str_subclasses_are_sent_as_plain_strings(self):
        server = self.fixture([_helpers.json_reply(RESULT), _helpers.json_reply(RESULT)])
        runs = self.runs(server)
        runs.cancel_many(thread_id=_Text("t1"), status=_Status.PENDING, action=_Text("rollback"))
        runs.cancel_many(run_ids=[_Text("r1")])
        self.assertEqual([call["body"] for call in server.calls],
                         [{"threadId": "t1", "status": "pending", "action": "rollback"}, {"runIds": ["r1"], "action": "interrupt"}])

    def test_blank_is_decided_as_the_server_trims(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        self.runs(server).cancel_many(run_ids=["\x1c", "\x85"])
        self.assertEqual(server.calls[0]["body"], {"runIds": ["\x1c", "\x85"], "action": "interrupt"})

    def test_options_are_keyword_only(self):
        parameters = inspect.signature(self.client(self.fixture()).runs.cancel_many).parameters
        self.assertEqual(list(parameters), ["thread_id", "run_ids", "status", "action"])
        self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY for parameter in parameters.values()))
        self.assertEqual(parameters["action"].default, "interrupt")

    def test_refusals_make_no_request(self):
        server = self.fixture()
        runs = self.runs(server)
        cases = [
            ("neither selector", {}),
            ("neither selector with an action", {"action": "rollback"}),
            ("both selectors", {"run_ids": ["r1"], "thread_id": "t1", "status": "pending"}),
            ("status with run ids", {"run_ids": ["r1"], "status": "pending"}),
            ("a thread without status", {"thread_id": "t1"}),
            ("a blank thread id", {"thread_id": "  ", "status": "pending"}),
            ("a non-string thread id", {"thread_id": 7, "status": "pending"}),
            ("a malformed thread id", {"thread_id": "\ud800", "status": "pending"}),
            ("an unknown status", {"thread_id": "t1", "status": "queued"}),
            ("a non-string status", {"thread_id": "t1", "status": 1}),
            ("an unknown action", {"run_ids": ["r1"], "action": "stop"}),
            ("a null action", {"run_ids": ["r1"], "action": None}),
            ("no run ids", {"run_ids": []}),
            ("101 run ids", {"run_ids": [f"r{index}" for index in range(101)]}),
            ("duplicate run ids", {"run_ids": ["r1", "r1"]}),
            ("a blank run id", {"run_ids": ["r1", " "]}),
            ("a run id the server trims to nothing", {"run_ids": ["\ufeff\u3000"]}),
            ("a thread id the server trims to nothing", {"thread_id": "\ufeff", "status": "all"}),
            ("an empty run id", {"run_ids": [""]}),
            ("a non-string run id", {"run_ids": [1]}),
            ("a malformed run id", {"run_ids": ["\udc00"]}),
            ("run ids as a string", {"run_ids": "r1"}),
            ("run ids as a set", {"run_ids": {"r1"}}),
            ("run ids as a generator", {"run_ids": (run_id for run_id in ["r1"])}),
        ]
        for name, options in cases:
            with self.subTest(name):
                self.error(lambda: runs.cancel_many(**options), "invalid_request")
        for name, call in [("an unknown keyword", lambda: runs.cancel_many(run_ids=["r1"], wait=True)),
                           ("a positional argument", lambda: runs.cancel_many(["r1"]))]:
            with self.subTest(name):
                with self.assertRaises(TypeError):
                    call()
        self.assertEqual(server.calls, [])

    def test_async_facade_returns_the_answer_and_refuses_alike(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        runs = importlib.import_module("omega_client.aio").AsyncClient(self.client(server)).runs
        async def run():
            self.assertEqual(await runs.cancel_many(thread_id="t1", status="pending", action="rollback"), RESULT)
            with self.assertRaises(self.error_type):
                await runs.cancel_many(run_ids=[])
        asyncio.run(run())
        self.assertEqual([call["body"] for call in server.calls], [{"threadId": "t1", "status": "pending", "action": "rollback"}])

    def test_server_refusal_keeps_details_without_retry(self):
        server = self.fixture([_helpers.json_reply({"error": {"code": "invalid_request", "message": "unknown field",
                                                          "details": {"path": "$.extra"}}}, 400)])
        error = self.error(lambda: self.runs(server).cancel_many(run_ids=["r1"]), "invalid_request", 400)
        self.assertEqual(error.details, {"path": "$.extra"})
        self.assertEqual(len(server.calls), 1)

    def test_result_type_is_exported(self):
        types = importlib.import_module("omega_client.types")
        self.assertIn("RunsCancelled", types.__all__)
        self.assertEqual(set(types.RunsCancelled.__annotations__), {"cancelled", "skipped"})


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(RunsCancelManyContracts(name) for name in sorted(RunsCancelManyContracts.__dict__) if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
            "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
