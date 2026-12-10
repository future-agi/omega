"""Assistant search and count over deterministic loopback HTTP.

Search and count call the server routes POST /studio/v1/presets/search and
POST /studio/v1/presets/count; filtering, sorting and paging happen on the server.
The loopback replies are protocol fixtures, not a native-agent acceptance test.
No model or external API is used.
"""

import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest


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
BASE_PATH, TOKEN = _helpers.BASE_PATH, _helpers.TOKEN

SEARCH = "/studio/v1/presets/search"
COUNT = "/studio/v1/presets/count"
ID = "e /?#%é"


def preset(index, entry_id="greet"):
    return {"id": f"a_{index}", "entryId": entry_id, "name": f"Helper {index}", "description": None,
            "activeVersion": 1, "latestVersion": 1, "default": False,
            "createdAt": "2026-11-12T10:00:00.000Z", "updatedAt": "2026-11-12T10:00:00.000Z", "versions": []}


def refusal(status, code, message, details=None):
    error = {"code": code, "message": message, **({} if details is None else {"details": details})}
    return json_reply({"error": error}, status)


def paged(total):
    """Answers a search like the server: the slice of `total` presets at body offset/limit."""
    everything = [preset(i) for i in range(total)]

    def respond(call):
        body = call["body"]
        return json_reply({"presets": everything[body["offset"]:body["offset"] + body["limit"]], "total": total})
    return respond


