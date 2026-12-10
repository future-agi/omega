"""A waiting rerun and chat write are untimed, and a caller's Prefer tokens stay beside respond-early.

A rerun or a chat write without background waits for its run as a waiting start does: the client's timeout does not cut it
off, and a background one keeps that timeout. When the client asks for respond-early, the Prefer tokens a caller sent stay,
comma-joined and without duplicates. A real HTTP server on 127.0.0.1; no model or external API is used.
"""
import argparse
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

HERE = Path(__file__).resolve().parent
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)

TOKEN = "untimed-token-0123456789"
RUN = {"id": "r1", "status": "succeeded", "threadId": "t1", "entryId": "echo", "output": "done"}


def serve(delay):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *args): pass
        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length", 0)))
            seen.append(self.headers.get("prefer"))
            time.sleep(delay)
            data = json.dumps(RUN).encode()
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except OSError:
                pass
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    server.seen = seen
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class Untimed(unittest.TestCase):
    def setUp(self):
        self.servers = []

    def tearDown(self):
        for server in self.servers:
            server.shutdown()
            server.server_close()

    def client(self, delay, timeout):
        server = serve(delay)
        self.servers.append(server)
        return connect(f"http://127.0.0.1:{server.server_address[1]}", TOKEN, timeout=timeout), server

    def test_a_waiting_rerun_and_chat_write_outlast_the_client_timeout(self):
        for label, start in (
            ("runs.rerun", lambda client: client.runs.rerun("r0")),
            ("threads.chat.send", lambda client: client.threads.chat.send("t1", "hi")),
            ("threads.chat.edit", lambda client: client.threads.chat.edit("t1", "turn1", "hi")),
            ("threads.chat.retry", lambda client: client.threads.chat.retry("t1", "r0")),
        ):
            with self.subTest(start=label):
                client, _ = self.client(1.0, 0.3)
                self.assertEqual(start(client)["id"], "r1")

    def test_a_background_rerun_and_chat_write_keep_the_client_timeout(self):
        for label, start in (
            ("runs.rerun", lambda client: client.runs.rerun("r0", background=True)),
            ("threads.chat.send", lambda client: client.threads.chat.send("t1", "hi", background=True)),
        ):
            with self.subTest(start=label):
                client, _ = self.client(1.0, 0.3)
                with self.assertRaises(RemoteAgentError) as caught:
                    start(client)
                self.assertEqual(caught.exception.code, "network_error")

    def test_a_caller_prefer_stays_beside_respond_early(self):
        for given, sent in (
            ("return=minimal", "return=minimal, respond-early"),
            ("respond-early", "respond-early"),
            ("Return=Minimal, Respond-Early", "Return=Minimal, Respond-Early"),
            ("wait=5,return=minimal", "wait=5, return=minimal, respond-early"),
        ):
            with self.subTest(prefer=given):
                client, server = self.client(0, 5)
                client._waiting("POST", "/studio/v1/runs", {"input": "hi"}, {"prefer": given}, early=True)
                self.assertEqual(server.seen, [sent])

    def test_respond_early_alone_when_the_caller_sent_no_prefer(self):
        client, server = self.client(0, 5)
        client._waiting("POST", "/studio/v1/runs", {"input": "hi"}, None, early=True)
        self.assertEqual(server.seen, ["respond-early"])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(Untimed(name) for name in sorted(Untimed.__dict__) if name.startswith("test_"))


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
