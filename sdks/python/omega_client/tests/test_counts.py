"""LangGraph's thread and cron count names over deterministic loopback HTTP.

threads.count and crons.count each post once to their count route
(/studio/v1/threads/count, /studio/v1/crons/count), or pages /studio/v1/crons/search for unbound crons.
Neither retries. This is protocol simulation, not a native-agent acceptance test. No model or
external API is used.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import typing
import unittest
from urllib.parse import parse_qs, urlsplit

# A 401 adds the next step after the server's message; every other refusal keeps the message as sent.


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
BASE_PATH = _helpers.BASE_PATH

THREADS = BASE_PATH + "/studio/v1/threads"
CRONS = BASE_PATH + "/studio/v1/crons"
CRON_COUNT = CRONS + "/count"
CRON_SEARCH = CRONS + "/search"
THREAD_COUNT = {"count": 27}
CRON_LIST = {"crons": [
    {"id": "c1", "entry": "echo", "threadId": None},
    {"id": "c2", "entry": "echo", "threadId": "t/1"},
    {"id": "c3", "entry": "echo-more", "threadId": None},
    {"id": "c4", "entry": "Echo", "threadId": "t/1"},
    {"id": "c5", "entry": "echo", "threadId": "t/10"},
    {"id": "c6", "entry": "echo", "threadId": ""},
    {"id": "c7", "entry": "café /?&", "threadId": "t/1"},
], "limit": 100}


def cron_server(crons):
    """Answer cron count and search as the server does, filtering on the body's own fields."""
    def respond(call):
        body = call["body"] or {}
        matches = [cron for cron in crons if all(field not in body or field in cron and cron[field] == body[field]
                                                 for field in ("entry", "threadId", "paused"))]
        if call["path"] == CRON_COUNT:
            return json_reply({"count": len(matches)})
        offset, limit = body.get("offset", 0), body.get("limit", 10)
        return json_reply({"crons": matches[offset:offset + limit], "total": len(matches)})
    return respond


def decoded(call):
    """The call's path and its query, one value per name."""
    parts = urlsplit(call["path"])
    query = parse_qs(parts.query, keep_blank_values=True)
    for values in query.values():
        assert len(values) == 1, query
    return parts.path, {name: values[0] for name, values in query.items()}


