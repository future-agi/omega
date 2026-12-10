"""LangGraph's crons.search over deterministic loopback HTTP.

Each search posts to /studio/v1/crons/search, without retries; thread_id=None
pages that route and keeps unbound crons locally. This is protocol simulation,
not a native-agent acceptance test. No model or external API is used.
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

# A 401 adds the next step after the server's message; every other refusal keeps the message as sent.


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
SEARCH_PATH = _helpers.BASE_PATH + "/studio/v1/crons/search"

CRONS = [
    {"id": "z", "entry": "echo", "threadId": None, "paused": True,
     "schedule": "@daily", "metadata": {"team": "ops"}},
    {"id": "b", "entry": "echo", "threadId": "t/1", "paused": False},
    {"id": "a", "entry": "echo-more", "threadId": None},
    {"id": "y", "entry": "Echo", "threadId": "t/1"},
    {"id": "d", "entry": "echo", "threadId": "t/10"},
    {"id": "c", "entry": "echo", "threadId": "t"},
    {"id": "x", "entry": "café /?&", "threadId": "t/1"},
]
CRON_PAGE = {"crons": CRONS, "total": len(CRONS)}
INVALID_OPTIONS = (
    [{"entry": value} for value in ("", 0, 1, True, False, [], {}, b"echo")] +
    [{"thread_id": value} for value in ("", 0, 1, True, False, [], {}, b"t1")] +
    [{"limit": value} for value in (None, 0, -1, 1001, 1.0, 1.5, float("nan"),
                                   float("inf"), -float("inf"), True, False, "10", [], {})] +
    [{"offset": value} for value in (None, -1, 0.0, 0.5, float("nan"), float("inf"),
                                    -float("inf"), True, False, "0", [], {}, 2 ** 53)] +
    [{"entry": "echo", "thread_id": 1}]
)


def cron_server(crons):
    """Answer cron search as the server does: filter on the body's own fields, then page."""
    def respond(call):
        body = call["body"] or {}
        matches = [cron for cron in crons if all(field not in body or field in cron and cron[field] == body[field]
                                                 for field in ("entry", "threadId", "paused"))]
        offset, limit = body.get("offset", 0), body.get("limit", 10)
        return json_reply({"crons": matches[offset:offset + limit], "total": len(matches)})
    return respond


def body_for(options, unbound_offset=None):
    """The search body expected for options; unbound_offset is the client's page offset for thread_id=None."""
    body = {field: options[name] for name, field in (("entry", "entry"), ("thread_id", "threadId"))
            if options.get(name) is not None}
    if unbound_offset is not None:
        return {**body, "limit": 100, "offset": unbound_offset}
    return {**body, "limit": options.get("limit", 10), "offset": options.get("offset", 0)}


