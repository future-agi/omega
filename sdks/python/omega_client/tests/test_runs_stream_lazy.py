"""runs.stream starts on the first read and tools and lifecycle modes are refused before any request.

Deterministic loopback HTTP; no live deployment.
"""
import argparse
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("stream_lazy_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
CREATED = {"id": "r1", "status": "running", "threadId": "t1", "output": None}
END = _helpers.frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"})


class RunsStreamLazyContracts(_helpers.RemoteClientTests):
    def reply(self, call):
        if call["method"] == "POST":
            return _helpers.json_reply(CREATED, 202)
        return _helpers.sse_reply(END)

    def stream(self, client, **options):
        return client.runs.stream({"input": "hi"}, thread_id="t1", reconnect_delay=0, idle_timeout=0.5, **options)

    def test_stream_sends_nothing_until_the_first_read(self):
        server = self.fixture(responder=self.reply)
        client = self.client(server)
        stream = self.stream(client, stream_mode="values")
        self.addCleanup(stream.close)
        self.assertEqual(server.calls, [])
        parts = list(stream)
        self.assertEqual([call["method"] for call in server.calls], ["POST", "GET"])
        self.assertEqual(stream.run["id"], "r1")
        self.assertEqual(len(parts), 1)

    def test_a_stream_closed_before_reading_starts_no_run(self):
        server = self.fixture(responder=self.reply)
        client = self.client(server)
        stream = self.stream(client)
        stream.close()
        self.assertEqual(list(stream), [])
        self.assertEqual(server.calls, [])

    def test_a_refused_create_surfaces_on_the_first_read(self):
        server = self.fixture(responder=lambda call: _helpers.json_reply({"error": {"code": "thread_busy", "message": "busy"}}, 409))
        client = self.client(server)
        stream = self.stream(client)
        self.error(lambda: next(iter(stream)), "thread_busy", 409)

    def test_tools_and_lifecycle_modes_are_refused_by_name_before_any_request(self):
        for mode in ("tools", "lifecycle"):
            for shape in (mode, ["values", mode]):
                with self.subTest(mode=mode, shape=shape):
                    server = self.fixture(responder=self.reply)
                    client = self.client(server)
                    self.error(lambda: self.stream(client, stream_mode=shape), "invalid_request")
                    self.error(lambda: client.runs.join_stream("r1", stream_mode=shape), "invalid_request")
                    self.assertEqual(server.calls, [])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(RunsStreamLazyContracts(name) for name in sorted(RunsStreamLazyContracts.__dict__)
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
            "counts": {status: sum(case["status"] == status for case in result.cases)
                       for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
