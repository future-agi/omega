"""OmegaStore contracts against the existing agent-server keyed-store routes.

Run only on the assigned cloud rig, as a script with python3 -I and the real
langgraph extra installed. This scripted Client opener is not live-server
acceptance evidence. All named cases assert the absent adapter at base before
importing the optional dependency; no sockets, models, or external APIs run.
"""

import asyncio
from collections import deque
from datetime import datetime
import importlib
import importlib.util
import io
import json
from pathlib import Path
import socket
import subprocess
import sys
import threading
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
SRC = HERE.parent / "src"
sys.path.insert(0, str(SRC))
sys.dont_write_bytecode = True
BASE = "https://store.example.test/team"
TOKEN = "synthetic-langgraph-fixture-only"
ITEMS = "/studio/v1/store/items"
NAMESPACES = "/studio/v1/store/namespaces"
MISSING = {"error": {"code": "not_found",
                     "message": "No live item has this namespace and key."}}
NS = ("users", "fixture-user", "notes/é")
KEY = "preference /?#é"
VALUE = {"text": "I prefer green tea", "kind": "preference",
         "nested": {"enabled": False, "count": 0, "empty": None}}
CREATED = "2026-01-01T00:00:00+00:00"
UPDATED = "2026-01-02T00:00:00+00:00"


def item(namespace=NS, key=KEY, value=None):
    return {"namespace": list(namespace), "key": key,
            "value": VALUE if value is None else value,
            "created_at": CREATED, "updated_at": UPDATED, "expiresAt": None}


class Reply(io.BytesIO):
    def __init__(self, value, status):
        super().__init__(json.dumps(value, ensure_ascii=False).encode("utf-8"))
        self.status = status


class FakeTransport:
    """Scripted opener: retain real Client JSON/auth/error handling, no network."""

    def __init__(self, case):
        self.case, self.replies, self.calls = case, deque(), []
        self.threads = []

    def expect(self, method, path, body, reply, *, status=200, query=None):
        self.replies.append((method, path, body, reply, status, query or {}))

    def open(self, request, *, timeout):
        self.case.assertTrue(self.replies, "Unexpected HTTP request")
        method, path, body, reply, status, expected_query = self.replies.popleft()
        actual = urlsplit(request.full_url)
        query = parse_qs(actual.query, keep_blank_values=True)
        if "namespace" in query:
            query["namespace"] = [json.loads(value) for value in query["namespace"]]
        decoded = json.loads(request.data) if request.data is not None else None
        self.calls.append((request.get_method(), actual.path, query, decoded))
        self.threads.append(threading.get_ident())
        self.case.assertEqual(request.get_method(), method)
        self.case.assertEqual(actual.scheme + "://" + actual.netloc + actual.path,
                              BASE + path)
        self.case.assertEqual(query, expected_query)
        self.case.assertEqual(decoded, body)
        self.case.assertEqual(request.get_header("Authorization"), "Bearer " + TOKEN)
        self.case.assertEqual(timeout, 0.5)
        response = Reply(reply, status)
        if status >= 400:
            raise HTTPError(request.full_url, status, "fixture response", {}, response)
        return response


