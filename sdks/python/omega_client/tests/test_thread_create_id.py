"""Deterministic transport contracts; no provider or external HTTP calls."""
import argparse
import asyncio
import json
import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from omega_client import connect
from omega_client.aio import AsyncClient

class ThreadCreateIdTests(unittest.TestCase):
    def fixture(self):
        calls = []
        client = connect("https://agent.example", token="synthetic-token")
        def request(*args, **kwargs):
            calls.append((args, kwargs))
            return {"id": "chosen"}
        client.request = request
        return client, calls

    def test_sync_maps_keywords_and_preserves_body_and_key(self):
        client, calls = self.fixture()
        body = {"name": "original", "metadata": {"x": 1}}
        try:
            result = client.threads.create(body, thread_id="chosen", if_exists="do_nothing", idempotency_key="key")
        except TypeError as error:
            self.fail("threads.create must support caller id and conflict policy: " + str(error))
        self.assertEqual(result, {"id": "chosen"})
        self.assertEqual(calls[0][0], ("POST", "/studio/v1/threads", {**body, "threadId": "chosen", "ifExists": "do_nothing"}, {"idempotency-key": "key"}))
        self.assertEqual(body, {"name": "original", "metadata": {"x": 1}})

    def test_invalid_body_options_are_refused_before_dispatch(self):
        for body in [{"threadId": "ok", "ifExists": "ignore"}, {"ifExists": "raise"},
                     {"threadId": ""}, {"threadId": "-bad"}, {"threadId": ".bad"},
                     {"threadId": "bad/id"}, {"threadId": "a\n"}, {"threadId": "a" * 129},
                     {"threadId": None}, {"threadId": 1}, {"threadId": "ok", "ifExists": None}]:
            with self.subTest(body=body):
                client, calls = self.fixture()
                with self.assertRaises((ValueError, TypeError)):
                    client.threads.create(body)
                self.assertEqual(calls, [])

    def test_async_maps_options_and_refuses_before_dispatch(self):
        async def check():
            client, calls = self.fixture()
            threads = AsyncClient(client).threads
            try:
                result = await threads.create(thread_id="chosen", if_exists="raise")
            except TypeError as error:
                self.fail("async threads.create must support caller id and conflict policy: " + str(error))
            self.assertEqual(result, {"id": "chosen"})
            self.assertEqual(calls[0][0][2], {"threadId": "chosen", "ifExists": "raise"})
            for options in [{"thread_id": "bad/id"}, {"if_exists": "do_nothing"}, {"thread_id": "ok", "if_exists": "bad"}]:
                with self.assertRaises((ValueError, TypeError)):
                    await threads.create(**options)
            self.assertEqual(len(calls), 1)
        asyncio.run(check())

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(ThreadCreateIdTests))
    if args.report is not None:
        report = {"evidence": "deterministic-mocked-transport", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {"PASS": result.testsRun - len(result.failures) - len(result.errors) - len(result.skipped),
                             "FAIL": len(result.failures), "ERROR": len(result.errors), "SKIP": len(result.skipped)}}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
