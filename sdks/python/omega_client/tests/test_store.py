"""Keyed memory store contracts over deterministic loopback HTTP.

This is protocol simulation against the deployment's store routes, not a
native-agent acceptance test. No model or external API is used.
"""

import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import parse_qs, urlsplit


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

ITEMS = "/studio/v1/store/items"
SEARCH = ITEMS + "/search"
NAMESPACES = "/studio/v1/store/namespaces"
NS = ["people", "reader"]
NS_JSON = '["people","reader"]'
KEY = "k /?#&=é"
VALUE = {"text": "Hello café", "nested": {"enabled": True, "list": [1, None]}}
ITEM = {"namespace": NS, "key": KEY, "value": VALUE, "expiresAt": None,
        "created_at": "1970-01-01T00:00:01.000Z", "updated_at": "1970-01-01T00:00:01.000Z"}


def refusal(status, code, message):
    return json_reply({"error": {"code": code, "message": message}}, status)


class StoreContracts(_helpers.RemoteClientTests):
    def calls(self, server):
        """The decoded wire: method, path, query, body and whether a body was sent."""
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
            self.assertEqual(call["headers"].get("accept"), "application/json")
            self.assertEqual(call["headers"].get("content-type"),
                             "application/json" if call["has_body"] else None)
            self.assertNotIn(TOKEN, call["path"])
        return [(call["method"], urlsplit(call["path"]).path,
                 parse_qs(urlsplit(call["path"]).query, keep_blank_values=True),
                 call["body"], call["has_body"]) for call in server.calls]

    def test_put_item_sends_namespace_key_value_ttl_and_index(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        store = self.client(server).store
        self.assertEqual(store.put_item(tuple(NS), KEY, VALUE, index=["text"], ttl_seconds=60), ITEM)
        store.put_item(NS, KEY, VALUE)
        store.put_item(NS, KEY, VALUE, index=False)
        store.put_item([], KEY, {})
        self.assertEqual(self.calls(server), [
            ("PUT", BASE_PATH + ITEMS, {}, {"namespace": NS, "key": KEY, "value": VALUE,
                                           "ttlSeconds": 60, "index": ["text"]}, True),
            ("PUT", BASE_PATH + ITEMS, {}, {"namespace": NS, "key": KEY, "value": VALUE}, True),
            ("PUT", BASE_PATH + ITEMS, {}, {"namespace": NS, "key": KEY, "value": VALUE, "index": False}, True),
            ("PUT", BASE_PATH + ITEMS, {}, {"namespace": [], "key": KEY, "value": {}}, True)])

    def test_get_and_delete_send_namespace_and_key_as_query_without_body(self):
        server = self.fixture([json_reply(ITEM), json_reply(ITEM), json_reply(ITEM), json_reply({"deleted": True}),
                               json_reply(ITEM)])
        store = self.client(server).store
        self.assertEqual(store.get_item(tuple(NS), KEY), ITEM)
        store.get_item(NS, KEY, refresh_ttl=True)
        store.get_item(NS, KEY, refresh_ttl=False)
        self.assertEqual(store.delete_item(NS, KEY), {"deleted": True})
        store.get_item([], KEY)
        query = {"namespace": [NS_JSON], "key": [KEY]}
        self.assertEqual(self.calls(server), [
            ("GET", BASE_PATH + ITEMS, query, None, False),
            ("GET", BASE_PATH + ITEMS, {**query, "refresh_ttl": ["true"]}, None, False),
            ("GET", BASE_PATH + ITEMS, {**query, "refresh_ttl": ["false"]}, None, False),
            ("DELETE", BASE_PATH + ITEMS, query, None, False),
            ("GET", BASE_PATH + ITEMS, {"namespace": ["[]"], "key": [KEY]}, None, False)])

    def test_search_items_sends_prefix_filter_query_and_paging(self):
        found = {"mode": "lexical", "items": [{**ITEM, "score": 1}]}
        server = self.fixture(responder=lambda _call: json_reply(found))
        store = self.client(server).store
        self.assertEqual(store.search_items(tuple(NS)), found)
        store.search_items([], filter={"n": {"$gte": 1}, "tag": "x"}, query="green", limit=5, offset=0,
                           refresh_ttl=True)
        store.search_items(NS, filter={}, query="", offset=0, refresh_ttl=False)
        self.assertEqual(self.calls(server), [
            ("POST", BASE_PATH + SEARCH, {}, {"namespace_prefix": NS}, True),
            ("POST", BASE_PATH + SEARCH, {}, {"namespace_prefix": [], "filter": {"n": {"$gte": 1}, "tag": "x"},
                                             "query": "green", "limit": 5, "offset": 0, "refresh_ttl": True}, True),
            ("POST", BASE_PATH + SEARCH, {}, {"namespace_prefix": NS, "filter": {}, "query": "",
                                             "offset": 0, "refresh_ttl": False}, True)])

    def test_list_namespaces_sends_prefix_suffix_depth_and_paging(self):
        listed = [[], ["a"], ["a", "x", "leaf"]]
        server = self.fixture(responder=lambda _call: json_reply(listed))
        store = self.client(server).store
        self.assertEqual(store.list_namespaces(), listed)
        store.list_namespaces(prefix=("a", "*"), suffix=["*", "leaf"], max_depth=1, limit=1, offset=0)
        store.list_namespaces(prefix=[], suffix=[])
        self.assertEqual(self.calls(server), [
            ("POST", BASE_PATH + NAMESPACES, {}, {}, True),
            ("POST", BASE_PATH + NAMESPACES, {}, {"prefix": ["a", "*"], "suffix": ["*", "leaf"],
                                                 "max_depth": 1, "limit": 1, "offset": 0}, True),
            ("POST", BASE_PATH + NAMESPACES, {}, {"prefix": [], "suffix": []}, True)])

    def test_store_refusals_raise_remote_agent_error(self):
        server = self.fixture([
            refusal(404, "not_found", "No live item has this namespace and key."),
            refusal(404, "not_found", "No live item has this namespace and key."),
            refusal(403, "forbidden", "Store access refused."),
            refusal(400, "invalid_request", "Limit must be an integer from 1 to 100."),
            refusal(503, "embedding_unavailable", "Semantic embeddings are unavailable; no semantic results were returned."),
            refusal(413, "body_too_large", "Request exceeds 65536 bytes."),
            refusal(400, "invalid_request", "max_depth must be an integer from 1 to 8.")])
        store = self.client(server).store
        error = self.error(lambda: store.get_item(NS, "gone"), "not_found", 404)
        self.assertIn("No live item", str(error))
        self.error(lambda: store.delete_item(NS, "gone"), "not_found", 404)
        self.error(lambda: store.put_item(NS, KEY, VALUE), "forbidden", 403)
        self.error(lambda: store.search_items(NS, limit=101), "invalid_request", 400)
        self.error(lambda: store.search_items(NS, query="q"), "embedding_unavailable", 503)
        self.error(lambda: store.put_item(NS, KEY, {"text": "x" * 70_000}), "body_too_large", 413)
        self.masked(self.error(lambda: store.list_namespaces(max_depth=9), "invalid_request", 400))
        self.assertEqual(len(server.calls), 7)

    def test_bare_string_namespace_is_refused_before_sending(self):
        server = self.fixture(responder=lambda _call: json_reply({}))
        store = self.client(server).store
        for name, action in (("put", lambda: store.put_item("people", KEY, VALUE)),
                             ("get", lambda: store.get_item("people", KEY)),
                             ("delete", lambda: store.delete_item("people", KEY)),
                             ("search", lambda: store.search_items("people")),
                             ("prefix", lambda: store.list_namespaces(prefix="people")),
                             ("suffix", lambda: store.list_namespaces(suffix="people"))):
            with self.subTest(name=name):
                self.error(action, "invalid_request")
        self.assertEqual(server.calls, [])

    def test_store_requests_are_never_automatically_retried(self):
        for kind in ("put", "get", "delete", "search", "namespaces"):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(kind=kind, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"namespace":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(ITEM)])
                    store = self.client(server).store
                    action = {"put": lambda: store.put_item(NS, KEY, VALUE, ttl_seconds=60),
                              "get": lambda: store.get_item(NS, KEY),
                              "delete": lambda: store.delete_item(NS, KEY),
                              "search": lambda: store.search_items(NS, query="q"),
                              "namespaces": lambda: store.list_namespaces()}[kind]
                    self.error(action, "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(StoreContracts(name) for name in sorted(StoreContracts.__dict__)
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