class CountContracts(_helpers.RemoteClientTests):
    def assert_read(self, call, client, path):
        self.assertEqual((call["method"], call["path"], call["has_body"]), ("GET", path, False))
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("content-type", "idempotency-key", "prefer", "last-event-id"):
            self.assertNotIn(header, call["headers"])

    def assert_post(self, call, client, path, body):
        self.assertEqual((call["method"], call["path"], call["body"]), ("POST", path, body))
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("content-type"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("idempotency-key", "prefer", "last-event-id"):
            self.assertNotIn(header, call["headers"])

    def async_client(self, client):
        return importlib.import_module("omega_client.aio").AsyncClient(client)

    def test_langgraph_count_names_have_typed_signatures_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        asynchronous = self.async_client(client)
        for facade in (client, asynchronous):
            threads = inspect.signature(facade.threads.count).parameters
            self.assertEqual(list(threads), ["filters"])
            self.assertIs(threads["filters"].kind, inspect.Parameter.VAR_KEYWORD)
            crons = inspect.signature(facade.crons.count).parameters
            self.assertEqual(list(crons), ["entry", "thread_id", "paused", "enabled", "metadata", "assistant_id"])
            self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY for parameter in crons.values()))
            self.assertIsNone(crons["entry"].default)
            self.assertIsNotNone(crons["thread_id"].default)
            self.assertIsNot(crons["thread_id"].default, inspect.Parameter.empty)
            self.assertIsNone(crons["paused"].default)
            self.assertIs(typing.get_type_hints(facade.threads.count)["return"], int)
            self.assertIs(typing.get_type_hints(facade.crons.count)["return"], int)
        self.assertTrue(inspect.iscoroutinefunction(asynchronous.threads.count))
        self.assertTrue(inspect.iscoroutinefunction(asynchronous.crons.count))
        self.assertEqual(server.calls, [])

    def assert_count(self, call, client, body):
        self.assertEqual((call["method"], call["path"], call["body"], call["has_body"]), ("POST", THREADS + "/count", body, True))
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("content-type"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("idempotency-key", "prefer", "last-event-id"):
            self.assertNotIn(header, call["headers"])

    def test_threads_count_posts_to_the_count_route_and_returns_count(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        result = client.threads.count()
        self.assertEqual(result, 27)
        self.assertIs(type(result), int)
        self.assertEqual(len(server.calls), 1)
        self.assert_count(server.calls[0], client, {})

    def test_threads_count_sends_every_filter_the_count_route_takes_without_mutating_them(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        filters = {"search": "Hello café, again /?&", "entry": "echo /?&", "status": "interrupted",
                   "metadata": {"team": "ops", "tier": 2, "urgent": True, "tags": ["a", "b"]}, "ids": ["t1", "t2"]}
        original = json.loads(json.dumps(filters))
        self.assertEqual(client.threads.count(**filters), THREAD_COUNT["count"])
        self.assertEqual(len(server.calls), 1)
        self.assert_count(server.calls[0], client, original)
        self.assertEqual(filters, original)

    def test_threads_count_omits_none_filters_and_keeps_empty_filters(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        client.threads.count(search=None, entry=None, status=None, metadata=None, ids=None)
        client.threads.count(search="", metadata={})
        self.assert_count(server.calls[0], client, {})
        self.assert_count(server.calls[1], client, {"search": "", "metadata": {}})

    def test_threads_count_accepts_zero_and_large_counts(self):
        counts = [0, 1, 2 ** 63]
        server = self.fixture([json_reply({"count": count}) for count in counts])
        client = self.client(server)
        for count in counts:
            result = client.threads.count()
            self.assertIs(type(result), int)
            self.assertEqual(result, count)
        self.assertEqual(len(server.calls), len(counts))

    def test_threads_count_refuses_list_only_and_unknown_keys_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        for field in ("limit", "offset", "sort", "order", "select", "extract", "unknown"):
            for value in (None, 0, 1, "name", False):
                with self.subTest(field=field, value=value):
                    with self.assertRaises(ValueError):
                        client.threads.count(status="idle", **{field: value})
                    self.assertEqual(server.calls, [])

    def test_threads_count_sends_values_in_the_body(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        self.assertEqual(client.threads.count(values={"phase": "review"}, status="idle"), THREAD_COUNT["count"])
        self.assert_count(server.calls[0], client, {"values": {"phase": "review"}, "status": "idle"})

    def test_threads_count_refuses_badly_typed_filters_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        for filters in ({"search": 7}, {"entry": 7}, {"status": 7}, {"metadata": []}, {"metadata": "x"},
                        {"ids": "t1"}, {"ids": []}, {"ids": [7]}):
            with self.subTest(filters=filters):
                with self.assertRaises(ValueError):
                    client.threads.count(**filters)
                self.assertEqual(server.calls, [])

    def test_threads_count_refuses_ids_the_server_would_refuse_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        many = [f"thread_{index}" for index in range(101)]
        for ids in (["bad id"], [""], [".hidden"], ["-dash"], ["a" * 129], ["thread_1", "bad/id"], many):
            with self.subTest(ids=ids[:2]):
                with self.assertRaises(ValueError):
                    client.threads.count(ids=ids)
                self.assertEqual(server.calls, [])

    def test_threads_count_accepts_exactly_100_distinct_ids_and_duplicates_do_not_count(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT))
        client = self.client(server)
        hundred = [f"thread_{index}" for index in range(100)]
        client.threads.count(ids=hundred)
        client.threads.count(ids=hundred + hundred)
        self.assertEqual(len(server.calls), 2)

    def test_threads_count_keeps_a_server_refusal(self):
        server = self.fixture([json_reply({"error": {"code": "invalid_request", "message": "ids must be a list", "details": {"field": "ids"}}}, status=400)])
        client = self.client(server)
        error = self.error(lambda: client.threads.count(status="unheard-of"), "invalid_request", 400)
        self.assertEqual(len(server.calls), 1)

    def test_threads_count_rejects_missing_or_malformed_counts(self):
        bodies = [None, [], 7, "count", {}, {"total": 3}, {"__proto__": {"count": 3}}]
        bodies += [{"count": count} for count in (None, True, False, -1, 1.0, 1.5, "3", [], {})]
        for body in bodies:
            with self.subTest(body=body):
                server = self.fixture([json_reply(body), json_reply(THREAD_COUNT)])
                client = self.client(server)
                error = self.error(client.threads.count, "invalid_response")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_count(server.calls[0], client, {})

    def test_crons_count_posts_once_and_returns_the_server_count(self):
        server = self.fixture([json_reply({"count": 31, "limit": 1})])
        client = self.client(server)
        result = client.crons.count()
        self.assertIs(type(result), int)
        self.assertEqual(result, 31)
        self.assertEqual(len(server.calls), 1)
        self.assert_post(server.calls[0], client, CRON_COUNT, {})

    def test_crons_count_matches_entry_and_thread_id_exactly(self):
        server = self.fixture(responder=cron_server(CRON_LIST["crons"]))
        client = self.client(server)
        cases = [({}, 7), ({"entry": None}, 7), ({"entry": "echo"}, 4), ({"entry": "Echo"}, 1),
                 ({"entry": "ech"}, 0), ({"entry": "missing"}, 0), ({"entry": "café /?&"}, 1),
                 ({"thread_id": "t/1"}, 3), ({"thread_id": None}, 2),
                 ({"thread_id": "t"}, 0), ({"thread_id": "T/1"}, 0),
                 ({"entry": "echo", "thread_id": None}, 1),
                 ({"entry": "echo", "thread_id": "t/1"}, 1),
                 ({"entry": "Echo", "thread_id": None}, 0)]
        for options, expected in cases:
            with self.subTest(options=options):
                result = client.crons.count(**options)
                self.assertIs(type(result), int)
                self.assertEqual(result, expected)
                call = server.calls[-1]
                if options.get("thread_id", "") is None:
                    body = {"sortBy": "createdAt", "sortOrder": "asc", "limit": 100, "offset": 0,
                            **({"entry": options["entry"]} if options.get("entry") else {})}
                    self.assert_post(call, client, CRON_SEARCH, body)
                else:
                    body = {key: value for key, value in (("entry", options.get("entry")),
                            ("threadId", options.get("thread_id"))) if value is not None}
                    self.assert_post(call, client, CRON_COUNT, body)
        self.assertEqual(len(server.calls), len(cases))

    def test_crons_count_returns_zero_for_an_empty_list(self):
        server = self.fixture(responder=cron_server([]))
        client = self.client(server)
        self.assertEqual(client.crons.count(), 0)
        self.assertEqual(client.crons.count(entry="echo", thread_id=None), 0)
        self.assertEqual(len(server.calls), 2)

    def test_crons_count_only_matches_fields_present_on_the_cron(self):
        crons = [
            {"entry": "echo", "threadId": None},
            {"entry": "echo"},
            {"threadId": None},
            {"__proto__": {"entry": "echo", "threadId": None}},
            {"entryId": "echo", "thread_id": None},
        ]
        server = self.fixture(responder=cron_server(crons))
        client = self.client(server)
        self.assertEqual(client.crons.count(entry="echo", thread_id=None), 1)
        self.assertEqual(client.crons.count(entry="echo"), 2)
        self.assertEqual(client.crons.count(thread_id=None), 2)
        self.assertEqual(len(server.calls), 3)

    def test_crons_count_refuses_invalid_filters_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(CRON_LIST))
        client = self.client(server)
        cases = ([{"entry": value} for value in ("", 0, 1, True, False, [], {}, b"echo")] +
                 [{"thread_id": value} for value in ("", 0, 1, True, False, [], {}, b"t1")] +
                 [{"paused": value} for value in (0, 1, "true", [], {})])
        for options in cases:
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    client.crons.count(**options)
                self.assertEqual(server.calls, [])

    def test_crons_count_rejects_a_malformed_count_answer(self):
        bodies = [None, [], {}, {"__proto__": {"count": 1}}, {"count": None}, {"count": -1},
                  {"count": True}, {"count": 1.5}, {"count": "1"}, CRON_LIST]
        for body in bodies:
            with self.subTest(body=body):
                server = self.fixture([json_reply(body), json_reply({"count": 1})])
                client = self.client(server)
                error = self.error(client.crons.count, "invalid_response")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_post(server.calls[0], client, CRON_COUNT, {})

    def test_counts_preserve_server_refusals_and_never_retry(self):
        for resource, path, success in (("threads", THREADS + "/count", THREAD_COUNT),
                                        ("crons", CRON_COUNT, {"count": 1})):
            for status, code in ((401, "unauthorized"), (403, "forbidden"), (422, "invalid_filter"),
                                 (503, "temporarily_unavailable")):
                with self.subTest(resource=resource, status=status):
                    body = {"error": {"code": code, "message": "The count is refused.", "details": {"reason": "test"}}}
                    server = self.fixture([json_reply(body, status), json_reply(success)])
                    client = self.client(server)
                    error = self.error(getattr(client, resource).count, code, status)
                    self.assertEqual(str(error), _helpers.refused_token(server.calls[0]) if status == 401 else "The count is refused.")
                    self.assertEqual(error.details, {"reason": "test"})
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)
                    if resource == "crons":
                        self.assert_post(server.calls[0], client, path, {})
                    else:
                        self.assert_count(server.calls[0], client, {})

    def test_counts_never_retry_a_disconnect_or_truncated_body(self):
        for resource, success in (("threads", THREAD_COUNT), ("crons", CRON_LIST)):
            for failure in ("disconnect", "truncated_body"):
                with self.subTest(resource=resource, failure=failure):
                    reply = {"disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"total":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(success)])
                    client = self.client(server)
                    error = self.error(getattr(client, resource).count, "network_error")
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)

    def test_async_counts_preserve_results_filters_and_single_reads(self):
        crons = cron_server(CRON_LIST["crons"])
        server = self.fixture(responder=lambda call: json_reply(THREAD_COUNT) if call["path"].startswith(THREADS)
                              else crons(call))
        client = self.client(server)
        asynchronous = self.async_client(client)

        async def exercise():
            results = [await asynchronous.threads.count(metadata={"team": "ops"}, status="idle"),
                       await asynchronous.crons.count(entry="echo"),
                       await asynchronous.crons.count(entry="echo", thread_id=None),
                       await asynchronous.crons.count(thread_id="t/1")]
            self.assertEqual(results, [27, 4, 1, 3])
            self.assertTrue(all(type(result) is int for result in results))

        asyncio.run(exercise())
        self.assertEqual(len(server.calls), 4)
        self.assert_count(server.calls[0], client, {"metadata": {"team": "ops"}, "status": "idle"})
        self.assert_post(server.calls[1], client, CRON_COUNT, {"entry": "echo"})
        self.assert_post(server.calls[2], client, CRON_SEARCH, {"entry": "echo", "sortBy": "createdAt",
                                                                     "sortOrder": "asc", "limit": 100, "offset": 0})
        self.assert_post(server.calls[3], client, CRON_COUNT, {"threadId": "t/1"})

    def test_async_counts_refuse_invalid_options_before_any_request(self):
        server = self.fixture()
        asynchronous = self.async_client(self.client(server))

        async def exercise():
            for field in ("limit", "offset", "sort", "order", "select", "extract"):
                with self.assertRaises(ValueError):
                    await asynchronous.threads.count(**{field: None})
            for options in ({"entry": ""}, {"entry": 1}, {"thread_id": False}, {"thread_id": []},
                            {"thread_id": ""}, {"paused": 1}):
                with self.assertRaises(ValueError):
                    await asynchronous.crons.count(**options)

        asyncio.run(exercise())
        self.assertEqual(server.calls, [])

    def test_async_counts_preserve_errors_without_retries(self):
        error_type = importlib.import_module("omega_client").RemoteAgentError
        for resource, success in (("threads", THREAD_COUNT), ("crons", CRON_LIST)):
            for status, code in ((403, "forbidden"), (503, "temporarily_unavailable")):
                with self.subTest(resource=resource, status=status):
                    server = self.fixture([json_reply({"error": {"code": code, "message": "Count refused."}}, status),
                                           json_reply(success)])
                    asynchronous = self.async_client(self.client(server))

                    async def exercise():
                        with self.assertRaises(error_type) as caught:
                            await getattr(asynchronous, resource).count()
                        self.assertEqual((caught.exception.status, caught.exception.code), (status, code))
                        self.assertEqual(str(caught.exception), "Count refused.")

                    asyncio.run(exercise())
                    self.assertEqual(len(server.calls), 1)

    def test_async_threads_count_rejects_a_boolean_total(self):
        server = self.fixture([json_reply({"count": True})])
        asynchronous = self.async_client(self.client(server))
        error_type = importlib.import_module("omega_client").RemoteAgentError

        async def exercise():
            with self.assertRaises(error_type) as caught:
                await asynchronous.threads.count()
            self.assertEqual(caught.exception.code, "invalid_response")

        asyncio.run(exercise())
        self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(CountContracts(name) for name in sorted(CountContracts.__dict__)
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
