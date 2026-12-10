"""Thread search, list and count by thread ids, and search and list with select, over deterministic loopback HTTP;
no live providers.

ids and select travel comma-joined on GET /studio/v1/threads. Calls without them are unchanged. A malformed ids or
select is refused with invalid_request before any request, through the async facade too.
"""
import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import typing
import unittest
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("thread_ids_select_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply

THREADS = _helpers.BASE_PATH + "/studio/v1/threads"
THREAD = {"id": "thread_1", "entryId": "support", "name": "Ada", "metadata": {"team": "a"}, "status": "idle",
          "runs": [], "runCount": 0, "lastRunId": None, "lastRunStatus": None,
          "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z"}
PAGE = {"threads": [THREAD], "total": 1, "nextOffset": None}
SELECTED = {"threads": [{"id": "thread_1", "name": "Ada", "status": "idle"}], "total": 3, "nextOffset": 1}
SEARCH = {"ids": ["thread_1", "thread_2", "thread_1"], "select": ["name", "status", "name"], "metadata": {"team": "a"}, "limit": 1}
SEARCH_PATH = THREADS + "?metadata=%7B%22team%22%3A%22a%22%7D&ids=thread_1,thread_2&select=name,status&limit=1&offset=0"
HUNDRED = [f"t{index}" for index in range(100)]
MALFORMED_IDS = ["thread_1", [], ["a", ""], ["a", "  "], ["a", 1], ["a,b"], [f"t{index}" for index in range(101)], {"a": 1}]
MALFORMED_SELECT = ["name", [], ["name", "bogus"], [1], ["__proto__"], {"name": True}]
FIELDS = ["id", "entryId", "name", "metadata", "model", "status", "runs", "runCount", "lastRunId", "lastRunStatus",
          "createdAt", "updatedAt", "ttl", "extracted"]


class ThreadIdsSelectContracts(_helpers.RemoteClientTests):
    def threads(self, server):
        return self.client(server).threads

    def refused(self, operation):
        error = self.error(operation, "invalid_request")
        self.assertIsNone(error.status)
        return error

    def test_search_sends_ids_and_select_comma_joined_without_duplicates(self):
        server = self.fixture(responder=lambda call: json_reply(SELECTED))
        self.assertEqual(self.threads(server).search(**SEARCH), SELECTED["threads"])
        self.assertEqual([(call["method"], call["path"], call["has_body"]) for call in server.calls], [("GET", SEARCH_PATH, False)])

    def test_list_takes_ids_and_select_as_lists_or_tuples_and_count_takes_ids(self):
        server = self.fixture(responder=lambda call: json_reply({"count": 2} if call["method"] == "POST" else {**PAGE, "total": 2}))
        threads = self.threads(server)
        threads.list(ids=("a", "b"))
        threads.list(select=["id", "extracted", "model", "ttl"], extract={"t": "topic"})
        self.assertEqual(threads.count(entry="support", ids=["a", "b"]), 2)
        self.assertEqual([(call["method"], call["path"]) for call in server.calls], [
            ("GET", THREADS + "?ids=a,b"),
            ("GET", THREADS + "?select=id,extracted,model,ttl&extract=%7B%22t%22%3A%22topic%22%7D"),
            ("POST", THREADS + "/count")])
        self.assertEqual(server.calls[2]["body"], {"entry": "support", "ids": ["a", "b"]})

    def test_calls_without_ids_or_select_are_unchanged(self):
        server = self.fixture(responder=lambda call: json_reply({"count": 1} if call["method"] == "POST" else PAGE))
        threads = self.threads(server)
        threads.search(metadata={"team": "a"}, status="idle", sort_by="name")
        threads.list(entry="support", limit=5)
        threads.count(status="idle")
        self.assertEqual([(call["method"], call["path"]) for call in server.calls], [
            ("GET", THREADS + "?metadata=%7B%22team%22%3A%22a%22%7D&status=idle&limit=10&offset=0&sort=name"),
            ("GET", THREADS + "?entry=support&limit=5"),
            ("POST", THREADS + "/count")])
        self.assertEqual(server.calls[2]["body"], {"status": "idle"})

    def test_accepts_100_distinct_ids_and_101_with_a_duplicate(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.threads(server)
        threads.search(ids=HUNDRED)
        threads.list(ids=HUNDRED + ["t0"])
        self.assertEqual([parse_qs(urlsplit(call["path"]).query)["ids"][0] for call in server.calls], [",".join(HUNDRED)] * 2)

    def test_search_and_list_refuse_malformed_ids_and_select_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.threads(server)
        cases = [{"ids": value} for value in MALFORMED_IDS] + [{"select": value} for value in MALFORMED_SELECT]
        for filters in cases:
            for name, operation in (("search", threads.search), ("list", threads.list)):
                with self.subTest(method=name, filters=filters):
                    error = self.refused(lambda: operation(**filters))
                    self.assertRegex(str(error), "ids|select")
        self.assertEqual(server.calls, [])

    def test_count_refuses_malformed_ids_and_any_select_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        threads = self.threads(server)
        for value in MALFORMED_IDS:
            with self.subTest(ids=value):
                with self.assertRaises(ValueError):
                    threads.count(ids=value)
        with self.assertRaises(ValueError) as refused:
            threads.count(select=["name"])
        self.assertIn("select", str(refused.exception))
        self.assertEqual(server.calls, [])

    def test_select_fields_and_selected_thread_type(self):
        types = importlib.import_module("omega_client.types")
        self.assertEqual(list(types.THREAD_FIELDS), FIELDS)
        self.assertFalse(types.ThreadSelected.__total__)
        self.assertEqual(set(types.ThreadSelected.__annotations__), set(FIELDS))
        self.assertEqual(set(types.ThreadSelectedList.__annotations__), {"threads", "total", "nextOffset"})

    def test_list_and_search_with_select_are_typed_as_selected_lists(self):
        types = importlib.import_module("omega_client.types")
        threads = type(self.client(self.fixture()).threads)
        # list answers the page; search is LangGraph's form and answers the list of threads.
        forms = ((threads.list, typing.Union[types.ThreadList, types.ThreadSelectedList], [types.ThreadSelectedList, types.ThreadList]),
                 (threads.search, typing.Union[typing.List[types.Thread], typing.List[types.ThreadSelected]],
                  [typing.List[types.ThreadSelected], typing.List[types.Thread]]))
        for method, answer, overloads in forms:
            with self.subTest(method=method.__name__):
                self.assertEqual(typing.get_type_hints(method)["return"], answer)
                if hasattr(typing, "get_overloads"):
                    returns = [typing.get_type_hints(overload)["return"] for overload in typing.get_overloads(method)]
                    self.assertEqual(returns, overloads)

    def test_async_facade_forwards_ids_and_select_and_refuses_a_bad_select(self):
        server = self.fixture(responder=lambda call: json_reply(SELECTED))
        threads = importlib.import_module("omega_client.aio").AsyncClient(self.client(server)).threads

        async def run():
            with self.assertRaises(self.error_type) as caught:
                await threads.search(ids=["a"], select=["bogus"])
            self.assertEqual(caught.exception.code, "invalid_request")
            self.assertEqual(server.calls, [])
            self.assertEqual(await threads.search(**SEARCH), SELECTED["threads"])

        asyncio.run(run())
        self.assertEqual([call["path"] for call in server.calls], [SEARCH_PATH])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ThreadIdsSelectContracts(name) for name in sorted(ThreadIdsSelectContracts.__dict__)
                              if name.startswith("test_"))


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
