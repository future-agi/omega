"""threads.prune with LangGraph's strategy keep_latest over deterministic loopback HTTP; no live providers."""
import argparse
import asyncio
import importlib
import json
import sys
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers

RESULT = {"deleted": [], "skipped": [{"threadId": "b", "code": "checkpoint_not_prunable"}], "prunedCount": 1,
          "pruned": [{"threadId": "a", "checkpointId": "cp-3", "deletedRunIds": ["r1"], "keptRunIds": [],
                      "removedCheckpoints": 4, "keptCheckpoints": 1}]}
PATH = helpers.BASE_PATH + "/studio/v1/threads/prune"


class ThreadPruneKeepLatestContracts(helpers.RemoteClientTests):
    def test_sends_keep_latest_and_returns_the_whole_answer(self):
        server = self.fixture([helpers.json_reply(RESULT)])
        self.assertEqual(self.client(server).threads.prune(["a", "b"], strategy="keep_latest"), RESULT)
        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls],
                         [("POST", PATH, {"threadIds": ["a", "b"], "strategy": "keep_latest"})])

    def test_delete_stays_the_default(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(RESULT))
        threads = self.client(server).threads
        threads.prune(["a"])
        threads.prune(["a"], strategy="delete")
        self.assertEqual([call["body"] for call in server.calls], [{"threadIds": ["a"], "strategy": "delete"}] * 2)

    def test_another_strategy_is_refused_before_any_request(self):
        server = self.fixture()
        threads = self.client(server).threads
        for strategy in ("keep_oldest", "KEEP_LATEST", "", "keep latest", None, 1):
            with self.subTest(strategy=strategy):
                with self.assertRaises(ValueError):
                    threads.prune(["a"], strategy=strategy)
        self.assertEqual(server.calls, [])

    def test_async_facade_sends_keep_latest(self):
        server = self.fixture([helpers.json_reply(RESULT)])
        asynchronous = importlib.import_module("omega_client.aio").AsyncClient(self.client(server))
        self.assertEqual(asyncio.run(asynchronous.threads.prune(["a"], strategy="keep_latest")), RESULT)
        self.assertEqual(server.calls[0]["body"], {"threadIds": ["a"], "strategy": "keep_latest"})


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ThreadPruneKeepLatestContracts(name) for name in ThreadPruneKeepLatestContracts.__dict__
                              if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases)
                       for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
