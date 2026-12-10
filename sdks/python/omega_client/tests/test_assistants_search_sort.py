"""Assistant search sort options and aliases over deterministic loopback HTTP.

Sorting happens on the server: the client maps sort_by and sort_order onto the
search body. The loopback replies are protocol fixtures, not native-agent
acceptance evidence. No model or external API is used.
"""

import argparse
import importlib.util
import inspect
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

SEARCH = BASE_PATH + "/studio/v1/presets/search"
ALPHA = "alpha /?#%é"
EMPTY_ANSWER = {"presets": [], "total": 0}


class AssistantSearchSortContracts(_helpers.RemoteClientTests):
    def bodies(self, server):
        calls = _helpers.canonical_calls(server.calls)
        for call in calls:
            self.assertEqual((call["method"], call["path"], call["query"]), ("POST", SEARCH, {}))
            self.assertEqual(call["headers"]["authorization"], "Bearer " + TOKEN)
            self.assertEqual(call["headers"]["content-type"], "application/json")
            self.assertIsNone(call["headers"]["cookie"])
        return [call["body"] for call in calls]

    def searching(self):
        server = self.fixture(responder=lambda call: json_reply(EMPTY_ANSWER))
        return server, self.client(server).assistants

    def test_exact_keyword_only_search_signature(self):
        server = self.fixture()
        search = self.client(server).assistants.search
        parameters = inspect.signature(search).parameters
        self.assertEqual([(name, parameter.default) for name, parameter in parameters.items()], [
            ("entry", None), ("graph_id", None), ("name", None), ("metadata", None),
            ("limit", 10), ("offset", 0), ("sort_by", None), ("sort_order", None)])
        self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY for parameter in parameters.values()))
        with self.assertRaises(TypeError):
            search(ALPHA)
        self.assertEqual(server.calls, [])

    def test_entry_graph_id_and_equal_aliases_send_the_same_entry_id(self):
        server, assistants = self.searching()
        for alias in ({"entry": ALPHA}, {"graph_id": ALPHA}, {"entry": ALPHA, "graph_id": ALPHA},
                      {"entry": None, "graph_id": ALPHA}, {"entry": ALPHA, "graph_id": None}):
            assistants.search(**alias, sort_by="name", name="Helper", metadata={"tier": "gold"}, limit=1)
        bodies = self.bodies(server)
        self.assertEqual(len(bodies), 5)
        self.assertTrue(all(body == bodies[0] for body in bodies))
        self.assertEqual(bodies[0], {"entryId": ALPHA, "name": "Helper", "metadata": {"tier": "gold"},
                                     "sortBy": "name", "sortOrder": "asc", "limit": 1, "offset": 0})

    def test_no_alias_sends_no_entry_id(self):
        server, assistants = self.searching()
        assistants.search(entry=None, graph_id=None)
        self.assertEqual(self.bodies(server), [{"limit": 10, "offset": 0}])

    def test_every_sort_key_maps_to_a_server_field(self):
        server, assistants = self.searching()
        keys = [("created_at", "createdAt"), ("updated_at", "updatedAt"), ("name", "name"),
                ("createdAt", "createdAt"), ("updatedAt", "updatedAt")]
        for key, wire in keys:
            for order in ("asc", "desc"):
                assistants.search(sort_by=key, sort_order=order)
        expected = [{"sortBy": wire, "sortOrder": order, "limit": 10, "offset": 0}
                    for _key, wire in keys for order in ("asc", "desc")]
        self.assertEqual(self.bodies(server), expected)

    def test_sort_order_defaults_to_asc_with_a_sort_key(self):
        server, assistants = self.searching()
        for key in ("created_at", "updated_at", "name", "createdAt", "updatedAt"):
            assistants.search(sort_by=key)
            assistants.search(sort_by=key, sort_order=None)
        for body in self.bodies(server):
            self.assertEqual(body["sortOrder"], "asc")
        self.assertEqual(len(server.calls), 10)

    def test_without_sort_key_neither_sort_field_is_sent_and_order_alone_is_sent_alone(self):
        server, assistants = self.searching()
        assistants.search()
        assistants.search(sort_by=None, sort_order=None)
        assistants.search(sort_order="asc")
        assistants.search(sort_order="desc", offset=10, limit=3)
        self.assertEqual(self.bodies(server), [
            {"limit": 10, "offset": 0}, {"limit": 10, "offset": 0},
            {"sortOrder": "asc", "limit": 10, "offset": 0}, {"sortOrder": "desc", "limit": 3, "offset": 10}])

    def test_the_sort_travels_with_every_page_of_a_long_search(self):
        calls = []

        def respond(call):
            calls.append(call["body"])
            return json_reply({"presets": [{"id": f"a_{len(calls)}_{i}"} for i in range(call["body"]["limit"])],
                               "total": 500})
        server = self.fixture(responder=respond)
        found = self.client(server).assistants.search(sort_by="updated_at", sort_order="desc", limit=250)
        self.assertEqual(len(found), 250)
        self.assertEqual([(b["sortBy"], b["sortOrder"], b["limit"], b["offset"]) for b in self.bodies(server)], [
            ("updatedAt", "desc", 100, 0), ("updatedAt", "desc", 100, 100), ("updatedAt", "desc", 50, 200)])

    def test_assistant_id_and_graph_id_sorts_are_refused_before_any_request(self):
        server, assistants = self.searching()
        for key in ("assistant_id", "graph_id"):
            for order in (None, "asc", "desc"):
                with self.subTest(sort_by=key, sort_order=order):
                    with self.assertRaises(ValueError) as caught:
                        assistants.search(sort_by=key, sort_order=order)
                    for accepted in ("created_at", "updated_at", "name", "createdAt", "updatedAt"):
                        self.assertIn(accepted, str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_invalid_sort_keys_raise_value_error_before_any_request(self):
        server, assistants = self.searching()
        invalid = ["id", "entryId", "status", "NAME", " name", "", "marker-sort", "created-at", "CreatedAt",
                   "constructor", "__proto__", "toString", 7, True, ["name"], {"name": True}, b"name"]
        for value in invalid:
            with self.subTest(sort_by=value):
                with self.assertRaises(ValueError):
                    assistants.search(sort_by=value)
        self.assertEqual(server.calls, [])

    def test_invalid_sort_orders_raise_value_error_with_or_without_a_key_before_requests(self):
        server, assistants = self.searching()
        invalid = ["ASC", "Desc", "ascending", "descending", "", "marker-order", 1, True, ["asc"], {}, b"asc"]
        for value in invalid:
            for sort in ({}, {"sort_by": "name"}):
                with self.subTest(sort_order=value, sort=sort):
                    with self.assertRaises(ValueError):
                        assistants.search(sort_order=value, **sort)
        self.assertEqual(server.calls, [])

    def test_conflicting_aliases_raise_value_error_before_requests_even_with_sorting(self):
        server, assistants = self.searching()
        for options in ({"entry": "zeta", "graph_id": ALPHA},
                        {"entry": ALPHA, "graph_id": "zeta", "sort_by": "name", "metadata": {"tier": "gold"}}):
            with self.subTest(options=options):
                with self.assertRaises(ValueError):
                    assistants.search(**options)
        self.assertEqual(server.calls, [])

    def test_a_sorted_search_preserves_refusal_status_code_details_without_retry(self):
        for status in (403, 404, 503):
            with self.subTest(status=status):
                details = {"field": "sortBy", "reason": "fixture"}
                reply = json_reply({"error": {"code": "search_refused", "message": "This search is refused.",
                                              "details": details}}, status)
                server = self.fixture([reply, json_reply(EMPTY_ANSWER)])
                error = self.error(lambda: self.client(server).assistants.search(sort_by="name", sort_order="desc"),
                                   "search_refused", status)
                self.assertEqual(error.details, details)
                self.assertEqual(str(error), "This search is refused.")
                self.masked(error)
                self.assertEqual(len(server.calls), 1)

    def test_a_sorted_search_does_not_retry_network_failures(self):
        server = self.fixture([Reply(disconnect=True), json_reply(EMPTY_ANSWER)])
        self.error(lambda: self.client(server).assistants.search(graph_id=ALPHA, sort_by="created_at",
                                                                 sort_order="desc"), "network_error", None)
        self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(AssistantSearchSortContracts(name) for name in sorted(AssistantSearchSortContracts.__dict__)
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