class CronsSearchContracts(_helpers.RemoteClientTests):
    def assert_search(self, call, client, body):
        self.assertEqual((call["method"], call["path"], call["body"]), ("POST", SEARCH_PATH, body))
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("content-type"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("idempotency-key", "prefer", "last-event-id"):
            self.assertNotIn(header, call["headers"])
        self.assertNotIn(client._token, call["path"])

    def async_client(self, client):
        return importlib.import_module("omega_client.aio").AsyncClient(client)

    def test_langgraph_search_name_has_a_typed_keyword_only_signature_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        asynchronous = self.async_client(client)
        cron_type = importlib.import_module("omega_client.types").Cron
        for facade in (client, asynchronous):
            parameters = inspect.signature(facade.crons.search).parameters
            self.assertEqual(list(parameters), ["entry", "thread_id", "paused", "enabled", "metadata", "sort_by", "sort_order", "limit", "offset", "assistant_id", "select"])
            self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY for parameter in parameters.values()))
            self.assertIsNone(parameters["entry"].default)
            self.assertIsNotNone(parameters["thread_id"].default)
            self.assertIsNot(parameters["thread_id"].default, inspect.Parameter.empty)
            for name in ("paused", "sort_by", "sort_order"):
                self.assertIsNone(parameters[name].default)
            self.assertEqual(parameters["limit"].default, 10)
            self.assertEqual(parameters["offset"].default, 0)
            result_type = typing.get_type_hints(facade.crons.search)["return"]
            self.assertIs(typing.get_origin(result_type), list)
            self.assertEqual(typing.get_args(result_type), (cron_type,))
        self.assertTrue(inspect.iscoroutinefunction(asynchronous.crons.search))
        self.assertEqual(server.calls, [])

    def test_default_page_asks_for_ten_and_returns_unchanged_crons(self):
        crons = [dict(CRONS[0], id=f"cron-{14 - index}") for index in range(14)]
        server = self.fixture(responder=cron_server(crons))
        client = self.client(server)
        for options in ({}, {"entry": None}):
            result = client.crons.search(**options)
            self.assertIs(type(result), list)
            self.assertEqual(result, crons[:10])
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_search(call, client, {"limit": 10, "offset": 0})

    def test_filters_are_sent_to_the_server_and_match_exactly(self):
        server = self.fixture(responder=cron_server(CRONS))
        client = self.client(server)
        cases = [({}, [0, 1, 2, 3, 4, 5, 6]), ({"entry": None}, [0, 1, 2, 3, 4, 5, 6]),
                 ({"entry": "echo"}, [0, 1, 4, 5]), ({"entry": "Echo"}, [3]),
                 ({"entry": "ech"}, []), ({"entry": "missing"}, []), ({"entry": "café /?&"}, [6]),
                 ({"thread_id": "t/1"}, [1, 3, 6]), ({"thread_id": "t"}, [5]), ({"thread_id": "T/1"}, []),
                 ({"entry": "echo", "thread_id": "t/1"}, [1])]
        for options, indices in cases:
            with self.subTest(options=options):
                original = dict(options)
                before = len(server.calls)
                result = client.crons.search(**options)
                self.assertIs(type(result), list)
                self.assertEqual(result, [CRONS[index] for index in indices])
                self.assertEqual(len(server.calls), before + 1)
                self.assert_search(server.calls[-1], client, body_for(options))
                self.assertEqual(options, original)
        self.assertEqual(len(server.calls), len(cases))

    def test_metadata_is_sent_as_an_exact_match_object_and_refused_when_not_a_dict(self):
        server = self.fixture(responder=lambda call: json_reply(CRON_PAGE))
        client = self.client(server)
        client.crons.search(metadata={"team": "ops"})
        self.assert_search(server.calls[-1], client, {"metadata": {"team": "ops"}, "limit": 10, "offset": 0})
        before = len(server.calls)
        for bad in (["team"], "team", 1):
            with self.subTest(metadata=bad):
                with self.assertRaises(ValueError):
                    client.crons.search(metadata=bad)
                with self.assertRaises(ValueError):
                    client.crons.count(metadata=bad)
        self.assertEqual(len(server.calls), before)

    def test_unbound_thread_id_is_filtered_by_the_client_over_server_pages(self):
        server = self.fixture(responder=cron_server(CRONS))
        client = self.client(server)
        cases = [({"thread_id": None}, [0, 2]), ({"entry": "echo", "thread_id": None}, [0]),
                 ({"entry": "Echo", "thread_id": None}, []),
                 ({"thread_id": None, "limit": 1, "offset": 1}, [2])]
        for options, indices in cases:
            with self.subTest(options=options):
                self.assertEqual(client.crons.search(**options), [CRONS[index] for index in indices])
                self.assert_search(server.calls[-1], client, body_for(options, 0))
        self.assertEqual(len(server.calls), len(cases))

    def test_pagination_is_sent_to_the_server(self):
        server = self.fixture(responder=cron_server(CRONS))
        client = self.client(server)
        cases = [({"limit": 1}, [0]), ({"offset": 5}, [5, 6]),
                 ({"entry": "echo", "limit": 2, "offset": 1}, [1, 4]),
                 ({"thread_id": "t/1", "limit": 1, "offset": 1}, [3]),
                 ({"entry": "echo", "limit": 100, "offset": 2}, [4, 5]),
                 ({"entry": "echo", "offset": 4}, []), ({"offset": 7}, []),
                 ({"offset": 100}, []), ({"offset": 2 ** 53 - 1}, [])]
        for options, indices in cases:
            with self.subTest(options=options):
                self.assertEqual(client.crons.search(**options), [CRONS[index] for index in indices])
                self.assert_search(server.calls[-1], client, body_for(options))
        self.assertEqual(len(server.calls), len(cases))

    def test_a_limit_above_one_hundred_is_requested_in_pages_of_one_hundred(self):
        crons = [{"id": f"c{index}", "entry": "echo" if index % 2 else "other", "threadId": None}
                 for index in range(500)]
        server = self.fixture(responder=cron_server(crons))
        client = self.client(server)
        matches = [cron for cron in crons if cron["entry"] == "echo"]
        self.assertEqual(client.crons.search(entry="echo", limit=1000, offset=2), matches[2:])
        self.assertEqual([call["body"] for call in server.calls],
                         [{"entry": "echo", "limit": 100, "offset": 2}, {"entry": "echo", "limit": 100, "offset": 102},
                          {"entry": "echo", "limit": 100, "offset": 202}])

    def test_empty_deployment_returns_an_empty_list(self):
        server = self.fixture([json_reply({"crons": [], "total": 0})])
        client = self.client(server)
        self.assertEqual(client.crons.search(), [])
        self.assertEqual(len(server.calls), 1)
        self.assert_search(server.calls[0], client, {"limit": 10, "offset": 0})

    def test_unbound_matches_need_an_own_null_thread_id(self):
        crons = [{"id": "missing"}, {"id": "entry", "entry": "echo"}, {"id": "null", "threadId": None},
                 {"id": "both", "entry": "echo", "threadId": None},
                 {"id": "aliases", "entryId": "echo", "thread_id": None},
                 {"__proto__": {"entry": "echo", "threadId": None}}, None, [], "echo"]
        server = self.fixture(responder=lambda call: json_reply({"crons": crons, "total": len(crons)}))
        client = self.client(server)
        self.assertEqual(client.crons.search(thread_id=None), [crons[2], crons[3]])
        self.assertEqual(client.crons.search(thread_id=None, offset=1, limit=1), [crons[3]])
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_search(call, client, {"limit": 100, "offset": 0})

    def test_invalid_filters_and_page_values_raise_value_error_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(CRON_PAGE))
        client = self.client(server)
        for options in INVALID_OPTIONS:
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    client.crons.search(**options)
                self.assertEqual(server.calls, [])

    def test_filters_must_be_keyword_arguments(self):
        server = self.fixture()
        client = self.client(server)
        with self.assertRaises(TypeError):
            client.crons.search("echo")
        self.assertEqual(server.calls, [])

    def test_malformed_search_answers_are_refused_even_for_an_offset_beyond_all_matches(self):
        bodies = [None, [], {}, 7, {"__proto__": {"crons": []}}, {"crons": None},
                  {"crons": {}}, {"crons": "not a list"}, {"crons": 3}]
        for body in bodies:
            with self.subTest(body=body):
                server = self.fixture([json_reply(body), json_reply(CRON_PAGE)])
                client = self.client(server)
                error = self.error(lambda: client.crons.search(entry="absent", offset=1000), "invalid_response")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_search(server.calls[0], client, {"entry": "absent", "limit": 10, "offset": 1000})

    def test_server_refusals_preserve_status_code_and_details_without_retrying(self):
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (422, "invalid_filter"),
                             (503, "temporarily_unavailable")):
            with self.subTest(status=status):
                body = {"error": {"code": code, "message": "Search is refused.", "details": {"reason": "test"}}}
                server = self.fixture([json_reply(body, status), json_reply(CRON_PAGE)])
                client = self.client(server)
                error = self.error(lambda: client.crons.search(entry="echo"), code, status)
                self.assertEqual(str(error), _helpers.refused_token(server.calls[0]) if status == 401 else "Search is refused.")
                self.assertEqual(error.details, {"reason": "test"})
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_search(server.calls[0], client, {"entry": "echo", "limit": 10, "offset": 0})

    def test_non_json_503_is_not_retried(self):
        server = self.fixture([Reply(503, b"<html>Service unavailable</html>"), json_reply(CRON_PAGE)])
        client = self.client(server)
        self.error(client.crons.search, "http_503", 503)
        self.assertEqual(len(server.calls), 1)
        self.assert_search(server.calls[0], client, {"limit": 10, "offset": 0})

    def test_disconnects_and_truncated_bodies_are_not_retried(self):
        for reply in (Reply(disconnect=True), Reply(200, b'{"crons":', declared_length=100)):
            with self.subTest(reply=reply):
                server = self.fixture([reply, json_reply(CRON_PAGE)])
                client = self.client(server)
                error = self.error(client.crons.search, "network_error")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_search(server.calls[0], client, {"limit": 10, "offset": 0})

    def test_async_search_preserves_results_filters_and_pagination(self):
        server = self.fixture(responder=cron_server(CRONS))
        client = self.client(server)
        asynchronous = self.async_client(client)

        async def exercise():
            self.assertEqual(await asynchronous.crons.search(), CRONS)
            self.assertEqual(await asynchronous.crons.search(entry="echo", limit=2, offset=1), [CRONS[1], CRONS[4]])
            self.assertEqual(await asynchronous.crons.search(entry="echo", thread_id=None), [CRONS[0]])
            self.assertEqual(await asynchronous.crons.search(thread_id="t/1", limit=1, offset=1), [CRONS[3]])

        asyncio.run(exercise())
        bodies = [{"limit": 10, "offset": 0}, {"entry": "echo", "limit": 2, "offset": 1},
                  {"entry": "echo", "limit": 100, "offset": 0}, {"threadId": "t/1", "limit": 1, "offset": 1}]
        self.assertEqual(len(server.calls), len(bodies))
        for call, body in zip(server.calls, bodies):
            self.assert_search(call, client, body)

    def test_async_search_validates_before_any_request(self):
        server = self.fixture()
        asynchronous = self.async_client(self.client(server))

        async def exercise():
            for options in INVALID_OPTIONS:
                with self.subTest(options=options):
                    with self.assertRaises(ValueError):
                        await asynchronous.crons.search(**options)

        asyncio.run(exercise())
        self.assertEqual(server.calls, [])

    def test_async_search_preserves_refusals_without_retries(self):
        error_type = importlib.import_module("omega_client").RemoteAgentError
        for status, code in ((403, "forbidden"), (503, "temporarily_unavailable")):
            with self.subTest(status=status):
                server = self.fixture([json_reply({"error": {"code": code, "message": "Search refused.",
                                                            "details": {"reason": "test"}}}, status),
                                       json_reply(CRON_PAGE)])
                client = self.client(server)
                asynchronous = self.async_client(client)

                async def exercise():
                    with self.assertRaises(error_type) as caught:
                        await asynchronous.crons.search()
                    self.assertEqual((caught.exception.status, caught.exception.code), (status, code))
                    self.assertEqual(str(caught.exception), "Search refused.")
                    self.assertEqual(caught.exception.details, {"reason": "test"})

                asyncio.run(exercise())
                self.assertEqual(len(server.calls), 1)
                self.assert_search(server.calls[0], client, {"limit": 10, "offset": 0})

    def test_async_search_refuses_a_malformed_answer(self):
        server = self.fixture([json_reply({"crons": None}), json_reply(CRON_PAGE)])
        client = self.client(server)
        asynchronous = self.async_client(client)
        error_type = importlib.import_module("omega_client").RemoteAgentError

        async def exercise():
            with self.assertRaises(error_type) as caught:
                await asynchronous.crons.search()
            self.assertEqual((caught.exception.status, caught.exception.code), (None, "invalid_response"))

        asyncio.run(exercise())
        self.assertEqual(len(server.calls), 1)
        self.assert_search(server.calls[0], client, {"limit": 10, "offset": 0})


def new_suite():
    # Do not run inherited contracts a second time, including during discovery.
    return unittest.TestSuite(CronsSearchContracts(name) for name in sorted(CronsSearchContracts.__dict__)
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
