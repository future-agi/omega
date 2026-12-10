"""An early head followed by an empty body, and a wait that outlasts the socket timeout after the head.

A waiting start (Prefer: respond-early) that gets its 200 head and then a body that ends cleanly with no data raises
RemoteAgentError invalid_response with status 200, in the synchronous and the asyncio client, not a raw AttributeError.
The read after the head is untimed, so a run that takes longer than the client timeout still answers.
A real HTTP server on 127.0.0.1 sends the head and the body; no model or external API is used.
"""
import argparse
import asyncio
import importlib.util
import json
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from omega_client import RemoteAgentError, connect
from omega_client.aio import AsyncClient

TOKEN = "empty-body-token-0123456789"
RUN = {"id": "r1", "status": "succeeded", "threadId": "t1", "entryId": "echo", "output": "done"}


def serve(delay, body):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length", 0)))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Location", "/studio/v1/runs/r1")
            self.send_header("Studio-Thread-Id", "t1")
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.flush()
            time.sleep(delay)
            if body:
                data = json.dumps(body).encode()
                self.wfile.write(f"{len(data):x}\r\n".encode() + data + b"\r\n")
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class EmptyBodyAfterHead(unittest.TestCase):
    def setUp(self):
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()

    def client(self, delay=0.05, body=None, timeout=45):
        server = serve(delay, body)
        self.servers.append(server)
        return connect(f"http://127.0.0.1:{server.server_address[1]}", TOKEN, timeout=timeout)

    def test_runs_wait_raises_invalid_response_with_status_200(self):
        with self.assertRaises(RemoteAgentError) as caught:
            self.client().runs.wait({"input": "hi"})
        self.assertEqual((caught.exception.status, caught.exception.code), (200, "invalid_response"))

    def test_the_other_waiting_starts_raise_the_same_error(self):
        for label, start in (
            ("runs.rerun", lambda client: client.runs.rerun("r0")),
            ("threads.chat.send", lambda client: client.threads.chat.send("t1", "hi")),
        ):
            with self.subTest(start=label), self.assertRaises(RemoteAgentError) as caught:
                start(self.client())
            self.assertEqual((caught.exception.status, caught.exception.code), (200, "invalid_response"))

    def test_the_asyncio_client_raises_the_same_error(self):
        client = AsyncClient(self.client())
        async def call():
            with self.assertRaises(RemoteAgentError) as caught:
                await client.runs.wait({"input": "hi"})
            return caught.exception
        error = asyncio.run(call())
        self.assertEqual((error.status, error.code), (200, "invalid_response"))

    def test_on_run_created_sees_the_run_before_the_empty_body_is_reported(self):
        seen = []
        with self.assertRaises(RemoteAgentError) as caught:
            self.client().runs.wait({"input": "hi"}, on_run_created=lambda ids: seen.append(ids["run_id"]))
        self.assertEqual(seen, ["r1"])
        self.assertEqual(caught.exception.code, "invalid_response")

    def test_the_read_after_the_head_is_untimed_a_slow_run_still_answers(self):
        # The client's socket timeout is 0.4 s; the body comes 1.5 s after the head.
        run = self.client(delay=1.5, body=RUN, timeout=0.4).runs.wait({"input": "hi"})
        self.assertEqual(run["id"], "r1")


if __name__ == "__main__":
    if not any(arg.split("=", 1)[0] == "--report" for arg in sys.argv[1:]):
        unittest.main()

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")

    spec = importlib.util.spec_from_file_location(
        "omega_client_contract_helpers", Path(__file__).with_name("test_client.py"))
    helpers = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = helpers
    spec.loader.exec_module(helpers)
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(EmptyBodyAfterHead)
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(suite)
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps({
        "evidence": "deterministic-loopback-simulation", "native_acceptance": False,
        "tests_run": result.testsRun, "successful": result.wasSuccessful(),
        "counts": {status: sum(case["status"] == status for case in result.cases)
                   for status in ("PASS", "FAIL", "ERROR", "SKIP")},
        "cases": result.cases,
    }, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
