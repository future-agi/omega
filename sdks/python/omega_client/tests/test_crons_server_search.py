"""Cron search and count over the server's POST routes, on deterministic loopback HTTP.

crons.search sends POST /studio/v1/crons/search and crons.count sends
POST /studio/v1/crons/count. A limit above 100 is requested in successive pages
of 100. thread_id=None (unbound crons only) has no server filter, so the client
pages the search route and keeps crons whose own threadId is null. This is
protocol simulation, not a native-agent acceptance test. No model or external
API is used.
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
COUNT_PATH = _helpers.BASE_PATH + "/studio/v1/crons/count"
MAX_SAFE = 2 ** 53 - 1

CRONS = [
    {"id": "c1", "entry": "echo", "threadId": None, "paused": True, "schedule": "@daily",
     "metadata": {"team": "ops"}},
    {"id": "c2", "entry": "echo", "threadId": "t/1", "paused": False},
]
PAGE = {"crons": CRONS, "total": 2}

INVALID_FILTERS = (
    [{"entry": value} for value in ("", 0, 1, True, False, [], {}, b"echo")] +
    [{"thread_id": value} for value in ("", 0, 1, True, False, [], {}, b"t1")] +
    [{"paused": value} for value in (0, 1, "true", "false", [], {}, 1.0)]
)
INVALID_SEARCH_OPTIONS = INVALID_FILTERS + (
    [{"sort_by": value} for value in ("", "created", "CreatedAt", "createdat", "next-run-at", "updatedAt",
                                      "id", 0, True, [], {})] +
    [{"sort_order": value} for value in ("", "ASC", "Desc", "ascending", 0, True, [], {})] +
    [{"limit": value} for value in (None, 0, -1, 1001, 1.0, 1.5, float("nan"), float("inf"),
                                    True, False, "10", [], {})] +
    [{"offset": value} for value in (None, -1, 0.0, 0.5, float("nan"), float("inf"), True, False,
                                     "0", [], {}, MAX_SAFE + 1, 2 ** 100)] +
    [{"entry": "echo", "thread_id": None, "limit": 0}, {"thread_id": None, "offset": -1}]
)


def numbered(count, start=0, **fields):
    return [{"id": f"c{start + index}", "entry": "echo", "threadId": f"t{start + index}", **fields}
            for index in range(count)]


_ALL = object()


def paged(crons, total=_ALL):
    """A responder that pages crons by the request body's limit and offset."""
    def respond(call):
        body = call["body"] or {}
        offset, limit = body.get("offset", 0), body.get("limit", 10)
        reply = {"crons": crons[offset:offset + limit]}
        reply["total"] = len(crons) if total is _ALL else total
        if total is None:
            del reply["total"]
        return json_reply(reply)
    return respond


