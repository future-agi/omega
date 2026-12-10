"""Async client contracts over deterministic loopback HTTP.

Every awaited call is compared with the synchronous client on the real wire.
This is protocol simulation, not a native-agent acceptance test. No model or
external API is used.
"""

import argparse
import asyncio
import contextlib
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock


HERE = Path(__file__).resolve().parent
# Explicit sibling import also works under python -I, without admitting cwd.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
sse_reply = _helpers.sse_reply
frame = _helpers.frame
run_record = _helpers.run_record
canonical_calls = _helpers.canonical_calls
workflow_responder = _helpers.workflow_responder
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN, RUN_BODY, END = _helpers.BASE_PATH, _helpers.TOKEN, _helpers.RUN_BODY, _helpers.END

RESOURCES = ("threads", "runs", "assistants", "interrupts", "store")
NS = ["people", "reader"]
# (resource or None for the client, method, args, kwargs): every request-sending method.
CALLS = [
    (None, "info", (), {}),
    (None, "entries", (), {}),
    (None, "request", ("POST", "/custom", {"x": 1}, {"x-extra": "1"}), {}),
    ("threads", "create", ({"entryId": "echo"},), {"idempotency_key": "thread-key"}),
    ("threads", "list", (), {"status": "idle", "metadata": {"a": 1}, "limit": 2}),
    ("threads", "get", ("t /1",), {}),
    ("threads", "update", ("t1", {"name": "renamed"}), {}),
    ("threads", "delete", ("t1",), {}),
    ("threads", "state", ("t1",), {}),
    ("threads", "update_state", ("t1", {"title": "x"}), {"as_node": "draft", "checkpoint_id": "c1"}),
    ("threads", "history", ("t1",), {"limit": 5, "before": "c1"}),
    ("threads", "copy", ("t1",), {}),
    ("runs", "create", (RUN_BODY,), {"thread_id": "t1", "idempotency_key": "run-key"}),
    ("runs", "wait", (RUN_BODY,), {"idempotency_key": "wait-key"}),
    ("runs", "get", ("r1",), {}),
    ("runs", "list", (), {"thread_id": "t1"}),
    ("runs", "join", ("r1",), {}),
    ("runs", "cancel", ("r1",), {"action": "rollback"}),
    ("runs", "state", ("r1",), {}),
    ("assistants", "list", ("echo",), {}),
    ("assistants", "get", ("a1",), {}),
    ("assistants", "create", ("echo", {"name": "A"}), {}),
    ("assistants", "create_version", ("a1", {"config": {}}), {}),
    ("assistants", "activate", ("a1", 2), {}),
    ("assistants", "diff", ("a1", 1, 2), {}),
    ("assistants", "set_default", ("echo", "a1"), {}),
    ("assistants", "delete", ("a1",), {}),
    ("interrupts", "list", (), {"status": "pending", "run_id": "r1", "thread_id": "t1"}),
    ("interrupts", "get", ("i1",), {}),
    ("interrupts", "resolve", ("i1", {"approved": True}), {"background": True, "idempotency_key": "i-key"}),
    ("store", "put_item", (NS, "k", {"v": 1}), {"index": ["v"], "ttl_seconds": 60}),
    ("store", "get_item", (NS, "k"), {"refresh_ttl": True}),
    ("store", "delete_item", (NS, "k"), {}),
    ("store", "search_items", (NS,), {"query": "q", "limit": 3}),
    ("store", "list_namespaces", (), {"prefix": ["a"], "max_depth": 2}),
]


def echo(call):
    """Reply with what arrived, so equal results also mean equal requests."""
    return json_reply({"method": call["method"], "path": call["path"], "body": call["body"],
                       "prefer": call["headers"].get("prefer"),
                       "key": call["headers"].get("idempotency-key")})


def refusal(status, code, message):
    return json_reply({"error": {"code": code, "message": message}}, status)


def described(error):
    return (type(error), error.status, error.code, str(error), error.details)


def invoke(client, resource, name, args, kwargs):
    return getattr(client if resource is None else getattr(client, resource), name)(*args, **kwargs)


class Notes:
    """A resource this client does not ship, attached the way a later one would be."""

    def __init__(self, client):
        self._c = client

    def add(self, text, *, tag=None):
        return self._c.request("POST", "/studio/v1/notes", {"text": text, "tag": tag})

    def watch(self, run_id):
        return self._c.runs.join_stream(run_id, reconnect_delay=0, idle_timeout=0.5)


class AsyncContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        # A missing module is a failed case with a report, not a load crash.
        self.assertIsNotNone(importlib.util.find_spec("omega_client.aio"),
                             "omega_client.aio must be implemented in the sibling src directory")
        self.aio = importlib.import_module("omega_client.aio")
        self.assertTrue(callable(getattr(self.aio, "async_connect", None)), "omega_client.aio.async_connect")
        self.assertTrue(isinstance(getattr(self.aio, "AsyncClient", None), type), "omega_client.aio.AsyncClient")

    def aclient(self, server):
        return self.aio.async_connect(server.url, TOKEN, timeout=0.5)

    def aerror(self, make, code, status=None):
        async def exercise():
            with self.assertRaises(self.error_type) as caught:
                await make()
            return caught.exception
        error = asyncio.run(exercise())
        self.assertIsInstance(error, self.error_type)
        self.assertEqual((error.code, error.status), (code, status))
        return error

    def test_async_connect_is_lazy_and_keeps_client_fields(self):
        server = self.fixture()
        self.assertFalse(inspect.iscoroutinefunction(self.aio.async_connect))
        client = self.aio.async_connect(server.url + "/", TOKEN, timeout=0.5)
        self.assertIsInstance(client, self.aio.AsyncClient)
        self.assertEqual((client.url, client.timeout), (server.url, 0.5))
        self.assertEqual(self.aio.async_connect(server.url, TOKEN).timeout, 45)
        self.masked(self.error(lambda: self.aio.async_connect(server.url + "?q=1", TOKEN), "invalid_url"))
        self.error(lambda: self.aio.async_connect(server.url, TOKEN, timeout=0), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_every_public_sync_method_is_an_awaitable_proxy(self):
        server = self.fixture()
        sync = self.client(server)
        client = self.aio.AsyncClient(sync)
        resources = [name for name in dir(sync) if not name.startswith("_")
                     and not callable(getattr(sync, name)) and hasattr(getattr(sync, name), "__dict__")]
        self.assertTrue(set(RESOURCES) <= set(resources), resources)
        for owner, proxy, label in [(sync, client, "client")] + [
                (getattr(sync, name), getattr(client, name), name) for name in resources]:
            names = [name for name in dir(owner) if not name.startswith("_") and callable(getattr(owner, name))]
            self.assertTrue(names, label)
            for name in names:
                with self.subTest(resource=label, method=name):
                    method = getattr(proxy, name)
                    # stream and join_stream are plain calls returning an awaitable async iterator, as langgraph-sdk's are;
                    # runs.iterate is an async generator, read with async for.
                    self.assertEqual(inspect.iscoroutinefunction(method), name not in ("stream", "join_stream", "iterate"))
                    self.assertEqual(inspect.isasyncgenfunction(method), name == "iterate")
                    self.assertEqual(method.__name__, name)
        self.assertEqual(server.calls, [])

    def test_every_method_sends_the_same_request_and_returns_the_same_result(self):
        sync_server, async_server = self.fixture(responder=echo), self.fixture(responder=echo)
        sync = self.client(sync_server)
        expected = [invoke(sync, *case) for case in CALLS]
        async def exercise():
            client = self.aclient(async_server)
            return [await invoke(client, *case) for case in CALLS]
        self.assertEqual(asyncio.run(exercise()), expected)
        # set_default sends its POST and then reads the entry's catalog: one request more than the cases.
        self.assertEqual(len(async_server.calls), len(CALLS) + 1)
        self.assertEqual(canonical_calls(async_server.calls), canonical_calls(sync_server.calls))
        self.assertEqual([call["path"] for call in async_server.calls], [call["path"] for call in sync_server.calls])

    def test_errors_are_the_same_remote_agent_error(self):
        def replies():
            return [refusal(404, "not_found", "No thread has this ID."), json_reply({}, 503),
                    Reply(disconnect=True), Reply(200, b"not JSON")]
        actions = [("threads", "get", ("gone",), {}), ("runs", "create", (RUN_BODY,), {}),
                   ("threads", "update", ("t1", {"name": "x"}), {}), (None, "info", (), {}),
                   ("store", "get_item", ("people", "k"), {}), (None, "request", ("GET", "no-slash"), {})]
        sync_server, async_server = self.fixture(replies()), self.fixture(replies())
        sync = self.client(sync_server)
        expected = []
        for case in actions:
            with self.assertRaises(self.error_type) as caught:
                invoke(sync, *case)
            expected.append(described(caught.exception))
        async def exercise():
            client, raised = self.aclient(async_server), []
            for case in actions:
                with self.assertRaises(self.error_type) as caught:
                    await invoke(client, *case)
                raised.append(caught.exception)
            return raised
        raised = asyncio.run(exercise())
        self.assertEqual([described(error) for error in raised], expected)
        self.assertEqual([error[2] for error in expected],
                         ["not_found", "http_503", "network_error", "invalid_response", "invalid_request",
                          "invalid_request"])
        for error in raised:
            self.masked(error)
        self.assertEqual(len(async_server.calls), 4)
        self.assertEqual(canonical_calls(async_server.calls), canonical_calls(sync_server.calls))

    def test_missing_and_private_attributes_raise_attribute_error(self):
        server = self.fixture()
        client = self.aclient(server)
        for label, read in (("resource", lambda: client.no_such_resource),
                            ("method", lambda: client.threads.no_such_method),
                            ("store method", lambda: client.store.no_such_method),
                            ("client field", lambda: client._token),
                            ("client method", lambda: client._open),
                            ("resource field", lambda: client.threads._c),
                            ("resource helper", lambda: client.store._ns)):
            with self.subTest(attribute=label):
                with self.assertRaises(AttributeError):
                    read()
        self.assertFalse(hasattr(client, "no_such_resource"))
        self.assertEqual(server.calls, [])

    def test_a_resource_added_to_the_sync_client_is_proxied(self):
        server = self.fixture([json_reply({"id": "n1"}), sse_reply(END)])
        sync = self.client(server)
        sync.notes = Notes(sync)
        client = self.aio.AsyncClient(sync)
        async def exercise():
            added = await client.notes.add("hi", tag="x")
            stream = await client.notes.watch("r1")
            return added, [part async for part in stream]
        added, parts = asyncio.run(exercise())
        self.assertEqual(added, {"id": "n1"})
        self.assertEqual([part["event"] for part in parts], ["studio.end"])
        self.wire(server, [("POST", "/studio/v1/notes"), ("GET", "/studio/v1/runs/r1/stream")])
        self.assertEqual(server.calls[0]["body"], {"text": "hi", "tag": "x"})
        with self.assertRaises(AttributeError):
            client.notes.remove

    def test_run_stream_yields_the_same_frames_run_and_cursor(self):
        options = {"idempotency_key": "stream-key", "stream_mode": ["messages", "updates", "values"],
                   "reconnect_delay": 0, "idle_timeout": 0.5}
        sync_server = self.fixture(responder=workflow_responder())
        async_server = self.fixture(responder=workflow_responder())
        stream = self.client(sync_server).runs.stream(RUN_BODY, **options)
        self.addCleanup(stream.close)
        parts = list(stream)
        expected = (stream.run, parts, stream.last_event_id)
        async def exercise():
            stream = await self.aclient(async_server).runs.stream(RUN_BODY, **options)
            parts = [part async for part in stream]
            run = stream.run
            with self.assertRaises(self.error_type) as caught:
                [part async for part in stream]
            self.assertEqual(caught.exception.code, "invalid_request")
            return run, parts, stream.last_event_id
        self.assertEqual(asyncio.run(exercise()), expected)
        self.assertEqual([part["event"] for part in expected[1]], ["messages", "updates", "values", "studio.end"])
        self.assertEqual(expected[2], "3")
        self.assertEqual(canonical_calls(async_server.calls), canonical_calls(sync_server.calls))

    def test_thread_stream_and_join_stream_match_sync_and_close_on_aclose(self):
        body = frame("values", {"n": 1}, "t:1") + END + frame("values", {"n": 2}, "t:2")
        sync_server = self.fixture([sse_reply(body, stall=True)])
        async_server = self.fixture([sse_reply(body, stall=True)])
        options = {"last_event_id": "t:0", "reconnect_delay": 0, "idle_timeout": 0.5}
        stream = self.client(sync_server).threads.stream("t/1", **options)
        self.addCleanup(stream.close)
        frames = iter(stream)
        expected = ([next(frames) for _ in range(3)], stream.last_event_id)
        stream.close()
        async def exercise():
            stream = await self.aclient(async_server).threads.stream("t/1", **options)
            with self.assertRaises(AttributeError):
                stream.run
            parts = [await stream.__anext__() for _ in range(3)]
            await stream.aclose()
            await stream.aclose()
            with self.assertRaises(StopAsyncIteration):
                await stream.__anext__()
            return parts, stream.last_event_id
        self.assertEqual(asyncio.run(exercise()), expected)
        self.assertEqual(expected[1], "t:2")
        self.assertTrue(async_server.peer_closed.wait(1), "aclose must dispose of the open response")
        self.assertEqual(canonical_calls(async_server.calls), canonical_calls(sync_server.calls))

    def test_early_break_closes_the_sync_stream(self):
        for variant in ("aclosing", "released"):
            with self.subTest(variant=variant):
                server = self.fixture([sse_reply(frame("e", {"n": 1}, "1") + frame("e", {"n": 2}, "2"), stall=True)])
                client = self.aclient(server)
                async def exercise():
                    stream = await client.runs.join_stream("r1", reconnect_delay=0, idle_timeout=0.5)
                    if variant == "aclosing":
                        async with contextlib.aclosing(stream):
                            async for part in stream:
                                break
                        return part, stream.last_event_id
                    async for part in stream:
                        break
                    cursor = stream.last_event_id
                    del stream  # The last reference: collection closes the sync stream.
                    return part, cursor
                self.assertEqual(asyncio.run(exercise()), ({"event": "e", "id": "1", "data": {"n": 1}}, "1"))
                self.assertTrue(server.peer_closed.wait(1), "an early exit must dispose of the open response")
                self.assertEqual(len(server.calls), 1)

    def test_cancelling_an_awaited_call_raises_and_sends_no_second_request(self):
        entered, release = threading.Event(), threading.Event()
        def respond(_call):
            entered.set()
            release.wait(2)
            return json_reply(run_record("r1", "running"), 202)
        server = self.fixture(responder=respond)
        client = self.aclient(server)
        async def exercise():
            task = asyncio.create_task(client.runs.create(RUN_BODY, idempotency_key="once"))
            try:
                self.assertTrue(await asyncio.to_thread(entered.wait, 1))
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 1)
            finally:
                release.set()
        # asyncio.run waits for the worker, which finishes its one request.
        asyncio.run(exercise())
        self.wire(server, [("POST", "/studio/v1/runs")])

    def test_cancelling_a_stream_read_closes_it_without_reconnecting(self):
        server = self.fixture([sse_reply(frame("e", {}, "1"), stall=True)])
        client = self.aclient(server)
        async def exercise():
            stream = await client.runs.join_stream("r1", reconnect_delay=0, idle_timeout=0.5)
            self.assertEqual((await stream.__anext__())["id"], "1")
            entered, original_to_thread = threading.Event(), asyncio.to_thread
            async def tracked(function, *args, **kwargs):
                def call():
                    if function is next:
                        entered.set()
                    return function(*args, **kwargs)
                return await original_to_thread(call)
            with mock.patch("asyncio.to_thread", side_effect=tracked):
                task = asyncio.create_task(stream.__anext__())
                try:
                    self.assertTrue(await original_to_thread(entered.wait, 1))
                    task.cancel()
                    with self.assertRaises(asyncio.CancelledError):
                        await asyncio.wait_for(task, 1)
                finally:
                    task.cancel()
            with self.assertRaises(StopAsyncIteration):
                await stream.__anext__()
            return stream.last_event_id
        self.assertEqual(asyncio.run(exercise()), "1")
        self.assertTrue(server.peer_closed.wait(1), "cancellation must dispose of the open response")
        self.assertEqual(len(server.calls), 1)

    def test_requests_and_streams_are_never_automatically_retried(self):
        async def consume(client):
            stream = await client.runs.join_stream("r1", reconnect_delay=0, idle_timeout=0.5)
            return [part async for part in stream]
        for kind in ("create", "update", "cancel", "put", "stream"):
            for failure in ("http", "disconnect", "truncated_body"):
                if kind == "stream" and failure != "http":
                    continue  # Stream drops reconnect by design; refusals are terminal.
                with self.subTest(kind=kind, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(run_record())])
                    client = self.aclient(server)
                    make = {"create": lambda: client.runs.create(RUN_BODY, idempotency_key="no-retry"),
                            "update": lambda: client.threads.update("t1", {"name": "changed"}),
                            "cancel": lambda: client.runs.cancel("r1"),
                            "put": lambda: client.store.put_item(NS, "k", {"v": 1}),
                            "stream": lambda: consume(client)}[kind]
                    self.aerror(make, "http_503" if failure == "http" else "network_error",
                                503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(AsyncContracts(name) for name in sorted(AsyncContracts.__dict__)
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