class OmegaStoreTests(unittest.TestCase):
    def setUp(self):
        for name in ("getaddrinfo", "create_connection"):
            guard = mock.patch.object(socket, name,
                                      side_effect=AssertionError("Network is forbidden"))
            guard.start()
            self.addCleanup(guard.stop)
        package = importlib.util.find_spec("omega_client")
        self.assertIsNotNone(package, "Load omega_client from the sibling src directory")
        self.assertTrue(any(SRC.resolve() in Path(path).resolve().parents
                            for path in package.submodule_search_locations or []),
                        "Do not load an installed omega_client instead of this checkout")
        self.assertIsNotNone(importlib.util.find_spec("omega_client.langgraph_store"),
                             "OmegaStore adapter is absent at base; existing store routes need the adapter")
        module = importlib.import_module("omega_client.langgraph_store")
        self.assertTrue(callable(getattr(module, "OmegaStore", None)),
                        "omega_client.langgraph_store must export OmegaStore")
        # A GREEN proof must install the real optional extra, not stub BaseStore.
        from langgraph.store.base import BaseStore, Item, SearchItem
        from omega_client import Client, RemoteAgentError
        self.item_type, self.search_item_type = Item, SearchItem
        self.error_type = RemoteAgentError
        self.client = Client(BASE, TOKEN, timeout=0.5)
        self.transport = FakeTransport(self)
        self.client._opener = self.transport
        self.store = module.OmegaStore(self.client)
        self.assertIsInstance(self.store, BaseStore)
        self.assertEqual(self.transport.calls, [], "Construction must not dispatch HTTP")
        self.addCleanup(self.assert_drained)

    def assert_drained(self):
        self.assertEqual(len(self.transport.replies), 0, "Expected request was not dispatched")

    def expect_get(self, reply, *, status=200, key=KEY):
        self.transport.expect("GET", ITEMS, None, reply, status=status,
                              query={"namespace": [list(NS)], "key": [key], "refresh_ttl": ["true"]})

    def test_put_get_round_trip(self):
        self.transport.expect("PUT", ITEMS,
                              {"namespace": list(NS), "key": KEY, "value": VALUE}, item())
        self.expect_get(item())
        self.assertIsNone(self.store.put(NS, KEY, VALUE))
        result = self.store.get(NS, KEY)
        self.assertIsInstance(result, self.item_type)
        self.assertEqual((result.namespace, result.key, result.value), (NS, KEY, VALUE))
        self.assertEqual(result.created_at, datetime.fromisoformat(CREATED))
        self.assertEqual(result.updated_at, datetime.fromisoformat(UPDATED))
        # A fresh adapter over the same transport must not rely on a local dict.
        self.expect_get(item())
        again = type(self.store)(self.client).get(NS, KEY)
        self.assertEqual(again.value, VALUE)

    def test_search_by_query_and_filter(self):
        prefix, filters = NS[:2], {"kind": "preference"}
        self.transport.expect("POST", ITEMS + "/search",
                              {"namespace_prefix": list(prefix), "query": "green tea",
                               "filter": filters, "limit": 2, "offset": 1, "refresh_ttl": True},
                              {"mode": "semantic", "items": [{**item(), "score": 0.75}]})
        results = self.store.search(prefix, query="green tea", filter=filters,
                                    limit=2, offset=1)
        self.assertEqual(len(results), 1)
        result = results[0]
        self.assertIsInstance(result, self.search_item_type)
        self.assertEqual((result.namespace, result.key, result.value), (NS, KEY, VALUE))
        self.assertEqual(result.score, 0.75)
        self.assertEqual(result.created_at, datetime.fromisoformat(CREATED))
        self.assertEqual(result.updated_at, datetime.fromisoformat(UPDATED))
        self.assertEqual(filters, {"kind": "preference"})

    def test_delete(self):
        self.transport.expect("PUT", ITEMS,
                              {"namespace": list(NS), "key": KEY, "value": VALUE}, item())
        self.expect_get(item())
        self.transport.expect("DELETE", ITEMS, None, {"deleted": True},
                              query={"namespace": [list(NS)], "key": [KEY]})
        self.expect_get(MISSING, status=404)
        self.assertIsNone(self.store.put(NS, KEY, VALUE))
        self.assertIsNotNone(self.store.get(NS, KEY))
        self.assertIsNone(self.store.delete(NS, KEY))
        self.assertIsNone(self.store.get(NS, KEY))

    def test_list_namespaces_with_prefix(self):
        namespaces = [list(NS), ["users", "fixture-user", "preferences"]]
        self.transport.expect("POST", NAMESPACES,
                              {"prefix": ["users", "fixture-user"], "limit": 10, "offset": 0},
                              namespaces)
        result = self.store.list_namespaces(prefix=NS[:2], limit=10, offset=0)
        self.assertEqual(result, [tuple(namespace) for namespace in namespaces])

    def test_missing_key_returns_none(self):
        self.expect_get(MISSING, status=404, key="missing")
        self.assertIsNone(self.store.get(NS, "missing"))
        # An unsupported route, auth failure, or outage is not an absent memory.
        for status, code in ((404, "not_found"), (401, "unauthorized"),
                             (403, "forbidden"), (500, "server_error")):
            with self.subTest(status=status, code=code):
                self.expect_get({"error": {"code": code, "message": "fixture refusal"}},
                                status=status, key="missing")
                with self.assertRaises(self.error_type) as caught:
                    self.store.get(NS, "missing")
                self.assertEqual((caught.exception.status, caught.exception.code), (status, code))


    def mixed_ops(self):
        from langgraph.store.base import GetOp, PutOp, SearchOp, ListNamespacesOp, MatchCondition
        self.transport.expect("PUT", ITEMS,
                              {"namespace": list(NS), "key": KEY, "value": VALUE}, item())
        self.expect_get(item())
        self.transport.expect("POST", ITEMS + "/search",
                              {"namespace_prefix": list(NS[:2]), "limit": 10,
                               "offset": 0, "refresh_ttl": True},
                              {"mode": "list", "items": [{**item(), "score": None}]})
        self.transport.expect("POST", NAMESPACES,
                              {"prefix": list(NS[:2]), "limit": 100, "offset": 0}, [list(NS)])
        self.transport.expect("DELETE", ITEMS, None, {"deleted": True},
                              query={"namespace": [list(NS)], "key": [KEY]})
        self.expect_get(MISSING, status=404)
        return [PutOp(NS, KEY, VALUE), GetOp(NS, KEY), SearchOp(NS[:2]),
                ListNamespacesOp(match_conditions=(MatchCondition("prefix", NS[:2]),)),
                PutOp(NS, KEY, None), GetOp(NS, KEY)]

    def assert_mixed(self, result):
        self.assertEqual(len(result), 6)
        self.assertIsNone(result[0])
        self.assertIsInstance(result[1], self.item_type)
        self.assertEqual(result[1].value, VALUE)
        self.assertIsInstance(result[2][0], self.search_item_type)
        self.assertEqual(result[2][0].namespace, NS)
        self.assertIsNone(result[2][0].score)
        self.assertEqual(result[3], [NS])
        self.assertIsNone(result[4])
        self.assertIsNone(result[5])

    def test_batch_mixed_ops(self):
        self.assert_mixed(self.store.batch(op for op in self.mixed_ops()))
        self.assertEqual(self.store.batch(iter(())), [])

    def test_value_none_delete(self):
        from langgraph.store.base import PutOp
        query = {"namespace": [list(NS)], "key": [KEY]}
        self.transport.expect("DELETE", ITEMS, None, {"deleted": True}, query=query)
        self.transport.expect("DELETE", ITEMS, None, MISSING, status=404, query=query)
        self.assertEqual(self.store.batch([PutOp(NS, KEY, None), PutOp(NS, KEY, None)]),
                         [None, None])
        self.transport.expect("DELETE", ITEMS, None,
                              {"error": {"code": "not_found", "message": "Store access refused."}},
                              status=404, query=query)
        with self.assertRaises(self.error_type):
            self.store.delete(NS, KEY)

    def test_abatch_mixed_ops(self):
        async def exercise():
            loop_thread = threading.get_ident()
            self.assert_mixed(await self.store.abatch(op for op in self.mixed_ops()))
            self.assertTrue(all(thread != loop_thread for thread in self.transport.threads),
                            "Synchronous Client HTTP must not block the event loop")
            self.assertEqual(await self.store.abatch(iter(())), [])
            self.expect_get(item())
            self.assertEqual((await self.store.aget(NS, KEY)).value, VALUE)
        asyncio.run(exercise())

    def test_ttl_refresh_and_index_options(self):
        from langgraph.store.base import PutOp
        self.assertTrue(self.store.supports_ttl)
        self.transport.expect("PUT", ITEMS,
                              {"namespace": list(NS), "key": KEY, "value": VALUE,
                               "ttlSeconds": 90, "index": False}, item())
        self.assertIsNone(self.store.put(NS, KEY, VALUE, ttl=1.5, index=False))
        self.transport.expect("PUT", ITEMS,
                              {"namespace": list(NS), "key": KEY, "value": VALUE,
                               "index": ["text"]}, item())
        self.assertIsNone(self.store.put(NS, KEY, VALUE, index=["text"]))
        self.transport.expect("GET", ITEMS, None, item(),
                              query={"namespace": [list(NS)], "key": [KEY],
                                     "refresh_ttl": ["false"]})
        self.assertIsNotNone(self.store.get(NS, KEY, refresh_ttl=False))
        self.transport.expect("POST", ITEMS + "/search",
                              {"namespace_prefix": list(NS), "limit": 10, "offset": 0,
                               "refresh_ttl": False}, {"mode": "list", "items": []})
        self.assertEqual(self.store.search(NS, refresh_ttl=False), [])
        for ttl in (0, -1, 0.001, float("inf"), float("nan"), True, 525601):
            with self.subTest(ttl=ttl), self.assertRaises(ValueError):
                self.store.batch([PutOp(NS, KEY, VALUE, ttl=ttl)])

    def test_namespace_conditions_and_depth(self):
        from langgraph.store.base import ListNamespacesOp, MatchCondition
        self.transport.expect("POST", NAMESPACES,
                              {"prefix": ["users", "*"], "suffix": ["notes/é"],
                               "max_depth": 2, "limit": 2, "offset": 1}, [["users", "fixture-user"]])
        self.assertEqual(self.store.list_namespaces(prefix=("users", "*"), suffix=("notes/é",),
                                                    max_depth=2, limit=2, offset=1),
                         [("users", "fixture-user")])
        self.transport.expect("POST", NAMESPACES,
                              {"prefix": ["users", "fixture-user"], "suffix": ["*", "notes/é"],
                               "limit": 100, "offset": 0}, [list(NS)])
        conditions = (MatchCondition("prefix", ("users", "*")),
                      MatchCondition("prefix", NS[:2]),
                      MatchCondition("suffix", ("notes/é",)),
                      MatchCondition("suffix", ("*", "notes/é")))
        self.assertEqual(self.store.batch([ListNamespacesOp(match_conditions=conditions)]), [[NS]])
        incompatible = (MatchCondition("prefix", ("users",)), MatchCondition("prefix", ("other",)))
        self.assertEqual(self.store.batch([ListNamespacesOp(match_conditions=incompatible)]), [[]])

    def test_empty_namespace_and_falsey_values(self):
        from langgraph.store.base import PutOp, GetOp
        self.transport.expect("PUT", ITEMS, {"namespace": [], "key": KEY, "value": {}},
                              item(namespace=(), value={}))
        self.transport.expect("GET", ITEMS, None, item(namespace=(), value={}),
                              query={"namespace": [[]], "key": [KEY], "refresh_ttl": ["true"]})
        result = self.store.batch([PutOp((), KEY, {}), GetOp((), KEY)])
        self.assertIsNone(result[0])
        self.assertEqual((result[1].namespace, result[1].value), ((), {}))

    def test_unknown_timestamps_stay_unknown(self):
        legacy = {**item(), "created_at": None, "updated_at": None}
        self.expect_get(legacy)
        result = self.store.get(NS, KEY)
        self.assertIsNone(result.created_at)
        self.assertIsNone(result.updated_at)

    def test_public_export_and_lazy_dependency(self):
        from omega_client import OmegaStore
        self.assertIs(type(self.store), OmegaStore)
        # Fresh interpreter verifies absence without replacing real BaseStore in this process.
        script = r'''
import builtins
import importlib
import sys
sys.path.insert(0, sys.argv[1])
original = builtins.__import__
attempts = []
def guarded(name, *args, **kwargs):
    if name == "langgraph" or name.startswith("langgraph."):
        attempts.append(name)
        raise ModuleNotFoundError("synthetic absent optional dependency", name="langgraph")
    return original(name, *args, **kwargs)
builtins.__import__ = guarded
import omega_client
adapter = importlib.import_module("omega_client.langgraph_store")
assert not attempts, "Importing either module must not import langgraph"
for target in (omega_client, adapter):
    try:
        target.OmegaStore
    except ImportError as error:
        assert "omega-client[langgraph]" in str(error), str(error)
    else:
        raise AssertionError("Missing optional dependency must give installation guidance")
try:
    omega_client.not_an_export
except AttributeError:
    pass
else:
    raise AssertionError("Unknown package attribute must raise AttributeError")
'''
        result = subprocess.run([sys.executable, "-I", "-B", "-c", script, str(SRC)],
                                capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_batch_fail_fast_preserves_errors(self):
        from langgraph.store.base import GetOp, PutOp
        self.expect_get({"error": {"code": "forbidden", "message": TOKEN}}, status=403)
        with self.assertRaises(self.error_type) as caught:
            self.store.batch([GetOp(NS, KEY), PutOp(NS, KEY, VALUE)])
        self.assertEqual(caught.exception.code, "forbidden")
        self.assertNotIn(TOKEN, str(caught.exception))
        self.transport.expect("POST", ITEMS + "/search",
                              {"namespace_prefix": list(NS), "query": "tea", "limit": 10,
                               "offset": 0, "refresh_ttl": True},
                              {"error": {"code": "embedding_unavailable", "message": "Unavailable"}},
                              status=503)
        with self.assertRaises(self.error_type) as caught:
            self.store.search(NS, query="tea")
        self.assertEqual(caught.exception.code, "embedding_unavailable")

    def test_unsupported_operation(self):
        with self.assertRaises(TypeError):
            self.store.batch([object()])


if __name__ == "__main__":
    unittest.main(verbosity=2)
