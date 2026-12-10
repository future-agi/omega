"""stream_subgraphs on runs.stream and runs.join_stream over deterministic loopback HTTP; no live deployment.

LangGraph names the nested-graph switch stream_subgraphs (default False). Here the default stays True (nested frames
included); subgraphs= keeps working, and the two names together are refused before any request.
"""
import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("stream_subgraphs_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
BASE = _helpers.BASE_PATH
STREAM = BASE + "/studio/v1/runs/r1/stream"
CREATED = {"id": "r1", "status": "running", "threadId": "t1", "output": None}
END = _helpers.frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"})
BODY = {"input": "hi"}
CASES = (
    ("no name", {}, "?streamMode=values"),
    ("subgraphs False", {"subgraphs": False}, "?streamMode=values&subgraphs=false"),
    ("subgraphs True", {"subgraphs": True}, "?streamMode=values"),
    ("stream_subgraphs False", {"stream_subgraphs": False}, "?streamMode=values&subgraphs=false"),
    ("stream_subgraphs True", {"stream_subgraphs": True}, "?streamMode=values"),
)
REFUSED = (
    ("both names", {"stream_subgraphs": True, "subgraphs": True}),
    ("both names, both False", {"stream_subgraphs": False, "subgraphs": False}),
    ("both names, different", {"stream_subgraphs": False, "subgraphs": True}),
    ("string", {"stream_subgraphs": "false"}),
    ("None", {"stream_subgraphs": None}),
    ("int", {"stream_subgraphs": 0}),
)


class StreamSubgraphsContracts(_helpers.RemoteClientTests):
    def run_stream(self, client, method, **options):
        if method == "join_stream":
            return client.runs.join_stream("r1", stream_mode="values", reconnect_delay=0, idle_timeout=0.5, **options)
        return client.runs.stream(BODY, thread_id="t1", stream_mode="values", reconnect_delay=0, idle_timeout=0.5, **options)

    def reply(self, call):
        if call["method"] == "POST":
            return _helpers.json_reply(CREATED, 202)
        return _helpers.sse_reply(END)

    def test_query_for_each_name_on_both_methods(self):
        for method in ("join_stream", "stream"):
            for label, options, query in CASES:
                with self.subTest(method=method, case=label):
                    server = self.fixture(responder=self.reply)
                    client = self.client(server)
                    stream = self.run_stream(client, method, **options)
                    self.addCleanup(stream.close)
                    list(stream)
                    gets = [call for call in server.calls if call["method"] == "GET"]
                    self.assertEqual([call["path"] for call in gets], [STREAM + query])
                    self.assertEqual(len(server.calls), 2 if method == "stream" else 1)

    def test_without_stream_mode_no_query_is_sent(self):
        server = self.fixture(responder=self.reply)
        client = self.client(server)
        stream = client.runs.join_stream("r1", stream_subgraphs=False, reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        list(stream)
        self.assertEqual([call["path"] for call in server.calls], [STREAM])

    def test_refused_before_any_request(self):
        for method in ("join_stream", "stream"):
            for label, options in REFUSED:
                with self.subTest(method=method, case=label):
                    server = self.fixture(responder=self.reply)
                    client = self.client(server)
                    self.error(lambda: self.run_stream(client, method, **options), "invalid_request")
                    self.assertEqual(server.calls, [])

    def test_asyncio_facade_accepts_the_name_and_refuses_both(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=self.reply)
        remote = aio.AsyncClient(self.client(server))

        async def read():
            stream = await remote.runs.join_stream("r1", stream_mode="values", stream_subgraphs=False, reconnect_delay=0, idle_timeout=0.5)
            return [part async for part in stream]

        asyncio.run(read())
        self.assertEqual([call["path"] for call in server.calls], [STREAM + "?streamMode=values&subgraphs=false"])
        self.error(lambda: asyncio.run(remote.runs.join_stream("r1", stream_mode="values", stream_subgraphs=True, subgraphs=True)),
                   "invalid_request")
        self.assertEqual(len(server.calls), 1)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(StreamSubgraphsContracts(name) for name in sorted(StreamSubgraphsContracts.__dict__)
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