class CronsServerSearchContracts(_helpers.RemoteClientTests):
    def assert_post(self, call, client, path, body):
        self.assertEqual((call["method"], call["path"]), ("POST", path))
        self.assertTrue(call["has_body"])
        self.assertEqual(call["body"], body)
        self.assertEqual(call["headers"].get("accept"), "application/json")
        self.assertEqual(call["headers"].get("content-type"), "application/json")
        self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
        for header in ("idempotency-key", "prefer", "last-event-id"):
            self.assertNotIn(header, call["headers"])
        self.assertNotIn(client._token, call["path"])

    def assert_searches(self, server, client, bodies):
        self.assertEqual([call["body"] for call in server.calls], bodies)
        for call, body in zip(server.calls, bodies):
            self.assert_post(call, client, SEARCH_PATH, body)

    def async_client(self, client):
        return importlib.import_module("omega_client.aio").AsyncClient(client)

    # Signatures

    def test_search_and_count_have_typed_keyword_only_signatures_in_both_facades(self):
        server = self.fixture()
        client = self.client(server)
        asynchronous = self.async_client(client)
        cron_type = importlib.import_module("omega_client.types").Cron
        for facade in (client, asynchronous):
            search = inspect.signature(facade.crons.search).parameters
            self.assertEqual(list(search), ["entry", "thread_id", "paused", "enabled", "metadata", "sort_by", "sort_order", "limit", "offset", "assistant_id", "select"])
            count = inspect.signature(facade.crons.count).parameters
            self.assertEqual(list(count), ["entry", "thread_id", "paused", "enabled", "metadata", "assistant_id"])
            for parameters in (search, count):
                self.assertTrue(all(p.kind is inspect.Parameter.KEYWORD_ONLY for p in parameters.values()))
                self.assertIsNone(parameters["entry"].default)
                self.assertIsNotNone(parameters["thread_id"].default)
                self.assertIsNot(parameters["thread_id"].default, inspect.Parameter.empty)
                self.assertIsNone(parameters["paused"].default)
            for name in ("sort_by", "sort_order"):
                self.assertIsNone(search[name].default)
            self.assertEqual((search["limit"].default, search["offset"].default), (10, 0))
            result_type = typing.get_type_hints(facade.crons.search)["return"]
            self.assertIs(typing.get_origin(result_type), list)
            self.assertEqual(typing.get_args(result_type), (cron_type,))
            self.assertIs(typing.get_type_hints(facade.crons.count)["return"], int)
        self.assertTrue(inspect.iscoroutinefunction(asynchronous.crons.search))
        self.assertTrue(inspect.iscoroutinefunction(asynchronous.crons.count))
        self.assertEqual(server.calls, [])

    def test_filters_must_be_keyword_arguments(self):
        server = self.fixture()
        client = self.client(server)
        with self.assertRaises(TypeError):
            client.crons.search("echo")
        with self.assertRaises(TypeError):
            client.crons.count("echo")
        self.assertEqual(server.calls, [])

    # Search requests

    def test_default_search_posts_limit_and_offset_and_returns_the_crons_unchanged(self):
        server = self.fixture([json_reply({"crons": CRONS, "total": 7, "extra": "ignored"})])
        client = self.client(server)
        result = client.crons.search()
        self.assertIs(type(result), list)
        self.assertEqual(result, CRONS)
        self.assert_searches(server, client, [{"limit": 10, "offset": 0}])

    def test_each_filter_and_sort_is_sent_only_when_supplied(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        client = self.client(server)
        cases = [
            ({}, {}),
            ({"entry": None, "paused": None, "sort_by": None, "sort_order": None}, {}),
            ({"entry": "echo"}, {"entry": "echo"}),
            ({"entry": "café /?&"}, {"entry": "café /?&"}),
            ({"thread_id": "t/1"}, {"threadId": "t/1"}),
            ({"paused": True}, {"paused": True}),
            ({"paused": False}, {"paused": False}),
            ({"sort_by": "createdAt"}, {"sortBy": "createdAt"}),
            ({"sort_by": "created_at"}, {"sortBy": "createdAt"}),
            ({"sort_by": "nextRunAt"}, {"sortBy": "nextRunAt"}),
            ({"sort_by": "next_run_at"}, {"sortBy": "nextRunAt"}),
            ({"sort_order": "asc"}, {"sortOrder": "asc"}),
            ({"sort_order": "desc"}, {"sortOrder": "desc"}),
            ({"limit": 1, "offset": 5}, {"limit": 1, "offset": 5}),
            ({"limit": 100, "offset": MAX_SAFE}, {"limit": 100, "offset": MAX_SAFE}),
            ({"entry": "echo", "thread_id": "t/1", "paused": False, "sort_by": "next_run_at",
              "sort_order": "asc", "limit": 3, "offset": 2},
             {"entry": "echo", "threadId": "t/1", "paused": False, "sortBy": "nextRunAt",
              "sortOrder": "asc", "limit": 3, "offset": 2}),
        ]
        for options, fields in cases:
            with self.subTest(options=options):
                before = len(server.calls)
                original = dict(options)
                self.assertEqual(client.crons.search(**options), CRONS[:options.get("limit", 10)])
                self.assertEqual(len(server.calls), before + 1)
                self.assert_post(server.calls[-1], client, SEARCH_PATH, {"limit": 10, "offset": 0, **fields})
                self.assertEqual(options, original)

    def test_limit_of_one_hundred_is_one_request(self):
        crons = numbered(100)
        server = self.fixture(responder=paged(crons, 500))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=100), crons)
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}])

    def test_empty_page_returns_an_empty_list(self):
        server = self.fixture([json_reply({"crons": [], "total": 0})])
        client = self.client(server)
        self.assertEqual(client.crons.search(entry="absent", offset=40), [])
        self.assert_searches(server, client, [{"entry": "absent", "limit": 10, "offset": 40}])

    # Paging above 100

    def test_limit_above_one_hundred_is_requested_in_successive_pages(self):
        crons = numbered(400)
        server = self.fixture(responder=paged(crons))
        client = self.client(server)
        result = client.crons.search(entry="echo", paused=False, sort_by="created_at", sort_order="asc",
                                     limit=250, offset=7)
        self.assertEqual(result, crons[7:257])
        common = {"entry": "echo", "paused": False, "sortBy": "createdAt", "sortOrder": "asc"}
        self.assert_searches(server, client, [{**common, "limit": 100, "offset": 7},
                                              {**common, "limit": 100, "offset": 107},
                                              {**common, "limit": 50, "offset": 207}])

    def oversized(self):
        # Each answer holds 150 unbound crons numbered from the request's offset, whatever limit was asked for.
        def respond(call):
            offset = call["body"]["offset"]
            return json_reply({"crons": numbered(150, offset, threadId=None), "total": 300})
        server = self.fixture(responder=respond)
        return server, self.client(server)

    def test_a_longer_page_than_requested_is_cut_to_limit(self):
        server, client = self.oversized()
        self.assertEqual([cron["id"] for cron in client.crons.search(limit=10)], [f"c{i}" for i in range(10)])
        self.assert_searches(server, client, [{"limit": 10, "offset": 0}])

    def test_a_longer_page_advances_the_offset_by_the_page_size(self):
        server, client = self.oversized()
        self.assertEqual([cron["id"] for cron in client.crons.search(limit=150)], [f"c{i}" for i in range(150)])
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 50, "offset": 100}])

    def test_unbound_count_reads_longer_pages_as_pages_of_100(self):
        server, client = self.oversized()
        self.assertEqual(client.crons.count(thread_id=None), 300)
        self.assert_searches(server, client, [{"sortBy": "createdAt", "sortOrder": "asc", "limit": 100, "offset": offset}
                                              for offset in (0, 100, 200)])

    def test_paging_stops_when_collected_equals_limit(self):
        crons = numbered(2000)
        server = self.fixture(responder=paged(crons))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=1000), crons[:1000])
        self.assert_searches(server, client, [{"limit": 100, "offset": offset} for offset in range(0, 1000, 100)])

    def test_paging_stops_on_a_short_page(self):
        crons = numbered(130)
        server = self.fixture(responder=paged(crons, None))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=300), crons)
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])

    def test_paging_stops_on_an_empty_page(self):
        crons = numbered(100)
        server = self.fixture(responder=paged(crons, None))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=300), crons)
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])

    def test_paging_stops_when_the_offset_reaches_the_reported_total(self):
        server = self.fixture(responder=lambda call: json_reply({"crons": numbered(100, call["body"]["offset"]),
                                                                 "total": 200}))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=500), numbered(200))
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])

    def test_paging_stops_before_an_offset_above_the_safe_integer_range(self):
        crons = numbered(100)
        start = MAX_SAFE - 150
        server = self.fixture(responder=lambda call: json_reply({"crons": numbered(100, call["body"]["offset"] - start)}))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=300, offset=start), numbered(200))
        self.assert_searches(server, client, [{"limit": 100, "offset": MAX_SAFE - 150},
                                              {"limit": 100, "offset": MAX_SAFE - 50}])
        server = self.fixture(responder=lambda call: json_reply({"crons": crons}))
        client = self.client(server)
        self.assertEqual(client.crons.search(limit=200, offset=MAX_SAFE), crons)
        self.assert_searches(server, client, [{"limit": 100, "offset": MAX_SAFE}])

    def test_a_refusal_on_a_later_page_stops_without_retrying(self):
        crons = numbered(100)
        refusal = {"error": {"code": "temporarily_unavailable", "message": "Later.", "details": {"reason": "test"}}}
        server = self.fixture([json_reply({"crons": crons, "total": 300}), json_reply(refusal, 503),
                               json_reply({"crons": crons, "total": 300})])
        client = self.client(server)
        error = self.error(lambda: client.crons.search(limit=300), "temporarily_unavailable", 503)
        self.assertEqual(error.details, {"reason": "test"})
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])

    def test_a_malformed_later_page_is_refused(self):
        server = self.fixture([json_reply({"crons": numbered(100), "total": 300}), json_reply({"crons": None})])
        client = self.client(server)
        error = self.error(lambda: client.crons.search(limit=300), "invalid_response")
        self.assertIn("POST /studio/v1/crons/search", str(error))
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])

    # thread_id=None: unbound crons, filtered by the client

    def test_unbound_search_pages_the_search_route_and_keeps_own_null_thread_ids(self):
        crons = []
        for index in range(230):
            kind = index % 4
            cron = {"id": f"c{index}", "entry": "echo"}
            if kind == 0:
                cron["threadId"] = None
            elif kind == 1:
                cron["threadId"] = f"t{index}"
            elif kind == 2:
                cron["thread_id"] = None
            else:
                cron["threadId"] = ""
            crons.append(cron)
        crons.extend([None, [], "echo"])
        unbound = [cron for cron in crons if isinstance(cron, dict) and "threadId" in cron and cron["threadId"] is None]
        server = self.fixture(responder=paged(crons))
        client = self.client(server)
        result = client.crons.search(thread_id=None, entry="echo", paused=True, sort_by="next_run_at",
                                     sort_order="asc", limit=1000, offset=3)
        self.assertEqual(result, unbound[3:])
        common = {"entry": "echo", "paused": True, "sortBy": "nextRunAt", "sortOrder": "asc", "limit": 100}
        self.assert_searches(server, client, [{**common, "offset": 0}, {**common, "offset": 100},
                                              {**common, "offset": 200}])

    def test_unbound_search_stops_paging_once_the_page_is_collected(self):
        crons = [{"id": f"c{index}", "threadId": None if index % 2 else "t"} for index in range(400)]
        server = self.fixture(responder=paged(crons))
        client = self.client(server)
        unbound = [cron for cron in crons if cron["threadId"] is None]
        self.assertEqual(client.crons.search(thread_id=None, limit=5, offset=40), unbound[40:45])
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}])
        server = self.fixture(responder=paged(crons))
        client = self.client(server)
        self.assertEqual(client.crons.search(thread_id=None, limit=60), unbound[:60])
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])

    def test_unbound_search_stops_at_the_reported_total_and_on_a_short_page(self):
        crons = [{"id": f"c{index}", "threadId": None} for index in range(200)]
        server = self.fixture(responder=lambda call: json_reply({"crons": crons[call["body"]["offset"]:][:100],
                                                                 "total": 200}))
        client = self.client(server)
        self.assertEqual(client.crons.search(thread_id=None, limit=1000), crons)
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}, {"limit": 100, "offset": 100}])
        server = self.fixture(responder=paged(crons[:30], None))
        client = self.client(server)
        self.assertEqual(client.crons.search(thread_id=None, offset=25), crons[25:30])
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}])
        server = self.fixture(responder=paged([], 0))
        client = self.client(server)
        self.assertEqual(client.crons.search(thread_id=None), [])
        self.assert_searches(server, client, [{"limit": 100, "offset": 0}])

    def test_unbound_count_pages_the_search_route_and_counts_matches(self):
        crons = [{"id": f"c{index}", "threadId": None if index % 3 == 0 else "t"} for index in range(250)]
        server = self.fixture(responder=paged(crons))
        client = self.client(server)
        self.assertEqual(client.crons.count(thread_id=None, entry="echo", paused=False),
                         sum(cron["threadId"] is None for cron in crons))
        common = {"entry": "echo", "paused": False, "sortBy": "createdAt", "sortOrder": "asc", "limit": 100}
        self.assert_searches(server, client, [{**common, "offset": 0}, {**common, "offset": 100},
                                              {**common, "offset": 200}])

    def test_unbound_count_refuses_a_malformed_page(self):
        for body in (None, [], {}, {"crons": None}, {"crons": {}}, {"total": 3}):
            with self.subTest(body=body):
                server = self.fixture([json_reply(body)])
                client = self.client(server)
                error = self.error(lambda: client.crons.count(thread_id=None), "invalid_response")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)

    # Crons that change between pages

    def live(self, initial, changed):
        """A responder that filters, sorts by createdAt then id (newest first unless sortOrder is asc) and pages as
        the server does; changed(store, index) runs after each page is cut, so the next page sees the change."""
        store, calls = list(initial), []

        def respond(call):
            body = call["body"]
            matching = sorted((cron for cron in store if all(field not in body or cron[field] == body[field]
                                                             for field in ("entry", "threadId", "paused"))),
                              key=lambda cron: (cron["createdAt"], cron["id"]), reverse=body.get("sortOrder") != "asc")
            page = matching[body["offset"]:body["offset"] + body["limit"]]
            changed(store, len(calls))
            calls.append(body)
            return json_reply({"crons": page, "total": len(matching)})
        server = self.fixture(responder=respond)
        return server, self.client(server)

    @staticmethod
    def stored(second, thread_id=None, cron_id=None):
        return {"id": cron_id or f"u{second:03d}", "entry": "echo", "threadId": thread_id, "paused": False,
                "createdAt": f"2026-01-01T00:{second // 60:02d}:{second % 60:02d}.000Z"}

    def oldest150(self):
        return [self.stored(second) for second in range(150)]

    def test_a_cron_created_after_the_first_page_is_not_returned_twice_and_drops_no_older_cron(self):
        crons = self.oldest150()
        _server, client = self.live(crons, lambda store, index: index == 0 and store.append(self.stored(500)))
        self.assertEqual([cron["id"] for cron in client.crons.search(limit=150)],
                         [cron["id"] for cron in reversed(crons)])

    def test_an_unbound_search_returns_no_cron_twice_when_one_is_created_after_the_first_page(self):
        crons = self.oldest150()
        _server, client = self.live(crons, lambda store, index: index == 0 and store.append(self.stored(500)))
        ids = [cron["id"] for cron in client.crons.search(thread_id=None, limit=150)]
        self.assertEqual(len(set(ids)), len(ids))
        self.assertEqual(ids, [cron["id"] for cron in reversed(crons)][:len(ids)])

    def test_unbound_count_reads_oldest_first_so_a_new_cron_moves_none_into_the_next_page(self):
        server, client = self.live(self.oldest150(),
                                   lambda store, index: index == 0 and store.append(self.stored(500, "t/1")))
        self.assertEqual(client.crons.count(thread_id=None), 150)
        common = {"sortBy": "createdAt", "sortOrder": "asc", "limit": 100}
        self.assert_searches(server, client, [{**common, "offset": 0}, {**common, "offset": 100}])

    def test_paging_stops_when_a_full_page_repeats_only_crons_already_read(self):
        # A server that ignores the offset and reports no total answers the same 100 crons every time.
        crons = numbered(100, threadId=None)
        for call, expected, requests in ((lambda client: client.crons.search(limit=300), crons, 2),
                                         (lambda client: client.crons.search(thread_id=None, limit=10), crons[:10], 1),
                                         (lambda client: client.crons.count(thread_id=None), 100, 2)):
            with self.subTest(requests=requests, expected=expected if isinstance(expected, int) else len(expected)):
                server = self.fixture(responder=lambda _call: json_reply({"crons": crons}))
                self.assertEqual(call(self.client(server)), expected)
                self.assertEqual(len(server.calls), requests)

    def test_unbound_count_counts_each_cron_once_when_an_earlier_dated_cron_repeats_one(self):
        _server, client = self.live(self.oldest150(), lambda store, index: index == 0 and store.append(
            self.stored(0, None, "older") | {"createdAt": "2025-12-31T23:59:59.000Z"}))
        self.assertEqual(client.crons.count(thread_id=None), 150)

    # Count

    def test_count_posts_the_filters_and_returns_the_server_count(self):
        server = self.fixture(responder=lambda call: json_reply({"count": 42, "extra": True}))
        client = self.client(server)
        cases = [({}, {}), ({"entry": None, "paused": None}, {}), ({"entry": "echo"}, {"entry": "echo"}),
                 ({"thread_id": "t/1"}, {"threadId": "t/1"}), ({"paused": True}, {"paused": True}),
                 ({"paused": False}, {"paused": False}),
                 ({"entry": "echo", "thread_id": "t/1", "paused": False},
                  {"entry": "echo", "threadId": "t/1", "paused": False})]
        for options, body in cases:
            with self.subTest(options=options):
                before = len(server.calls)
                result = client.crons.count(**options)
                self.assertIs(type(result), int)
                self.assertEqual(result, 42)
                self.assertEqual(len(server.calls), before + 1)
                self.assert_post(server.calls[-1], client, COUNT_PATH, body)

    def test_count_of_zero_is_returned(self):
        server = self.fixture([json_reply({"count": 0})])
        client = self.client(server)
        self.assertEqual(client.crons.count(entry="absent"), 0)
        self.assert_post(server.calls[0], client, COUNT_PATH, {"entry": "absent"})

    def test_count_refuses_a_malformed_answer(self):
        for body in (None, [], {}, 3, {"count": None}, {"count": -1}, {"count": 1.5}, {"count": 2.0},
                     {"count": True}, {"count": "3"}, {"total": 3}):
            with self.subTest(body=body):
                server = self.fixture([json_reply(body), json_reply({"count": 1})])
                client = self.client(server)
                error = self.error(client.crons.count, "invalid_response")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)
                self.assert_post(server.calls[0], client, COUNT_PATH, {})

    # Malformed responses and refusals

    def test_search_refuses_a_response_without_a_crons_array(self):
        for body in (None, [], {}, 7, "crons", {"__proto__": {"crons": []}}, {"crons": None}, {"crons": {}},
                     {"crons": "not a list"}, {"crons": 3}, {"total": 0}):
            with self.subTest(body=body):
                server = self.fixture([json_reply(body), json_reply(PAGE)])
                client = self.client(server)
                error = self.error(lambda: client.crons.search(entry="absent", offset=1000), "invalid_response")
                self.assertIn("POST /studio/v1/crons/search", str(error))
                self.masked(error)
                self.assert_searches(server, client, [{"entry": "absent", "limit": 10, "offset": 1000}])

    def test_invalid_options_raise_value_error_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(PAGE))
        client = self.client(server)
        for options in INVALID_SEARCH_OPTIONS:
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    client.crons.search(**options)
        for options in INVALID_FILTERS:
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    client.crons.count(**options)
        for options in ({"limit": 10}, {"offset": 0}, {"sort_by": "createdAt"}, {"sort_order": "asc"}):
            with self.subTest(options=options):
                with self.assertRaises(TypeError):
                    client.crons.count(**options)
        self.assertEqual(server.calls, [])

    def test_server_refusals_keep_status_code_and_details_without_retrying(self):
        for status, code in ((400, "invalid_request"), (401, "unauthorized"), (403, "forbidden"),
                             (503, "temporarily_unavailable")):
            for operation, path in (("search", SEARCH_PATH), ("count", COUNT_PATH)):
                with self.subTest(status=status, operation=operation):
                    body = {"error": {"code": code, "message": "Refused.", "details": {"field": "entry"}}}
                    server = self.fixture([json_reply(body, status), json_reply(PAGE)])
                    client = self.client(server)
                    error = self.error(getattr(client.crons, operation), code, status)
                    self.assertEqual(str(error), _helpers.refused_token(server.calls[0]) if status == 401 else "Refused.")
                    self.assertEqual(error.details, {"field": "entry"})
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)
                    self.assertEqual(server.calls[0]["path"], path)

    def test_disconnects_and_non_json_answers_are_not_retried(self):
        for reply in (Reply(disconnect=True), Reply(200, b'{"crons":', declared_length=100),
                      Reply(503, b"<html>Service unavailable</html>")):
            for operation in ("search", "count"):
                with self.subTest(reply=reply, operation=operation):
                    server = self.fixture([reply, json_reply(PAGE)])
                    client = self.client(server)
                    with self.assertRaises(self.error_type):
                        getattr(client.crons, operation)()
                    self.assertEqual(len(server.calls), 1)

    # Async facade

    def test_async_facade_sends_the_same_requests_and_returns_the_same_results(self):
        crons = numbered(150)

        def respond(call):
            if call["path"] == COUNT_PATH:
                return json_reply({"count": 9})
            return paged(crons)(call)

        server = self.fixture(responder=respond)
        client = self.client(server)
        asynchronous = self.async_client(client)

        async def exercise():
            self.assertEqual(await asynchronous.crons.search(entry="echo", sort_by="next_run_at"), crons[:10])
            self.assertEqual(await asynchronous.crons.search(limit=120, offset=10), crons[10:130])
            self.assertEqual(await asynchronous.crons.count(entry="echo", paused=True), 9)
            self.assertEqual(await asynchronous.crons.count(thread_id=None), 0)

        asyncio.run(exercise())
        self.assertEqual([(call["path"], call["body"]) for call in server.calls], [
            (SEARCH_PATH, {"entry": "echo", "sortBy": "nextRunAt", "limit": 10, "offset": 0}),
            (SEARCH_PATH, {"limit": 100, "offset": 10}),
            (SEARCH_PATH, {"limit": 20, "offset": 110}),
            (COUNT_PATH, {"entry": "echo", "paused": True}),
            (SEARCH_PATH, {"sortBy": "createdAt", "sortOrder": "asc", "limit": 100, "offset": 0}),
            (SEARCH_PATH, {"sortBy": "createdAt", "sortOrder": "asc", "limit": 100, "offset": 100}),
        ])

    def test_async_facade_validates_before_any_request(self):
        server = self.fixture()
        asynchronous = self.async_client(self.client(server))

        async def exercise():
            for options in INVALID_SEARCH_OPTIONS:
                with self.subTest(options=options):
                    with self.assertRaises(ValueError):
                        await asynchronous.crons.search(**options)
            for options in INVALID_FILTERS:
                with self.subTest(options=options):
                    with self.assertRaises(ValueError):
                        await asynchronous.crons.count(**options)

        asyncio.run(exercise())
        self.assertEqual(server.calls, [])

    def test_async_facade_keeps_refusals_and_malformed_answers(self):
        error_type = importlib.import_module("omega_client").RemoteAgentError
        server = self.fixture([json_reply({"error": {"code": "forbidden", "message": "No."}}, 403),
                               json_reply({"count": -3})])
        asynchronous = self.async_client(self.client(server))

        async def exercise():
            with self.assertRaises(error_type) as caught:
                await asynchronous.crons.search()
            self.assertEqual((caught.exception.status, caught.exception.code), (403, "forbidden"))
            with self.assertRaises(error_type) as caught:
                await asynchronous.crons.count()
            self.assertEqual((caught.exception.status, caught.exception.code), (None, "invalid_response"))

        asyncio.run(exercise())
        self.assertEqual([call["path"] for call in server.calls], [SEARCH_PATH, COUNT_PATH])


def new_suite():
    # Do not run inherited contracts a second time, including during discovery.
    return unittest.TestSuite(CronsServerSearchContracts(name) for name in sorted(CronsServerSearchContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    if args.report is not None:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {status: sum(case["status"] == status for case in result.cases)
                             for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
