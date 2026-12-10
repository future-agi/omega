"""The header rule the Python client shares with the JavaScript client, over deterministic loopback HTTP.

Client headers (connect/get_client headers=), a store call's headers= and the generic
request(headers=) each refuse the names the client owns, before any request and without
repeating a value; None leaves a header out, values are trimmed, and an empty value is
refused. runs.wait and runs.join wait for the run without the client's timeout. Client
headers go on every stream connection. Protocol simulation only; no model or external API.
"""

import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import time
import unittest
from urllib.parse import urlsplit


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, sse_reply, frame, run_record = _helpers.json_reply, _helpers.sse_reply, _helpers.frame, _helpers.run_record
BASE_PATH, TOKEN, END = _helpers.BASE_PATH, _helpers.TOKEN, _helpers.END

NS = ["people"]
ITEM = {"namespace": NS, "key": "k", "value": {"a": 1}}
# Names the client owns: refused in client headers and in a store call's headers.
OWNED = ("authorization", "Authorization", "idempotency-key", "last-event-id", "accept", "content-type", "accept-encoding",
         "origin", "cookie", "prefer")
# Names the HTTP connection owns: refused everywhere, the generic request() included.
FRAMING = ("host", "content-length", "transfer-encoding", "connection", "keep-alive", "te", "upgrade", "expect",
           "proxy-authorization", "Proxy-Anything")
SECRET = "do-not-echo-this-value"


class ClientHeaderRuleContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.module = importlib.import_module("omega_client")
        self.aio = importlib.import_module("omega_client.aio")

    def headed(self, server, headers, timeout=0.5):
        return self.connect(server.url, TOKEN, timeout=timeout, headers=headers)

    def refused(self, operation, *words):
        error = self.error(operation, "invalid_request")
        self.assertNotIn(SECRET, str(error))
        self.assertNotIn(SECRET, repr(error.details))
        self.masked(error)
        for word in words:
            self.assertIn(word, str(error))
        return error

    def sent(self, server, name):
        return [call["headers"].get(name) for call in server.calls]

    # Client headers.

    def test_client_headers_refuse_every_name_the_client_or_the_connection_owns(self):
        server = self.fixture()
        for name in OWNED + FRAMING:
            with self.subTest(name=name):
                self.refused(lambda: self.headed(server, {name: SECRET}), name.lower())
                self.refused(lambda: self.module.get_sync_client(url=server.url, api_key=TOKEN, headers={name: SECRET}))
                self.refused(lambda: self.aio.async_connect(server.url, TOKEN, headers={name: SECRET}))
        self.assertEqual(server.calls, [])

    def test_a_client_authorization_header_says_to_pass_the_token_as_api_key(self):
        server = self.fixture()
        self.refused(lambda: self.headed(server, {"Authorization": "Bearer " + SECRET}), "api_key")
        self.refused(lambda: self.module.get_sync_client(url=server.url, api_key=TOKEN, headers={"authorization": SECRET}), "api_key")

    def test_none_leaves_a_client_header_out_and_values_are_trimmed(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        self.headed(server, {"x-tenant": "  acme\t", "x-skip": None}).info()
        headers = server.calls[0]["headers"]
        self.assertEqual(headers.get("x-tenant"), "acme")
        self.assertNotIn("x-skip", headers)

    def test_an_empty_client_header_value_is_refused(self):
        server = self.fixture()
        for value in ("", " ", "\t ", "  \t"):
            with self.subTest(value=repr(value)):
                self.refused(lambda: self.headed(server, {"x-tenant": value}), "empty")
        self.assertEqual(server.calls, [])

    def test_no_content_type_goes_on_a_request_without_a_body(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        client = self.headed(server, {"x-tenant": "acme"})
        client.info()
        client.store.get_item(NS, "k")
        client.store.delete_item(NS, "k")
        client.store.put_item(NS, "k", {"a": 1})
        self.assertEqual(self.sent(server, "content-type"), [None, None, None, "application/json"])

    # A store call's headers.

    def test_store_call_headers_refuse_the_same_names(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        store = self.client(server).store
        for name in OWNED + FRAMING:
            with self.subTest(name=name):
                self.refused(lambda: store.get_item(NS, "k", headers={name: SECRET}))
                self.refused(lambda: store.put_item(NS, "k", {"a": 1}, headers={name: SECRET}))
        self.assertEqual(server.calls, [])

    def test_store_call_headers_omit_none_trim_values_and_refuse_empty_ones(self):
        server = self.fixture(responder=lambda _call: json_reply(ITEM))
        store = self.headed(server, {"x-tenant": "client"}).store
        store.get_item(NS, "k", headers={"x-tenant": None, "x-call": " yes "})
        headers = server.calls[0]["headers"]
        self.assertEqual((headers.get("x-tenant"), headers.get("x-call")), ("client", "yes"))
        self.refused(lambda: store.get_item(NS, "k", headers={"x-call": "  "}), "empty")
        self.assertEqual(len(server.calls), 1)

    # The generic request().

    def test_request_refuses_the_stream_cursor_and_the_connection_names(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.client(server)
        for name in ("last-event-id", "Last-Event-ID") + FRAMING:
            with self.subTest(name=name):
                self.refused(lambda: client.request("GET", "/studio/v1/info", headers={name: SECRET}), name.lower())
        self.assertEqual(server.calls, [])

    def test_request_sends_the_names_typed_methods_refuse(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        given = {"accept": "application/json", "content-type": "application/json", "accept-encoding": "identity",
                 "origin": "https://app.example", "cookie": "a=b", "prefer": "respond-async", "idempotency-key": "k-1"}
        self.client(server).request("POST", "/studio/v1/echo", {"a": 1}, headers=given)
        headers = server.calls[0]["headers"]
        self.assertEqual({name: headers.get(name) for name in given}, given)

    def test_request_takes_the_clients_own_authorization_and_refuses_another(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.client(server)
        client.request("GET", "/studio/v1/info", headers={"Authorization": "Bearer " + TOKEN})
        self.assertEqual(server.calls[0]["headers"].get("authorization"), "Bearer " + TOKEN)
        self.refused(lambda: client.request("GET", "/studio/v1/info", headers={"authorization": "Bearer " + SECRET}), "token")
        self.assertEqual(len(server.calls), 1)

    def test_request_omits_none_trims_values_and_refuses_empty_ones(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.client(server)
        client.request("GET", "/studio/v1/info", headers={"x-a": None, "x-b": "\tb "})
        headers = server.calls[0]["headers"]
        self.assertNotIn("x-a", headers)
        self.assertEqual(headers.get("x-b"), "b")
        self.refused(lambda: client.request("GET", "/studio/v1/info", headers={"x-b": ""}), "empty")
        self.assertEqual(len(server.calls), 1)

    # runs.wait and runs.join outlast the client's timeout; other calls keep it.

    def test_wait_and_join_wait_for_the_run_past_the_client_timeout(self):
        def slow(call):
            time.sleep(0.8)
            path = urlsplit(call["path"]).path
            if path.endswith("/join"):
                return json_reply(run_record())
            return json_reply(run_record(status="succeeded"))
        server = self.fixture(responder=slow)
        client = self.client(server)  # timeout=0.5
        self.assertEqual(client.runs.wait({"input": "hi"})["status"], "succeeded")
        self.assertEqual(client.runs.join("r1")["status"], "succeeded")
        self.error(lambda: client.info(), "network_error")

    # Streams.

    def test_client_headers_go_on_every_stream_connection_and_the_stream_owns_last_event_id(self):
        server = self.fixture([sse_reply(frame("values", {"n": 1}, "7")), sse_reply(END)])
        stream = self.stream(self.headed(server, {"x-tenant": "acme"}), "r1")
        list(stream)
        self.assertEqual(len(server.calls), 2)
        self.assertEqual(self.sent(server, "x-tenant"), ["acme", "acme"])
        self.assertEqual(self.sent(server, "last-event-id"), [None, "7"])

    def test_a_resumed_stream_carries_its_last_event_id_and_the_client_headers(self):
        server = self.fixture([sse_reply(END)])
        list(self.stream(self.headed(server, {"x-tenant": "acme"}), "r1", last_event_id="5"))
        self.assertEqual((self.sent(server, "x-tenant"), self.sent(server, "last-event-id")), (["acme"], ["5"]))

    def test_an_asyncio_stream_carries_the_client_headers(self):
        server = self.fixture([sse_reply(END)])
        async def exercise():
            client = self.aio.async_connect(server.url, TOKEN, timeout=0.5, headers={"x-tenant": "acme"})
            stream = await client.runs.join_stream("r1", reconnect_delay=0, idle_timeout=0.5)
            return [part async for part in stream]
        self.assertEqual(len(asyncio.run(exercise())), 1)
        self.assertEqual(self.sent(server, "x-tenant"), ["acme"])

    def test_request_refuses_a_content_type_without_a_body(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.client(server)
        self.refused(lambda: client.request("GET", "/studio/v1/info", headers={"content-type": "text/plain"}), "content-type")
        self.assertEqual(server.calls, [])

    def test_wait_checks_its_headers_as_create_does(self):
        server = self.fixture(responder=lambda _call: json_reply(run_record(status="succeeded")))
        runs = self.client(server).runs
        for key in ("a\r\nb", "", "  "):
            with self.subTest(key=repr(key)):
                for method in (runs.create, runs.wait):
                    self.error(lambda: method({"input": "hi"}, idempotency_key=key), "invalid_request")
        self.assertEqual(server.calls, [])
        runs.wait({"input": "hi"}, idempotency_key=" k-1 ")
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "k-1")

    def test_requests_after_close_still_work(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        client = self.client(server)
        client.close()
        self.assertEqual(client.info(), {"ok": True})


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ClientHeaderRuleContracts(name) for name in sorted(ClientHeaderRuleContracts.__dict__)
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