class AssistantSearchContracts(_helpers.RemoteClientTests):
    def wire(self, server):
        """Every request is a JSON POST; returns (path, query, body) per call."""
        out = []
        for call in _helpers.canonical_calls(server.calls):
            self.assertEqual(call["method"], "POST")
            self.assertTrue(call["has_body"])
            self.assertEqual(call["query"], {})
            self.assertEqual(call["headers"]["authorization"], "Bearer " + TOKEN)
            self.assertEqual(call["headers"]["accept"], "application/json")
            self.assertEqual(call["headers"]["content-type"], "application/json")
            for name in ("idempotency-key", "prefer", "cookie"):
                self.assertIsNone(call["headers"][name])
            self.assertTrue(call["path"].startswith(BASE_PATH))
            out.append((call["path"][len(BASE_PATH):], call["body"]))
        return out

    def test_search_posts_the_default_body_and_returns_the_presets(self):
        found = [preset(1), preset(2)]
        server = self.fixture([json_reply({"presets": found, "total": 2})])
        result = self.client(server).assistants.search()
        self.assertIsInstance(result, list)
        self.assertEqual(result, found)
        self.assertEqual(self.wire(server), [(SEARCH, {"limit": 10, "offset": 0})])

    def test_search_sends_every_filter_and_the_paging(self):
        server = self.fixture([json_reply({"presets": [], "total": 0})])
        self.client(server).assistants.search(entry=ID, name="upport", metadata={"team": "ops", "n": None},
                                              limit=5, offset=3)
        self.assertEqual(self.wire(server), [(SEARCH, {"entryId": ID, "name": "upport",
                                                       "metadata": {"team": "ops", "n": None},
                                                       "limit": 5, "offset": 3})])

    def test_name_is_sent_as_given_and_metadata_only_when_given(self):
        server = self.fixture(responder=lambda call: json_reply({"presets": [], "total": 0}))
        assistants = self.client(server).assistants
        assistants.search(name="")
        assistants.search(metadata={})
        assistants.search(name=None, metadata=None)
        self.assertEqual([body for _path, body in self.wire(server)], [
            {"name": "", "limit": 10, "offset": 0}, {"metadata": {}, "limit": 10, "offset": 0},
            {"limit": 10, "offset": 0}])

    def test_search_takes_keyword_options_only(self):
        server = self.fixture()
        assistants = self.client(server).assistants
        with self.assertRaises(TypeError):
            assistants.search("greet")
        with self.assertRaises(TypeError):
            assistants.count("greet")
        self.assertEqual(server.calls, [])

    def test_graph_id_is_an_alias_of_entry_and_sent_as_entry_id(self):
        server = self.fixture(responder=lambda call: json_reply({"presets": [], "total": 0}))
        assistants = self.client(server).assistants
        for alias in ({"entry": ID}, {"graph_id": ID}, {"entry": ID, "graph_id": ID}, {"entry": None, "graph_id": ID}):
            assistants.search(**alias)
        self.assertEqual([body for _path, body in self.wire(server)], [{"entryId": ID, "limit": 10, "offset": 0}] * 4)

    def test_conflicting_or_empty_aliases_raise_value_error_before_any_request(self):
        server = self.fixture()
        assistants = self.client(server).assistants
        for options in ({"entry": "a", "graph_id": "b"}, {"graph_id": ""}, {"graph_id": 3}, {"graph_id": ["a"]}):
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    assistants.search(**options)
        self.assertEqual(server.calls, [])

    def test_a_limit_above_one_hundred_pages_one_hundred_at_a_time(self):
        server = self.fixture(responder=paged(1000))
        found = self.client(server).assistants.search(limit=250, offset=7, name="Helper")
        self.assertEqual([item["id"] for item in found], [f"a_{i}" for i in range(7, 257)])
        self.assertEqual(self.wire(server), [
            (SEARCH, {"name": "Helper", "limit": 100, "offset": 7}),
            (SEARCH, {"name": "Helper", "limit": 100, "offset": 107}),
            (SEARCH, {"name": "Helper", "limit": 50, "offset": 207})])

    def test_limit_two_hundred_fifty_makes_three_requests_of_100_100_50(self):
        server = self.fixture(responder=paged(1000))
        self.assertEqual(len(self.client(server).assistants.search(limit=250)), 250)
        self.assertEqual([(b["limit"], b["offset"]) for _p, b in self.wire(server)],
                         [(100, 0), (100, 100), (50, 200)])

    def test_limit_one_thousand_makes_ten_requests(self):
        server = self.fixture(responder=paged(5000))
        self.assertEqual(len(self.client(server).assistants.search(limit=1000)), 1000)
        self.assertEqual([b["offset"] for _p, b in self.wire(server)], list(range(0, 1000, 100)))

    def test_one_request_serves_a_limit_up_to_one_hundred(self):
        for limit in (1, 100):
            server = self.fixture(responder=paged(1000))
            self.assertEqual(len(self.client(server).assistants.search(limit=limit)), limit)
            self.assertEqual([b["limit"] for _p, b in self.wire(server)], [limit])

    def test_a_short_page_stops_paging(self):
        server = self.fixture([json_reply({"presets": [preset(i) for i in range(100)], "total": 1000}),
                               json_reply({"presets": [preset(i) for i in range(100, 130)], "total": 1000}),
                               json_reply({"presets": [], "total": 1000})])
        found = self.client(server).assistants.search(limit=250)
        self.assertEqual(len(found), 130)
        self.assertEqual(len(server.calls), 2)

    def test_reaching_the_total_stops_paging(self):
        server = self.fixture(responder=paged(150))
        found = self.client(server).assistants.search(limit=400, offset=0)
        self.assertEqual(len(found), 150)
        self.assertEqual([(b["limit"], b["offset"]) for _p, b in self.wire(server)], [(100, 0), (100, 100)])
        # The offset itself is already past the total after the first answer.
        server = self.fixture(responder=paged(120))
        self.assertEqual(len(self.client(server).assistants.search(limit=300, offset=20)), 100)
        self.assertEqual(len(server.calls), 1)

    def test_a_later_total_is_the_one_that_counts(self):
        server = self.fixture([json_reply({"presets": [preset(i) for i in range(100)], "total": 500}),
                               json_reply({"presets": [preset(i) for i in range(100, 200)], "total": 200}),
                               json_reply({"presets": [], "total": 200})])
        self.assertEqual(len(self.client(server).assistants.search(limit=300)), 200)
        self.assertEqual(len(server.calls), 2)

    def test_count_posts_filters_only(self):
        server = self.fixture([json_reply({"count": 4}), json_reply({"count": 0}), json_reply({"count": 2})])
        assistants = self.client(server).assistants
        total = assistants.count()
        self.assertIs(type(total), int)
        self.assertEqual(total, 4)
        self.assertEqual(assistants.count(entry=ID, name="", metadata={"team": "ops"}), 0)
        self.assertEqual(assistants.count(name="x"), 2)
        self.assertEqual(self.wire(server), [
            (COUNT, {}), (COUNT, {"entryId": ID, "name": "", "metadata": {"team": "ops"}}), (COUNT, {"name": "x"})])
        for _path, body in self.wire(server):
            for key in ("sortBy", "sortOrder", "limit", "offset"):
                self.assertNotIn(key, body)

    def test_invalid_options_are_refused_before_any_request(self):
        server = self.fixture()
        assistants = self.client(server).assistants
        searches = [{"limit": value} for value in (True, False, 0, 1001, -1, 1.0, "5", None)] + \
                   [{"offset": value} for value in (True, False, -1, 1.5, "0", None)] + \
                   [{"name": value} for value in (1, b"Support", ["Support"])] + \
                   [{"metadata": value} for value in ([], "team=ops", [("team", "ops")])]
        for options in searches:
            with self.subTest(method="search", options=options):
                self.masked(self.error(lambda: assistants.search(**options), "invalid_request"))
        for options in searches[-6:]:
            with self.subTest(method="count", options=options):
                self.error(lambda: assistants.count(**options), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_invalid_search_answers_are_invalid_response(self):
        good = preset(1)
        bad = [{}, {"presets": [good]}, {"total": 1}, {"presets": {}, "total": 1}, {"presets": "x", "total": 0},
               {"presets": None, "total": 0}, {"presets": [], "total": -1}, {"presets": [], "total": 1.5},
               {"presets": [], "total": "1"}, {"presets": [], "total": True}, {"presets": [], "total": None},
               [], None, "text", 3]
        for answer in bad:
            with self.subTest(answer=answer):
                server = self.fixture([json_reply(answer)])
                self.error(lambda: self.client(server).assistants.search(), "invalid_response")
                self.assertEqual(len(server.calls), 1)

    def test_an_invalid_later_page_is_invalid_response(self):
        server = self.fixture([json_reply({"presets": [preset(i) for i in range(100)], "total": 500}),
                               json_reply({"presets": [], "total": -3})])
        self.error(lambda: self.client(server).assistants.search(limit=200), "invalid_response")

    def test_invalid_count_answers_are_invalid_response(self):
        for answer in ({}, {"count": -1}, {"count": 1.5}, {"count": "2"}, {"count": True}, {"count": None},
                       {"total": 2}, [], None, 4):
            with self.subTest(answer=answer):
                server = self.fixture([json_reply(answer)])
                self.error(lambda: self.client(server).assistants.count(), "invalid_response")

    def test_a_refusal_propagates_with_no_partial_result_and_no_retry(self):
        for method in ("search", "count"):
            for status, code in ((403, "forbidden"), (400, "invalid_request"), (500, "internal")):
                with self.subTest(method=method, code=code):
                    server = self.fixture([refusal(status, code, "Refused.", {"field": "name"}),
                                           json_reply({"presets": [], "total": 0, "count": 0})])
                    error = self.error(getattr(self.client(server).assistants, method), code, status)
                    self.assertEqual(error.details, {"field": "name"})
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)

    def test_a_refusal_on_a_later_page_raises(self):
        server = self.fixture([json_reply({"presets": [preset(i) for i in range(100)], "total": 500}),
                               refusal(403, "forbidden", "Presets cannot be scoped.")])
        self.error(lambda: self.client(server).assistants.search(limit=300), "forbidden", 403)
        self.assertEqual(len(server.calls), 2)

    def test_requests_are_never_automatically_retried(self):
        failures = {"http": (json_reply({}, 503), "http_503", 503),
                    "disconnect": (Reply(disconnect=True), "network_error", None),
                    "truncated_body": (Reply(200, b'{"presets":', declared_length=100), "network_error", None)}
        for method in ("search", "count"):
            for failure, (reply, code, status) in failures.items():
                with self.subTest(method=method, failure=failure):
                    good = json_reply({"presets": [], "total": 0, "count": 0})
                    server = self.fixture([reply, good])
                    self.error(getattr(self.client(server).assistants, method), code, status)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(AssistantSearchContracts(name) for name in sorted(AssistantSearchContracts.__dict__)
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
