"""The connect bound for a join over raw loopback sockets.

A join has no read timeout, so connect_timeout bounds connecting and waiting for the response
headers (the server sends them at once); once they arrive the body read has no limit. A waiting start
answers only when the run settles, so it has no such bound. Timed calls keep using timeout. Protocol
simulation only; no model or external API is used.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import socket
import sys
import threading
import time
import types
import unittest


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
TOKEN = _helpers.TOKEN
RUN = _helpers.run_record("r1")
BODY = json.dumps(RUN).encode()


class RawServer:
    """Accepts connections, reads the request head, waits head_delay, sends headers, waits body_delay, sends the body."""

    def __init__(self, head_delay=0.0, body_delay=0.0):
        self.head_delay, self.body_delay = head_delay, body_delay
        self.listener = socket.socket()
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen(8)
        self.url = f"http://127.0.0.1:{self.listener.getsockname()[1]}"
        self.stop = threading.Event()
        self.requests = []
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while not self.stop.is_set():
            try:
                conn, _ = self.listener.accept()
            except OSError:
                return
            threading.Thread(target=self.serve, args=(conn,), daemon=True).start()

    def serve(self, conn):
        try:
            data = b""
            while b"\r\n\r\n" not in data:
                chunk = conn.recv(4096)
                if not chunk:
                    return
                data += chunk
            length = 0
            head, _, rest = data.partition(b"\r\n\r\n")
            for line in head.split(b"\r\n")[1:]:
                if line.lower().startswith(b"content-length:"):
                    length = int(line.split(b":")[1])
            while len(rest) < length:
                rest += conn.recv(4096)
            self.requests.append(head.split(b"\r\n")[0].decode())
            self.stop.wait(self.head_delay)
            conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n"
                         b"Content-Length: " + str(len(BODY)).encode() + b"\r\n\r\n")
            self.stop.wait(self.body_delay)
            conn.sendall(BODY)
        except OSError:
            pass
        finally:
            conn.close()

    def close(self):
        self.stop.set()
        self.listener.close()


class ConnectBoundContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.module = importlib.import_module("omega_client")
        self.aio = importlib.import_module("omega_client.aio")

    def raw(self, **delays):
        server = RawServer(**delays)
        self.addCleanup(server.close)
        return server

    def refused(self, **options):
        with self.assertRaises(self.error_type) as caught:
            self.connect("http://127.0.0.1:1", TOKEN, **options)
        return caught.exception

    def test_a_join_fails_when_no_headers_arrive_within_connect_timeout(self):
        server = self.raw(head_delay=2.0)
        client = self.connect(server.url, TOKEN, timeout=5, connect_timeout=0.3)
        started = time.monotonic()
        with self.assertRaises(self.error_type) as caught:
            client.runs.join("r1")
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertIsNone(caught.exception.status)
        self.assertTrue(caught.exception._transport_failure)
        self.assertEqual(caught.exception.code, "network_error")
        self.assertNotIn(TOKEN, repr(caught.exception) + str(caught.exception.args))

    def test_a_waiting_start_that_asks_for_an_early_head_is_bounded_when_the_caller_sets_connect_timeout(self):
        server = self.raw(head_delay=2.0)
        client = self.connect(server.url, TOKEN, timeout=5, connect_timeout=0.3)
        started = time.monotonic()
        with self.assertRaises(self.error_type) as caught:
            client.runs.wait({"input": {}})
        self.assertLess(time.monotonic() - started, 1.5)
        self.assertTrue(caught.exception._transport_failure)

    def test_a_waiting_start_and_a_join_are_not_bounded_without_connect_timeout(self):
        server = self.raw(head_delay=0.8)
        client = self.connect(server.url, TOKEN, timeout=0.3)
        started = time.monotonic()
        client.runs.wait({"input": {}})
        client.runs.join("r1")
        self.assertGreater(time.monotonic() - started, 1.5)

    def test_a_join_may_read_its_body_for_longer_than_connect_timeout(self):
        server = self.raw(body_delay=1.0)
        client = self.connect(server.url, TOKEN, timeout=5, connect_timeout=0.3)
        started = time.monotonic()
        self.assertEqual(client.runs.join("r1")["id"], RUN["id"])
        self.assertGreater(time.monotonic() - started, 0.9)

    def test_a_cancel_that_waits_is_not_cut_off_by_the_client_timeout(self):
        server = self.raw(head_delay=0.8)
        client = self.connect(server.url, TOKEN, timeout=0.3, connect_timeout=5)
        started = time.monotonic()
        self.assertEqual(client.runs.cancel("r1", wait=True)["id"], RUN["id"])
        self.assertGreater(time.monotonic() - started, 0.7)

    def test_a_cancel_that_does_not_wait_still_uses_the_client_timeout(self):
        server = self.raw(head_delay=2.0)
        client = self.connect(server.url, TOKEN, timeout=0.3, connect_timeout=5)
        started = time.monotonic()
        with self.assertRaises(self.error_type):
            client.runs.cancel("r1")
        self.assertLess(time.monotonic() - started, 1.5)

    def test_a_join_fails_loudly_when_the_response_socket_cannot_be_reached(self):
        server = self.raw()
        client = self.connect(server.url, TOKEN, timeout=5, connect_timeout=5)
        real = client._opener.open

        class Bare:
            """A response whose file object hides the socket, as another Python's http client might."""
            def __init__(self, response): self._response, self.fp = response, types.SimpleNamespace()
            def __getattr__(self, name): return getattr(self._response, name)
            def __enter__(self): return self
            def __exit__(self, *exc): return self._response.__exit__(*exc)

        client._opener.open = lambda *args, **kwargs: Bare(real(*args, **kwargs))
        error = self.error(lambda: client.runs.join("r1"), "unsupported_runtime")
        self.assertIn("connect_timeout", str(error))
        self.assertNotIn(TOKEN, str(error))

    def test_a_join_cut_after_the_headers_is_a_network_error(self):
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        self.addCleanup(listener.close)

        def serve():
            conn, _ = listener.accept()
            with conn:
                data = b""
                while b"\r\n\r\n" not in data:
                    data += conn.recv(4096)
                conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n"
                             b"Transfer-Encoding: chunked\r\n\r\n")

        threading.Thread(target=serve, daemon=True).start()
        client = self.connect(f"http://127.0.0.1:{listener.getsockname()[1]}", TOKEN, timeout=5, connect_timeout=5)
        error = self.error(lambda: client.runs.join("r1"), "network_error")
        self.assertTrue(error._transport_failure)

    def test_the_asyncio_client_has_the_same_bound(self):
        slow, late = self.raw(head_delay=2.0), self.raw(body_delay=1.0)
        async def exercise():
            async with self.aio.async_connect(slow.url, TOKEN, timeout=5, connect_timeout=0.3) as client:
                with self.assertRaises(self.error_type) as caught:
                    await client.runs.join("r1")
                self.assertTrue(caught.exception._transport_failure)
            async with self.aio.get_client(url=late.url, api_key=TOKEN, timeout=5, connect_timeout=0.3) as client:
                self.assertEqual((await client.runs.join("r1"))["id"], RUN["id"])
        asyncio.run(exercise())

    def test_invalid_connect_timeout_is_refused_at_construction(self):
        for value in (0, -1, float("nan"), float("inf"), "5", True, [1]):
            with self.subTest(value=value):
                error = self.refused(connect_timeout=value)
                self.assertEqual((error.status, error.code), (None, "invalid_request"))
                self.assertIn("connect_timeout", str(error))
                self.assertNotIn(TOKEN, str(error))
        for owner, name in ((self.module, "get_sync_client"), (self.module, "get_client"), (self.aio, "get_client")):
            with self.subTest(factory=name), self.assertRaises(self.error_type):
                getattr(owner, name)(url="http://127.0.0.1:1", api_key=TOKEN, connect_timeout=0)
        with self.assertRaises(self.error_type):
            self.aio.async_connect("http://127.0.0.1:1", TOKEN, connect_timeout=-1)

    def test_connect_timeout_is_off_by_default_and_keyword_only(self):
        self.assertIsNone(self.connect("http://127.0.0.1:1", TOKEN).connect_timeout)
        self.assertEqual(self.connect("http://127.0.0.1:1", TOKEN, connect_timeout=2.5).connect_timeout, 2.5)
        for owner, name in ((self.module, "connect"), (self.module, "get_sync_client"), (self.module, "get_client"),
                            (self.aio, "async_connect"), (self.aio, "get_client"), (self.module, "Client")):
            with self.subTest(constructor=name):
                parameter = inspect.signature(getattr(owner, name)).parameters["connect_timeout"]
                self.assertIsNone(parameter.default)
                self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)

    def test_a_timed_call_still_uses_timeout_not_connect_timeout(self):
        server = self.raw(head_delay=0.8)
        generous = self.connect(server.url, TOKEN, timeout=5, connect_timeout=0.2)
        self.assertEqual(generous.runs.get("r1")["id"], RUN["id"])
        tight = self.connect(server.url, TOKEN, timeout=0.3, connect_timeout=30)
        started = time.monotonic()
        with self.assertRaises(self.error_type) as caught:
            tight.runs.get("r1")
        self.assertLess(time.monotonic() - started, 0.75)
        self.assertTrue(caught.exception._transport_failure)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ConnectBoundContracts(name) for name in sorted(ConnectBoundContracts.__dict__)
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
