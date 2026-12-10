"""Thread prune contracts over deterministic loopback HTTP; no live providers."""
import argparse
import asyncio
import json
import importlib
import importlib.util
import inspect
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("prune_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
RESULT = {"deleted": [{"threadId": "a", "deletedRunIds": ["r"], "keptRunIds": []}],
          "skipped": [{"threadId": "b", "code": "thread_busy"}], "prunedCount": 1}


class ThreadPruneContracts(_helpers.RemoteClientTests):
    def test_prune_posts_ids_and_default_strategy_and_preserves_result(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        threads = self.client(server).threads
        self.assertEqual(threads.prune(["a", "b"]), RESULT)
        self.assertEqual(len(server.calls), 1)
        call = server.calls[0]
        self.assertEqual((call["method"], call["path"]), ("POST", _helpers.BASE_PATH + "/studio/v1/threads/prune"))
        self.assertEqual(call["body"], {"threadIds": ["a", "b"], "strategy": "delete"})
        self.assertIs(inspect.signature(threads.prune).parameters["strategy"].kind, inspect.Parameter.KEYWORD_ONLY)

    def test_prune_refuses_malformed_arguments_without_requests(self):
        server = self.fixture()
        threads = self.client(server).threads
        self.assertTrue(callable(getattr(threads, "prune", None)))
        for ids, options in [([], {}), ([str(i) for i in range(101)], {}), (["a", "a"], {}),
                             ([1], {}), ([""], {}), (["\ud800"], {}), ("a", {}), (["a"], {"strategy": "keep_oldest"}),
                             (["a"], {"strategy": None}), (["a"], {"extra": True})]:
            with self.subTest(ids=ids, options=options):
                with self.assertRaises((ValueError, TypeError)):
                    threads.prune(ids, **options)
        self.assertEqual(server.calls, [])

    def test_prune_accepts_100_ids_and_explicit_delete(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        self.assertEqual(self.client(server).threads.prune([str(i) for i in range(100)], strategy="delete"), RESULT)
        self.assertEqual(len(server.calls), 1)

    def test_prune_async_facade_preserves_result_and_validation(self):
        server = self.fixture([_helpers.json_reply(RESULT)])
        threads = importlib.import_module("omega_client.aio").AsyncClient(self.client(server)).threads
        async def run():
            self.assertEqual(await threads.prune(["a", "b"]), RESULT)
            with self.assertRaises(ValueError):
                await threads.prune([])
        asyncio.run(run())
        self.assertEqual(len(server.calls), 1)

    def test_prune_preserves_server_errors_without_retry(self):
        server = self.fixture([_helpers.json_reply({"error": {"code": "invalid_request", "message": "Invalid strategy",
                                                          "details": {"field": "strategy"}}}, 400)])
        error = self.error(lambda: self.client(server).threads.prune(["a"]), "invalid_request", 400)
        self.assertEqual(error.details, {"field": "strategy"})
        self.assertEqual(len(server.calls), 1)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ThreadPruneContracts(name) for name in sorted(ThreadPruneContracts.__dict__) if name.startswith("test_"))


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
