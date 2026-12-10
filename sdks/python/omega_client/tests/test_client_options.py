"""Client-wide headers, close()/aclose() with context managers, and per-call store headers, over deterministic loopback HTTP.

The names follow the LangGraph SDK: ``headers=`` on the constructors and on the
store methods, ``close()`` with ``with`` on the synchronous client and
``aclose()`` with ``async with`` on the asyncio client. Protocol simulation
only; no model or external API is used.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
BASE_PATH, TOKEN = _helpers.BASE_PATH, _helpers.TOKEN

ITEMS = "/studio/v1/store/items"
NS = ["people", "reader"]
ITEM = {"namespace": NS, "key": "k", "value": {"a": 1}, "created_at": "1970-01-01T00:00:01.000Z",
        "updated_at": "1970-01-01T00:00:01.000Z"}
STORE_CALLS = (
    ("put_item", (NS, "k", {"a": 1}), "PUT"),
    ("get_item", (NS, "k"), "GET"),
    ("delete_item", (NS, "k"), "DELETE"),
    ("search_items", (NS,), "POST"),
    ("list_namespaces", (), "POST"),
)
BAD_HEADERS = (
    "x-tenant: a",
    [("x-tenant", "a")],
    {"": "a"},
    {"x tenant": "a"},
    {"x-tenant:": "a"},
    {1: "a"},
    {"x-tenant": 1},
    {"x-tenant": ""},
    {"x-tenant": b"a"},
    {"x-tenant": "a\r\nx-injected: b"},
    {"x-tenant": "a\nb"},
    {"x-tenant": "a\x00"},
    {"x-tenant": "café"},
    {"x-tenant": "a\x7f"},
    {"x-tenant": "a\x1b"},
    {"X-Tenant": "a", "x-tenant": "b"},
)
STORE_RESERVED = ("accept", "Content-Type")
RESERVED = ("authorization", "Authorization", "AUTHORIZATION", "host", "content-length", "transfer-encoding",
            "connection", "idempotency-key")


class ClientOptionsContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.module = importlib.import_module("omega_client")
        self.aio = importlib.import_module("omega_client.aio")

    def headed(self, server, headers, **options):
        return self.connect(server.url, TOKEN, timeout=0.5, headers=headers, **options)

    def sent(self, server, name):
        return [call["headers"].get(name) for call in server.calls]

    # Constructors take headers=.

    def test_every_constructor_takes_a_keyword_only_headers_option_defaulting_to_none(self):
        for owner, name in ((self.module, "connect"), (self.module, "get_sync_client"), (self.module, "get_client"),
                            (self.aio, "async_connect"), (self.aio, "get_client"), (self.module, "Client")):
            with self.subTest(constructor=f"{owner.__name__}.{name}"):
                parameters = inspect.signature(getattr(owner, name)).parameters
                self.assertIn("headers", parameters)
                self.assertIs(parameters["headers"].default, None)
                self.assertIs(parameters["headers"].kind, inspect.Parameter.KEYWORD_ONLY)

    def test_langgraph_factories_list_headers_between_api_key_and_timeouts(self):
        for owner, name in ((self.module, "get_sync_client"), (self.module, "get_client"), (self.aio, "get_client")):
            with self.subTest(factory=f"{owner.__name__}.{name}"):
                self.assertEqual(list(inspect.signature(getattr(owner, name)).parameters), ["url", "api_key", "headers", "timeout", "connect_timeout"])

    def test_client_headers_go_on_every_request_beside_the_bearer_token(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.headed(server, {"X-Tenant": "acme", "x-trace": "t-1"})
        client.info()
        client.threads.create(idempotency_key="key-1")
        client.store.put_item(NS, "k", {"a": 1})
        client.request("GET", "/studio/v1/entries", headers={"x-call": "yes"})
        self.assertEqual(len(server.calls), 4)
        self.assertEqual(self.sent(server, "x-tenant"), ["acme"] * 4)
        self.assertEqual(self.sent(server, "x-trace"), ["t-1"] * 4)
        self.assertEqual(self.sent(server, "authorization"), ["Bearer " + TOKEN] * 4)
        self.assertEqual(self.sent(server, "idempotency-key"), [None, "key-1", None, None])
        self.assertEqual(self.sent(server, "x-call"), [None, None, None, "yes"])

    def test_client_headers_go_on_a_stream_request(self):
        server = self.fixture(responder=lambda _call: _helpers.sse_reply(_helpers.END))
        stream = self.stream(self.headed(server, {"x-tenant": "acme"}), "r1")
        list(stream)
        self.assertTrue(server.calls)
        self.assertEqual(self.sent(server, "x-tenant"), ["acme"] * len(server.calls))
        self.assertEqual(self.sent(server, "accept"), ["text/event-stream"] * len(server.calls))

    def test_per_call_headers_win_over_client_headers(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.headed(server, {"x-tenant": "acme"})
        client.request("POST", "/studio/v1/echo", {"a": 1}, headers={"x-tenant": "call", "prefer": "respond-async"})
        headers = server.calls[0]["headers"]
        self.assertEqual((headers.get("accept"), headers.get("content-type")), ("application/json", "application/json"))
        self.assertEqual((headers.get("x-tenant"), headers.get("prefer")), ("call", "respond-async"))

    def test_a_tab_inside_a_header_value_is_sent(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        client = self.headed(server, {"x-tenant": "a\tb"})
        client.store.get_item(NS, "k", headers={"x-store": "c\td"})
        self.assertEqual((self.sent(server, "x-tenant"), self.sent(server, "x-store")), (["a\tb"], ["c\td"]))

    def test_a_remote_tools_cancel_request_carries_the_client_headers(self):
        cancelled = __import__("threading").Event()
        def respond(call):
            path = call["path"].split("?")[0]
            if call["method"] == "POST" and path.endswith("/runs"):
                return json_reply(_helpers.run_record(status="running"), 202)
            if call["method"] == "GET" and path.endswith("/runs/r1/stream"):
                return json_reply({}, 502)
            if call["method"] == "GET" and path.endswith("/runs/r1"):
                return json_reply(_helpers.run_record(status="running"))
            if call["method"] == "POST" and path.endswith("/runs/r1/cancel"):
                cancelled.set()
                return json_reply(_helpers.run_record(status="cancelled"))
            return json_reply({"error": {"code": "unexpected_fixture_route"}}, 598)
        server = self.fixture(responder=respond)
        tool = self.module.as_tool(self.headed(server, {"x-tenant": "acme"}), name="support", description="Answers support questions.")
        self.error(lambda: tool.execute({"input": "hi"}), "http_502", 502)
        self.assertTrue(cancelled.wait(2))
        self.assertEqual(server.calls[-1]["path"], BASE_PATH + "/studio/v1/runs/r1/cancel")
        self.assertEqual(self.sent(server, "x-tenant"), ["acme"] * len(server.calls))

    def test_client_headers_are_copied_at_construction(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        given = {"x-tenant": "acme"}
        client = self.headed(server, given)
        given["x-tenant"] = "changed"
        given["x-other"] = "added"
        client.info()
        self.assertEqual(server.calls[0]["headers"].get("x-tenant"), "acme")
        self.assertNotIn("x-other", server.calls[0]["headers"])

    def test_headers_none_or_empty_send_the_same_request_as_before(self):
        plain, none, empty = (self.fixture(responder=lambda _call: json_reply({"ok": True})) for _ in range(3))
        self.client(plain).info()
        self.headed(none, None).info()
        self.headed(empty, {}).info()
        expected = {k: v for k, v in plain.calls[0]["headers"].items() if k != "host"}
        for server in (none, empty):
            self.assertEqual({k: v for k, v in server.calls[0]["headers"].items() if k != "host"}, expected)

    def test_invalid_or_reserved_client_headers_are_refused_at_construction(self):
        server = self.fixture()
        cases = list(BAD_HEADERS) + [{name: TOKEN} for name in RESERVED]
        for headers in cases:
            with self.subTest(headers=repr(headers)):
                error = self.error(lambda: self.headed(server, headers), "invalid_request")
                self.assertIn("header", str(error).lower())
                self.assertNotIn("x-injected", str(error))
                self.masked(error)
        self.assertEqual(server.calls, [])

    def test_factories_pass_headers_through(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        self.module.get_sync_client(url=server.url, api_key=TOKEN, headers={"x-tenant": "sync"}).info()
        async def exercise():
            await self.module.get_client(url=server.url, api_key=TOKEN, headers={"x-tenant": "factory"}).info()
            await self.aio.get_client(url=server.url, api_key=TOKEN, headers={"x-tenant": "aio-factory"}).info()
            await self.aio.async_connect(server.url, TOKEN, headers={"x-tenant": "aio"}).info()
        asyncio.run(exercise())
        self.assertEqual(self.sent(server, "x-tenant"), ["sync", "factory", "aio-factory", "aio"])
        self.assertEqual(self.sent(server, "authorization"), ["Bearer " + TOKEN] * 4)

    def test_async_factories_refuse_bad_headers_before_any_request(self):
        server = self.fixture()
        self.error(lambda: self.aio.async_connect(server.url, TOKEN, headers={"authorization": "x"}), "invalid_request")
        self.error(lambda: self.module.get_client(url=server.url, api_key=TOKEN, headers={"x": "a\r\n"}), "invalid_request")
        self.assertEqual(server.calls, [])

    # close() and context managers.

    def test_close_is_a_safe_repeatable_no_op_that_sends_nothing(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.client(server)
        self.assertIsNone(client.close())
        self.assertIsNone(client.close())
        self.assertEqual(server.calls, [])

    def test_with_returns_the_client_and_closes_it_on_exit(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        with self.client(server) as client:
            self.assertIsInstance(client, self.module.Client)
            self.assertEqual(client.info(), {"ok": True})
        closed = []
        original = self.module.Client.close
        try:
            self.module.Client.close = lambda own: closed.append(own)
            with self.assertRaises(KeyError):
                with self.client(server) as client:
                    raise KeyError("raised inside")
        finally:
            self.module.Client.close = original
        self.assertEqual(closed, [client])
        self.assertEqual(len(server.calls), 1)

    def test_aclose_and_async_with_on_the_asyncio_client(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        async def exercise():
            client = self.aio.async_connect(server.url, TOKEN, timeout=0.5)
            self.assertTrue(inspect.iscoroutinefunction(client.aclose))
            self.assertIsNone(await client.aclose())
            self.assertIsNone(await client.aclose())
            async with self.aio.async_connect(server.url, TOKEN, timeout=0.5) as entered:
                self.assertIsInstance(entered, self.aio.AsyncClient)
                return await entered.info()
        self.assertEqual(asyncio.run(exercise()), {"ok": True})
        self.assertEqual(len(server.calls), 1)

    def test_async_with_closes_the_wrapped_client_on_error(self):
        server = self.fixture()
        closed = []
        original = self.module.Client.close
        async def exercise():
            async with self.aio.async_connect(server.url, TOKEN) as client:
                raise KeyError("raised inside")
        try:
            self.module.Client.close = lambda own: closed.append(own)
            with self.assertRaises(KeyError):
                asyncio.run(exercise())
        finally:
            self.module.Client.close = original
        self.assertEqual(len(closed), 1)
        self.assertEqual(server.calls, [])

    # Store per-call headers.

    def test_each_store_method_takes_a_keyword_only_headers_option(self):
        store = self.client(self.fixture()).store
        for name, _args, _method in STORE_CALLS:
            with self.subTest(method=name):
                parameter = inspect.signature(getattr(store, name)).parameters.get("headers")
                self.assertIsNotNone(parameter)
                self.assertIs(parameter.default, None)
                self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)

    def test_store_headers_are_sent_and_merged_over_the_client_headers(self):
        for name, args, method in STORE_CALLS:
            with self.subTest(method=name):
                server = self.fixture(responder=lambda _call: json_reply(ITEM))
                store = self.headed(server, {"x-tenant": "client", "x-trace": "t-1"}).store
                getattr(store, name)(*args, headers={"X-Tenant": "call", "x-store": "yes"})
                self.assertEqual(len(server.calls), 1)
                headers = server.calls[0]["headers"]
                self.assertEqual(server.calls[0]["method"], method)
                self.assertEqual((headers.get("x-tenant"), headers.get("x-trace"), headers.get("x-store")), ("call", "t-1", "yes"))
                self.assertEqual(headers.get("authorization"), "Bearer " + TOKEN)

    def test_store_requests_without_headers_are_unchanged(self):
        for name, args, _method in STORE_CALLS:
            with self.subTest(method=name):
                before, after = (self.fixture(responder=lambda _call: json_reply(ITEM)) for _ in range(2))
                getattr(self.client(before).store, name)(*args)
                getattr(self.client(after).store, name)(*args, headers=None)
                self.assertEqual(_helpers.canonical_calls(after.calls), _helpers.canonical_calls(before.calls))

    def test_invalid_or_reserved_store_headers_are_refused_before_any_request(self):
        cases = list(BAD_HEADERS) + [{name: TOKEN} for name in RESERVED + STORE_RESERVED]
        for name, args, _method in STORE_CALLS:
            for headers in cases:
                with self.subTest(method=name, headers=repr(headers)):
                    server = self.fixture(responder=lambda _call: json_reply(ITEM))
                    store = self.client(server).store
                    error = self.error(lambda: getattr(store, name)(*args, headers=headers), "invalid_request")
                    self.assertIn("header", str(error).lower())
                    self.masked(error)
                    self.assertEqual(server.calls, [])

    def test_store_headers_through_the_asyncio_client(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        async def exercise():
            async with self.aio.async_connect(server.url, TOKEN, timeout=0.5, headers={"x-tenant": "client"}) as client:
                await client.store.get_item(NS, "k", headers={"x-tenant": "call"})
                await client.store.search_items(NS, headers={"x-store": "yes"})
        asyncio.run(exercise())
        self.assertEqual(self.sent(server, "x-tenant"), ["call", "client"])
        self.assertEqual(self.sent(server, "x-store"), [None, "yes"])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ClientOptionsContracts(name) for name in sorted(ClientOptionsContracts.__dict__)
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
