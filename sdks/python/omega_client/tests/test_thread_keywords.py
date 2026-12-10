"""LangGraph's thread keywords on threads.create and threads.update: metadata, graph_id, ttl and supersteps.

Deterministic transport contracts; no provider or external HTTP calls.
"""
import argparse
import asyncio
import json
import sys
import unittest
from pathlib import Path
from types import MappingProxyType
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from omega_client import connect
from omega_client.aio import AsyncClient

THREADS = "/studio/v1/threads"


class ThreadKeywordTests(unittest.TestCase):
    def fixture(self):
        calls = []
        client = connect("https://agent.example", token="synthetic-token")
        def request(*args, **kwargs):
            calls.append((args, kwargs))
            return {"id": "thread-1"}
        client.request = request
        return client, calls

    def test_create_sends_each_keyword(self):
        cases = [
            ({"metadata": {"team": "a"}}, {"metadata": {"team": "a"}}),
            ({"metadata": MappingProxyType({"team": "b"})}, {"metadata": {"team": "b"}}),
            ({"graph_id": "support-bot"}, {"entryId": "support-bot"}),
            ({"ttl": 30}, {"ttl": {"strategy": "delete", "ttlMinutes": 30}}),
            ({"ttl": 1}, {"ttl": {"strategy": "delete", "ttlMinutes": 1}}),
            ({"ttl": 525600}, {"ttl": {"strategy": "delete", "ttlMinutes": 525600}}),
            ({"ttl": {"strategy": "delete", "ttl": 45}}, {"ttl": {"strategy": "delete", "ttlMinutes": 45}}),
            ({"ttl": {"ttl": 15}}, {"ttl": {"strategy": "delete", "ttlMinutes": 15}}),
            ({"ttl": MappingProxyType({"strategy": "delete", "ttl": 20})}, {"ttl": {"strategy": "delete", "ttlMinutes": 20}}),
            ({"metadata": {"x": 1}, "graph_id": "support-bot", "ttl": 5, "thread_id": "chosen"},
             {"threadId": "chosen", "metadata": {"x": 1}, "entryId": "support-bot", "ttl": {"strategy": "delete", "ttlMinutes": 5}}),
        ]
        for keywords, payload in cases:
            with self.subTest(keywords=keywords):
                client, calls = self.fixture()
                self.assertEqual(client.threads.create(**keywords), {"id": "thread-1"})
                self.assertEqual(calls, [(("POST", THREADS, payload, {}), {})])
                self.assertEqual(json.dumps(calls[0][0][2]), json.dumps(payload))

    def test_create_keywords_follow_the_body_and_leave_it_unchanged(self):
        client, calls = self.fixture()
        body = {"name": "kept"}
        client.threads.create(body, metadata={"a": 1}, ttl=2, idempotency_key="key")
        self.assertEqual(calls[0][0], ("POST", THREADS, {"name": "kept", "metadata": {"a": 1}, "ttl": {"strategy": "delete", "ttlMinutes": 2}}, {"idempotency-key": "key"}))
        self.assertEqual(body, {"name": "kept"})

    def test_none_keywords_send_nothing_and_body_only_calls_are_unchanged(self):
        bodies = [None, {}, {"entryId": "support-bot", "metadata": {"x": 1}, "name": "n"},
                  {"ttl": {"strategy": "delete", "ttlMinutes": 10}}, {"ttl": {"ttlMinutes": 10, "strategy": "delete"}, "model": None}]
        for body in bodies:
            with self.subTest(body=body):
                client, calls = self.fixture()
                client.threads.create(body, metadata=None, graph_id=None, ttl=None, supersteps=None)
                self.assertEqual(calls, [(("POST", THREADS, {} if body is None else body, {}), {})])
                self.assertEqual(json.dumps(calls[0][0][2]), json.dumps({} if body is None else body))

    def test_create_refusals_send_nothing(self):
        RANGE, STRATEGY, MAPPING, BOTH = "1 to 525600", "strategy is delete", "A ttl mapping is", "not both"
        cases = [
            ({"ttl": 0}, {}, RANGE), ({"ttl": 525601}, {}, RANGE), ({"ttl": -5}, {}, RANGE), ({"ttl": 1.0}, {}, RANGE),
            ({"ttl": True}, {}, RANGE), ({"ttl": "5"}, {}, RANGE),
            ({"ttl": {"strategy": "keep_latest", "ttl": 5}}, {}, STRATEGY), ({"ttl": {"strategy": "delete"}}, {}, MAPPING),
            ({"ttl": {"strategy": "delete", "ttl": 2.5}}, {}, RANGE), ({"ttl": {"strategy": "delete", "ttl": False}}, {}, RANGE),
            ({"ttl": {"strategy": "delete", "ttl": 0}}, {}, RANGE), ({"ttl": {"strategy": "delete", "ttl": 5, "extra": 1}}, {}, MAPPING),
            ({"ttl": {"strategy": None, "ttl": 5}}, {}, STRATEGY), ({"ttl": [5]}, {}, RANGE),
            ({"graph_id": ""}, {}, "graph_id is the entry id"), ({"graph_id": 4}, {}, "graph_id is the entry id"),
            ({"metadata": [1]}, {}, "metadata is a JSON object"), ({"metadata": "x"}, {}, "metadata is a JSON object"),
            ({"supersteps": [{"updates": []}]}, {}, "not supported by this server"), ({"supersteps": []}, {}, "not supported by this server"),
            ({"ttl": {"ttlMinutes": 5}}, {}, MAPPING), ({"ttl": {"ttlMinutes": 5, "ttl": 5, "strategy": "delete"}}, {}, MAPPING),
            ({"graph_id": "not an id!"}, {}, "graph_id is the entry id"), ({"graph_id": ".hidden"}, {}, "graph_id is the entry id"),
            ({"graph_id": "a" * 65}, {}, "graph_id is the entry id"),
            ({"metadata": {"a": 1}}, {"metadata": {"b": 2}}, BOTH), ({"graph_id": "a"}, {"entryId": "a"}, BOTH), ({"ttl": 5}, {"ttl": {"ttl": 3}}, BOTH),
        ]
        for keywords, body, message in cases:
            with self.subTest(keywords=keywords, body=body):
                client, calls = self.fixture()
                with self.assertRaises(ValueError) as caught:
                    client.threads.create(body, **keywords)
                self.assertIn(message, str(caught.exception))
                self.assertEqual(calls, [])

    def test_a_non_object_create_body_is_a_type_error(self):
        client, calls = self.fixture()
        with self.assertRaises(TypeError):
            client.threads.create(["name"])
        self.assertEqual(calls, [])

    def test_a_body_ttl_is_mapped_and_checked_like_the_keyword(self):
        sent = [
            ("create", {"ttl": 5}, {"ttl": {"strategy": "delete", "ttlMinutes": 5}}),
            ("create", {"name": "n", "ttl": {"strategy": "delete", "ttl": 5}}, {"name": "n", "ttl": {"strategy": "delete", "ttlMinutes": 5}}),
            ("create", {"ttl": {"ttl": 8}}, {"ttl": {"strategy": "delete", "ttlMinutes": 8}}),
            ("create", {"ttl": {"ttlMinutes": 10, "strategy": "delete"}}, {"ttl": {"ttlMinutes": 10, "strategy": "delete"}}),
            ("update", {"ttl": 6}, {"ttl": {"strategy": "delete", "ttlMinutes": 6}}),
            ("update", {"ttl": {"strategy": "delete", "ttl": 7}, "name": "n"}, {"ttl": {"strategy": "delete", "ttlMinutes": 7}, "name": "n"}),
            ("update", {"ttl": None}, {"ttl": None}),
        ]
        for method, body, payload in sent:
            with self.subTest(method=method, body=body):
                client, calls = self.fixture()
                if method == "create":
                    client.threads.create(body)
                    self.assertEqual(calls, [(("POST", THREADS, payload, {}), {})])
                else:
                    client.threads.update("thread-1", body)
                    self.assertEqual(calls, [(("PATCH", f"{THREADS}/thread-1", payload), {})])
                self.assertEqual(json.dumps(calls[0][0][2]), json.dumps(payload))
        refused = [
            ("create", {"ttl": 0}, "1 to 525600"), ("create", {"ttl": 525601}, "1 to 525600"), ("create", {"ttl": True}, "1 to 525600"),
            ("create", {"ttl": {"strategy": "delete", "ttl": 0}}, "1 to 525600"), ("create", {"ttl": {"strategy": "keep_latest", "ttl": 5}}, "strategy is delete"),
            ("create", {"ttl": None}, "ttl"), ("create", {"ttl": {"ttlMinutes": 5}}, "A ttl mapping is"), ("update", {"ttl": 0}, "1 to 525600"), ("update", {"ttl": {"strategy": "archive", "ttl": 5}}, "strategy is delete"),
        ]
        for method, body, message in refused:
            with self.subTest(method=method, body=body):
                client, calls = self.fixture()
                with self.assertRaises(ValueError) as caught:
                    if method == "create":
                        client.threads.create(body)
                    else:
                        client.threads.update("thread-1", body)
                self.assertIn(message, str(caught.exception))
                self.assertEqual(calls, [])

    def test_update_sends_each_keyword_and_body_only_calls_are_unchanged(self):
        cases = [
            ((None,), {"metadata": {"a": 1}}, {"metadata": {"a": 1}}),
            ((None,), {"ttl": 60}, {"ttl": {"strategy": "delete", "ttlMinutes": 60}}),
            (({"name": "n"},), {"ttl": {"strategy": "delete", "ttl": 7}}, {"name": "n", "ttl": {"strategy": "delete", "ttlMinutes": 7}}),
            (({"ttl": None},), {}, {"ttl": None}),
            (({"ttl": None},), {"metadata": None, "ttl": None}, {"ttl": None}),
            (({"name": "n", "model": None},), {}, {"name": "n", "model": None}),
            ((), {"metadata": {"b": 2}, "ttl": 3}, {"metadata": {"b": 2}, "ttl": {"strategy": "delete", "ttlMinutes": 3}}),
        ]
        for args, keywords, payload in cases:
            with self.subTest(args=args, keywords=keywords):
                client, calls = self.fixture()
                self.assertEqual(client.threads.update("thread-1", *args, **keywords), {"id": "thread-1"})
                self.assertEqual(calls, [(("PATCH", f"{THREADS}/thread-1", payload), {})])
                self.assertEqual(json.dumps(calls[0][0][2]), json.dumps(payload))

    def test_update_refusals_send_nothing(self):
        NOTHING, RANGE, BOTH = "needs a name, metadata, model or ttl", "1 to 525600", "not both"
        cases = [((None,), {}, NOTHING), (({},), {}, NOTHING), ((), {}, NOTHING), ((None,), {"metadata": None, "ttl": None}, NOTHING),
                 ((None,), {"ttl": 0}, RANGE), ((None,), {"ttl": True}, RANGE),
                 ((None,), {"ttl": {"strategy": "archive", "ttl": 5}}, "strategy is delete"),
                 (({"ttl": None},), {"ttl": 5}, BOTH), (({"metadata": {}},), {"metadata": {"a": 1}}, BOTH),
                 ((None,), {"metadata": 3}, "metadata is a JSON object")]
        for args, keywords, message in cases:
            with self.subTest(args=args, keywords=keywords):
                client, calls = self.fixture()
                with self.assertRaises(ValueError) as caught:
                    client.threads.update("thread-1", *args, **keywords)
                self.assertIn(message, str(caught.exception))
                self.assertEqual(calls, [])
        client, calls = self.fixture()
        with self.assertRaises(TypeError):
            client.threads.update("thread-1", ["name"])
        self.assertEqual(calls, [])

    def test_async_facade_takes_the_same_keywords(self):
        async def check():
            client, calls = self.fixture()
            threads = AsyncClient(client).threads
            await threads.create(graph_id="support-bot", metadata={"a": 1}, ttl={"strategy": "delete", "ttl": 9})
            await threads.update("thread-1", ttl=11)
            for call, message in ((lambda: threads.create(ttl=0), "1 to 525600"), (lambda: threads.create(supersteps=[]), "not supported by this server"),
                                  (lambda: threads.update("thread-1"), "needs a name, metadata, model or ttl")):
                with self.assertRaises(ValueError) as caught:
                    await call()
                self.assertIn(message, str(caught.exception))
            self.assertEqual([call[0] for call in calls], [
                ("POST", THREADS, {"metadata": {"a": 1}, "entryId": "support-bot", "ttl": {"strategy": "delete", "ttlMinutes": 9}}, {}),
                ("PATCH", f"{THREADS}/thread-1", {"ttl": {"strategy": "delete", "ttlMinutes": 11}}),
            ])
        asyncio.run(check())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(ThreadKeywordTests))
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
