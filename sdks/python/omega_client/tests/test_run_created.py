"""runs.create, runs.wait and runs.stream call on_run_created, as the LangGraph SDK names it, over loopback HTTP.

The callback gets {"run_id": ..., "thread_id": ...} once, from the run the start
request answers with (thread_id is None for a stateless run), before a wait joins
the run or a stream opens. Protocol simulation only; no model or external API is used.

The callback is a plain callable: the synchronous client refuses a coroutine function before any request, the asyncio
client awaits one. An error it raises reaches the caller as a RemoteAgentError (code callback_failed) that carries the
run's run_id and thread_id and has the original as its cause. A start that waits for its run answers its response head
while the run goes on, with Content-Location (the run) and Studio-Thread-Id (its thread); the client reports the run
from those headers, before the body arrives.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, sse_reply, run_record = _helpers.json_reply, _helpers.sse_reply, _helpers.run_record
BASE_PATH, TOKEN, END = _helpers.BASE_PATH, _helpers.TOKEN, _helpers.END


def responder(start_status="running", thread_id="t1", log=None):
    def respond(call):
        path = urlsplit(call["path"]).path[len(BASE_PATH):]
        if log is not None:
            log.append(f"{call['method']} {path}")
        if call["method"] == "POST" and path.endswith("/runs"):
            return json_reply(run_record(status=start_status, threadId=thread_id), 202)
        if path.endswith("/join"):
            return json_reply(run_record(status="succeeded", threadId=thread_id))
        if path.endswith("/stream"):
            return sse_reply(END)
        if call["method"] == "GET" and path == "/studio/v1/interrupts":
            return json_reply({"interrupts": [{"id": "i1", "runId": "r1"}]})
        if path.endswith("/resolve"):
            return json_reply({"run": run_record(status="running", threadId=thread_id)})
        return json_reply({"error": {"code": "unexpected_fixture_route"}}, 598)
    return respond


class RunCreatedContracts(_helpers.RemoteClientTests):
    def test_each_start_method_takes_a_keyword_only_on_run_created_defaulting_to_none(self):
        runs = self.client(self.fixture()).runs
        for name in ("create", "wait", "stream"):
            with self.subTest(method=name):
                parameter = inspect.signature(getattr(runs, name)).parameters.get("on_run_created")
                self.assertIsNotNone(parameter)
                self.assertIs(parameter.default, None)
                self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)

    def test_create_calls_it_once_with_the_run_and_thread_ids(self):
        log = []
        server = self.fixture(responder=responder(log=log))
        run = self.client(server).runs.create({"input": "hi"}, thread_id="t1",
                                              on_run_created=lambda params: log.append(("created", params)))
        self.assertEqual(run["id"], "r1")
        self.assertEqual(log, ["POST /studio/v1/threads/t1/runs", ("created", {"run_id": "r1", "thread_id": "t1"})])

    def test_a_stateless_run_gives_thread_id_none(self):
        calls = []
        server = self.fixture(responder=responder(thread_id=None))
        self.client(server).runs.create({"input": "hi"}, on_run_created=calls.append)
        self.assertEqual(calls, [{"run_id": "r1", "thread_id": None}])

    def test_wait_calls_it_when_the_start_answers_before_it_joins(self):
        log = []
        server = self.fixture(responder=responder(start_status="queued", log=log))
        run = self.client(server).runs.wait({"input": "hi"}, thread_id="t1", on_run_created=lambda _params: log.append("created"))
        self.assertEqual(run["status"], "succeeded")
        self.assertEqual(log, ["POST /studio/v1/threads/t1/runs", "created", "GET /studio/v1/runs/r1/join"])

    def test_wait_calls_it_once_when_a_start_answers_after_the_run_stopped(self):
        log = []
        server = self.fixture(responder=responder(start_status="succeeded", log=log))
        self.client(server).runs.wait({"input": "hi"}, thread_id="t1", on_run_created=lambda _params: log.append("created"))
        self.assertEqual(log, ["POST /studio/v1/threads/t1/runs", "created"])

    def test_stream_calls_it_once_before_the_stream_opens(self):
        log = []
        server = self.fixture(responder=responder(log=log))
        stream = self.client(server).runs.stream({"input": "hi"}, thread_id="t1", on_run_created=lambda _params: log.append("created"))
        self.addCleanup(stream.close)
        list(stream)
        self.assertEqual(log, ["POST /studio/v1/threads/t1/runs", "created", "GET /studio/v1/runs/r1/stream"])

    def test_a_command_resume_calls_it_with_the_resumed_run(self):
        calls = []
        server = self.fixture(responder=responder())
        self.client(server).runs.create(None, thread_id="t1", command={"resume": "yes"}, on_run_created=calls.append)
        self.assertEqual(calls, [{"run_id": "r1", "thread_id": "t1"}])

    def test_an_on_run_created_that_is_not_callable_is_refused_before_any_request(self):
        for value in ("created", 1, {}):
            with self.subTest(value=value):
                server = self.fixture(responder=responder())
                runs = self.client(server).runs
                for name in ("create", "wait", "stream"):
                    error = self.error(lambda: getattr(runs, name)({"input": "hi"}, thread_id="t1", on_run_created=value), "invalid_request")
                    self.assertIn("on_run_created", str(error))
                self.assertEqual(server.calls, [])

    def test_the_asyncio_client_calls_it_too(self):
        aio = importlib.import_module("omega_client.aio")
        calls = []
        server = self.fixture(responder=responder())
        asyncio.run(aio.async_connect(server.url, TOKEN, timeout=0.5).runs.create({"input": "hi"}, thread_id="t1", on_run_created=calls.append))
        self.assertEqual(calls, [{"run_id": "r1", "thread_id": "t1"}])


class RunCreatedCallbackContracts(_helpers.RemoteClientTests):
    def failure(self, operation, code="callback_failed"):
        """What the call raises, which has to be the client's error with this code: a callback's own error does not reach the caller bare."""
        try:
            operation()
        except Exception as error:  # classified below, so a bare callback error fails with a message
            self.assertIsInstance(error, self.error_type, f"the call raised {error!r}, not a RemoteAgentError")
            self.assertEqual(error.code, code)
            return error
        self.fail("the call raised nothing")

    def test_the_synchronous_client_refuses_a_coroutine_function_before_any_request(self):
        async def created(_params):
            raise AssertionError("the synchronous client does not run an async callback")
        server = self.fixture(responder=responder())
        runs = self.client(server).runs
        for name in ("create", "wait", "stream"):
            with self.subTest(method=name):
                error = self.error(lambda: getattr(runs, name)({"input": "hi"}, thread_id="t1", on_run_created=created), "invalid_request")
                self.assertIn("on_run_created", str(error))
        self.assertEqual(server.calls, [])

    def test_a_callback_that_raises_reaches_the_caller_with_the_run_ids_and_the_original_as_cause(self):
        original = ValueError("callback broke")

        def created(_params):
            raise original
        for name in ("create", "wait", "stream"):
            for thread_id, expected in (("t1", "t1"), (None, None)):
                with self.subTest(method=name, thread_id=thread_id):
                    server = self.fixture(responder=responder(thread_id=expected))
                    runs = self.client(server).runs
                    # runs.stream starts its run on the first read, so its callback fails there.
                    call = lambda: getattr(runs, name)({"input": "hi"}, thread_id=thread_id, on_run_created=created)
                    error = self.failure((lambda: list(call())) if name == "stream" else call)
                    self.assertIn("callback broke", str(error))
                    self.assertIs(error.__cause__, original)
                    self.assertEqual(getattr(error, "run_id", "missing"), "r1")
                    self.assertEqual(getattr(error, "thread_id", "missing"), expected)

    def test_an_error_that_is_not_a_callbacks_carries_no_run_ids(self):
        server = self.fixture(replies=[json_reply({"error": {"code": "thread_not_found", "message": "no"}}, 404)])
        error = self.error(lambda: self.client(server).runs.create({"input": "hi"}, thread_id="t1"), "thread_not_found", 404)
        self.assertIsNone(getattr(error, "run_id", None))
        self.assertIsNone(getattr(error, "thread_id", None))

    def test_the_asyncio_client_awaits_a_coroutine_function(self):
        aio = importlib.import_module("omega_client.aio")
        for name in ("create", "wait"):
            with self.subTest(method=name):
                calls = []

                async def created(params):
                    await asyncio.sleep(0.01)
                    calls.append(params)
                server = self.fixture(responder=responder())
                run = asyncio.run(getattr(aio.async_connect(server.url, TOKEN, timeout=0.5).runs, name)({"input": "hi"}, thread_id="t1", on_run_created=created))
                self.assertEqual(run["id"], "r1")
                self.assertEqual(calls, [{"run_id": "r1", "thread_id": "t1"}])

    def test_the_asyncio_stream_awaits_a_coroutine_function_before_it_opens(self):
        aio = importlib.import_module("omega_client.aio")
        log = []

        async def created(_params):
            await asyncio.sleep(0.01)
            log.append("created")

        async def scenario(server):
            stream = await aio.async_connect(server.url, TOKEN, timeout=0.5).runs.stream({"input": "hi"}, thread_id="t1", on_run_created=created)
            async with stream:
                return [frame async for frame in stream]
        server = self.fixture(responder=responder(log=log))
        asyncio.run(scenario(server))
        self.assertEqual(log, ["POST /studio/v1/threads/t1/runs", "created", "GET /studio/v1/runs/r1/stream"])

    def test_the_asyncio_client_gives_a_coroutine_functions_error_to_the_caller_with_the_run_ids(self):
        aio = importlib.import_module("omega_client.aio")
        original = RuntimeError("async callback broke")

        async def created(_params):
            await asyncio.sleep(0)
            raise original
        server = self.fixture(responder=responder())
        error = self.failure(lambda: asyncio.run(aio.async_connect(server.url, TOKEN, timeout=0.5).runs.create({"input": "hi"}, thread_id="t1", on_run_created=created)))
        self.assertIs(error.__cause__, original)
        self.assertEqual((getattr(error, "run_id", "missing"), getattr(error, "thread_id", "missing")), ("r1", "t1"))

    def test_the_asyncio_client_still_takes_a_plain_callable_that_raises(self):
        aio = importlib.import_module("omega_client.aio")
        original = KeyError("plain broke")

        def created(_params):
            raise original
        server = self.fixture(responder=responder())
        error = self.failure(lambda: asyncio.run(aio.async_connect(server.url, TOKEN, timeout=0.5).runs.create({"input": "hi"}, thread_id="t1", on_run_created=created)))
        self.assertIs(error.__cause__, original)
        self.assertEqual(getattr(error, "run_id", "missing"), "r1")


class HeldStart:
    """A loopback server whose run start answers its response head now and its body when `release` is set."""

    def __init__(self, headers, body):
        self.release = threading.Event()
        owner = self
        payload = json.dumps(body).encode()

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get("content-length", "0")))
                self.send_response(200)
                for key, value in {"Content-Type": "application/json", **headers}.items():
                    self.send_header(key, value)
                self.send_header("Content-Length", str(len(payload)))
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.flush()
                owner.release.wait(10)
                try:
                    self.wfile.write(payload)
                    self.wfile.flush()
                except OSError:
                    pass
                self.close_connection = True

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}{BASE_PATH}"

    def close(self):
        self.release.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


ENDED = run_record(status="succeeded", threadId="t1")


class RunCreatedFromTheResponseHead(_helpers.RemoteClientTests):
    def held(self, headers):
        server = HeldStart(headers, ENDED)
        self.addCleanup(server.close)
        return server

    def background(self, work):
        box = {}

        def run():
            try:
                box["result"] = work()
            except BaseException as error:  # reported to the test thread
                box["error"] = error
        thread = threading.Thread(target=run, daemon=True)
        thread.start()
        return thread, box

    def test_wait_calls_it_from_the_response_head_before_the_run_stops(self):
        server = self.held({"Content-Location": "/studio/v1/runs/r1", "Studio-Thread-Id": "t1"})
        calls, created = [], threading.Event()

        def on_created(params):
            calls.append(params)
            created.set()
        client = self.connect(server.url, TOKEN, timeout=5)
        thread, box = self.background(lambda: client.runs.wait({"input": "hi"}, thread_id="t1", on_run_created=on_created))
        self.assertTrue(created.wait(2), "on_run_created was not called while the run was held")
        self.assertEqual(calls, [{"run_id": "r1", "thread_id": "t1"}])
        self.assertTrue(thread.is_alive(), "wait returned before the run was released")
        server.release.set()
        thread.join(5)
        self.assertEqual(box.get("result", {}).get("status"), "succeeded")
        self.assertEqual(len(calls), 1)

    def test_a_stateless_head_gives_thread_id_none(self):
        server = self.held({"Content-Location": "/studio/v1/runs/r1"})
        calls, created = [], threading.Event()
        client = self.connect(server.url, TOKEN, timeout=5)
        thread, _box = self.background(lambda: client.runs.wait({"input": "hi"}, on_run_created=lambda params: (calls.append(params), created.set())))
        self.assertTrue(created.wait(2), "on_run_created was not called while the run was held")
        self.assertEqual(calls, [{"run_id": "r1", "thread_id": None}])
        server.release.set()
        thread.join(5)
        self.assertEqual(len(calls), 1)

    def test_a_callback_that_raises_from_the_head_ends_the_wait_with_the_run_ids(self):
        server = self.held({"Content-Location": "/studio/v1/runs/r1", "Studio-Thread-Id": "t1"})

        def on_created(_params):
            raise ValueError("no")
        client = self.connect(server.url, TOKEN, timeout=5)
        thread, box = self.background(lambda: client.runs.wait({"input": "hi"}, thread_id="t1", on_run_created=on_created))
        thread.join(2)
        self.assertFalse(thread.is_alive(), "wait went on waiting for the body after its callback raised")
        error = box.get("error")
        self.assertIsInstance(error, self.error_type)
        self.assertEqual((error.code, getattr(error, "run_id", "missing"), getattr(error, "thread_id", "missing")), ("callback_failed", "r1", "t1"))
        server.release.set()

    def test_a_head_that_does_not_name_a_run_is_ignored_and_the_body_gives_the_ids_once(self):
        server = self.held({"Content-Location": "/elsewhere/r9", "Studio-Thread-Id": "t9"})
        calls = []
        client = self.connect(server.url, TOKEN, timeout=5)
        thread, box = self.background(lambda: client.runs.wait({"input": "hi"}, thread_id="t1", on_run_created=calls.append))
        thread.join(0.3)
        self.assertEqual(calls, [])
        server.release.set()
        thread.join(5)
        self.assertEqual(calls, [{"run_id": "r1", "thread_id": "t1"}])
        self.assertEqual(box.get("result", {}).get("status"), "succeeded")

    def test_the_asyncio_client_awaits_a_coroutine_function_from_the_head_while_the_run_is_held(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.held({"Content-Location": "/studio/v1/runs/r1", "Studio-Thread-Id": "t1"})
        calls = []

        async def created(params):
            await asyncio.sleep(0.01)
            calls.append(params)

        async def scenario():
            waiting = asyncio.ensure_future(aio.async_connect(server.url, TOKEN, timeout=5).runs.wait(
                {"input": "hi"}, thread_id="t1", on_run_created=created))
            for _ in range(100):
                if calls:
                    break
                await asyncio.sleep(0.02)
            seen = list(calls)
            done = waiting.done()
            server.release.set()
            return seen, done, await waiting
        seen, done, run = asyncio.run(scenario())
        self.assertEqual(seen, [{"run_id": "r1", "thread_id": "t1"}])
        self.assertFalse(done)
        self.assertEqual(run["status"], "succeeded")
        self.assertEqual(len(calls), 1)


CLASSES = (RunCreatedContracts, RunCreatedCallbackContracts, RunCreatedFromTheResponseHead)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(cls(name) for cls in CLASSES for name in sorted(cls.__dict__) if name.startswith("test_"))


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
