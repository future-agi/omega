"""With frame_view="langgraph", a run that ends waiting surfaces its pending interrupts as {"__interrupt__": [{"id", "value"}]}
in the updates and values parts before "end", as LangGraph's stream does. Loopback HTTP against a fake server; no model or API runs."""

import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, sse_reply, frame, run_record, JsonResult = _helpers.json_reply, _helpers.sse_reply, _helpers.frame, _helpers.run_record, _helpers.JsonResult
BASE = _helpers.BASE_PATH + "/studio/v1"
NOT_FOUND = {"error": {"code": "not_found", "message": "No such assistant."}}
PENDING = {"id": "int-1", "runId": "r1", "threadId": "t1", "entryId": "e", "workflowId": "w", "kind": "wait", "nodeId": "ask",
           "label": None, "key": "k", "checkpointId": "cp-1", "reason": "Which plan?", "input": {"plan": "a"}, "answerSchema": None,
           "decisions": ["answer"], "status": "pending", "createdAt": "2026-01-01T00:00:00.000Z",
           "updatedAt": "2026-01-01T00:00:00.000Z", "expiresAt": None, "resolution": None}
ITEMS = [{"id": "int-1", "value": {"plan": "a"}}]


def mode_frame(mode, data):
    return frame(mode, {"mode": mode, "runId": "r1", "seq": 1, "ns": [], "data": data}, "r1:1")


def end(status):
    return frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": status})


class WaitingInterrupt(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.omega_client = importlib.import_module("omega_client")
        self.aio = importlib.import_module("omega_client.aio")

    def server(self, status="waiting", pending=(PENDING,), frames=None):
        def responder(call):
            path, method = urlsplit(call["path"]).path, call["method"]
            if method == "GET" and path.startswith(BASE + "/presets/"):
                return json_reply(NOT_FOUND, 404)
            if method == "GET" and path == BASE + "/interrupts":
                return json_reply({"interrupts": list(pending), "pending": len(pending), "lastEventId": None})
            if method == "GET" and path.endswith("/stream"):
                modes = parse_qs(urlsplit(call["path"]).query).get("streamMode", ["values"])[0].split(",")
                body = frames(modes) if frames is not None else b"".join(
                    mode_frame(mode, {"checkpointId": "c", "superstep": 0, "values": {"n": 1}} if mode == "values" else {"n": {"a": 1}})
                    for mode in modes if mode in ("values", "updates"))
                return sse_reply(body + end(status))
            if method == "GET" and path.startswith(BASE + "/runs/"):
                return json_reply(run_record("r1", "running", threadId="t1"))
            if method == "POST":
                return json_reply(run_record("r1", "running", threadId="t1"), 202)
            return json_reply({"error": {"code": "unexpected"}}, 500)
        return self.fixture(responder=responder)

    def interrupt_calls(self, server):
        return [call for call in server.calls if call["method"] == "GET" and urlsplit(call["path"]).path == BASE + "/interrupts"]

    def events(self, stream):
        self.addCleanup(stream.close)
        return list(stream)

    def graph(self, server):
        return self.omega_client.RemoteGraph(self.client(server), entry="e")

    def test_join_stream_surfaces_pending_interrupts_in_the_requested_modes_before_end(self):
        server = self.server()
        parts = self.events(self.client(server).runs.join_stream("r1", stream_mode=["updates", "values"], frame_view="langgraph",
                                                                 reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual([p.event for p in parts], ["metadata", "updates", "values", "updates", "values", "end"])
        self.assertEqual(parts[3].data, {"__interrupt__": ITEMS})
        self.assertEqual(parts[4].data, {"__interrupt__": ITEMS})
        query = parse_qs(urlsplit(self.interrupt_calls(server)[0]["path"]).query)
        self.assertEqual((query["status"], query["runId"]), (["pending"], ["r1"]))

    def test_only_the_requested_modes_get_the_part(self):
        parts = self.events(self.client(self.server()).runs.join_stream("r1", stream_mode="values", frame_view="langgraph",
                                                                        reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual([p.event for p in parts], ["metadata", "values", "values", "end"])

    def test_runs_stream_does_the_same(self):
        server = self.server()
        parts = self.events(self.client(server).runs.stream({"input": {"x": 1}, "entry": "e"}, stream_mode=["updates"],
                                                            frame_view="langgraph", reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual([p.event for p in parts], ["metadata", "updates", "updates", "end"])
        self.assertEqual(parts[2].data, {"__interrupt__": ITEMS})

    def test_remote_graph_stream_does_the_same(self):
        parts = list(self.graph(self.server()).stream({"x": 1}, stream_mode=["updates", "values"], frame_view="langgraph"))
        self.assertIn(("updates", {"__interrupt__": ITEMS}), parts)
        self.assertEqual(parts[-1], ("values", {"__interrupt__": ITEMS}))

    def test_remote_graph_astream_does_the_same(self):
        graph = self.graph(self.server())

        async def go():
            return [part async for part in graph.astream({"x": 1}, stream_mode="updates", frame_view="langgraph")]
        self.assertEqual(asyncio.run(go()), [{"n": {"a": 1}}, {"__interrupt__": ITEMS}])

    def test_the_async_client_stream_does_the_same(self):
        server = self.server()

        async def go():
            client = self.aio.async_connect(server.url, _helpers.TOKEN, timeout=0.5)
            stream = client.runs.join_stream("r1", stream_mode="updates", frame_view="langgraph", reconnect_delay=0, idle_timeout=0.5)
            return [part.event async for part in stream]
        self.assertEqual(asyncio.run(go()), ["metadata", "updates", "updates", "end"])

    def test_no_part_and_no_request_for_a_succeeded_run_an_omega_view_or_no_updates_or_values(self):
        for label, status, options in (("succeeded", "succeeded", {"stream_mode": "values", "frame_view": "langgraph"}),
                                       ("omega", "waiting", {"stream_mode": "values"}),
                                       ("messages", "waiting", {"stream_mode": "messages-tuple", "frame_view": "langgraph"})):
            with self.subTest(label):
                server = self.server(status)
                self.events(self.client(server).runs.join_stream("r1", reconnect_delay=0, idle_timeout=0.5, **options))
                self.assertEqual(self.interrupt_calls(server), [])

    def test_a_waiting_run_with_nothing_pending_adds_no_part(self):
        server = self.server(pending=())
        parts = self.events(self.client(server).runs.join_stream("r1", stream_mode="values", frame_view="langgraph",
                                                                 reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual([p.event for p in parts], ["metadata", "values", "end"])
        self.assertEqual(len(self.interrupt_calls(server)), 1)

    # A bridge entry's server already sends LangGraph's __interrupt__ part for a pause, with the LangGraph interrupt id.
    SERVER_ITEM = {"value": {"plan": "a"}, "id": "lg-1", "response_schema": None}

    def bridge_frames(self, modes, item=None):
        item = self.SERVER_ITEM if item is None else item
        return lambda asked: b"".join(
            mode_frame(mode, {"checkpointId": "c", "superstep": 0, "values": {"n": 1, "__interrupt__": [item]}} if mode == "values" else {"__interrupt__": [item]})
            for mode in modes if mode in asked)

    def interrupt_items(self, parts, mode):
        return [item for part in parts if part.event == mode and isinstance(part.data, dict) and "__interrupt__" in part.data
                for item in part.data["__interrupt__"]]

    def test_a_bridge_entrys_server_part_is_kept_once_with_the_rows_id(self):
        row = {**PENDING, "key": "langgraph:id:lg-1"}
        server = self.server(pending=(row,), frames=self.bridge_frames(["updates", "values"]))
        parts = self.events(self.client(server).runs.join_stream("r1", stream_mode=["updates", "values"], frame_view="langgraph",
                                                                 reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual([p.event for p in parts], ["metadata", "updates", "values", "end"])
        for mode in ("updates", "values"):
            self.assertEqual(self.interrupt_items(parts, mode), [{**self.SERVER_ITEM, "id": "int-1"}])

    def test_a_server_id_that_names_a_row_or_matches_none_is_kept_as_sent(self):
        row = {**PENDING, "key": "langgraph:id:lg-1"}
        for sent in ("int-1", "lg-other"):
            with self.subTest(sent=sent):
                server = self.server(pending=(row,), frames=self.bridge_frames(["updates"], {**self.SERVER_ITEM, "id": sent}))
                parts = self.events(self.client(server).runs.join_stream("r1", stream_mode="updates", frame_view="langgraph",
                                                                         reconnect_delay=0, idle_timeout=0.5))
                self.assertEqual(self.interrupt_items(parts, "updates"), [{**self.SERVER_ITEM, "id": sent}])

    def test_the_clients_part_is_added_only_in_a_mode_the_server_sent_none_in(self):
        row = {**PENDING, "key": "langgraph:id:lg-1"}
        server = self.server(pending=(row,), frames=self.bridge_frames(["updates"]))
        parts = self.events(self.client(server).runs.join_stream("r1", stream_mode=["updates", "values"], frame_view="langgraph",
                                                                 reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual(len(self.interrupt_items(parts, "updates")), 1)
        self.assertEqual(self.interrupt_items(parts, "values"), ITEMS)

    def test_the_servers_part_is_unchanged_when_the_run_did_not_end_waiting(self):
        server = self.server("succeeded", frames=self.bridge_frames(["updates"]))
        parts = self.events(self.client(server).runs.join_stream("r1", stream_mode="updates", frame_view="langgraph",
                                                                 reconnect_delay=0, idle_timeout=0.5))
        self.assertEqual(self.interrupt_items(parts, "updates"), [self.SERVER_ITEM])


def new_suite():
    return unittest.TestSuite(WaitingInterrupt(name) for name in sorted(WaitingInterrupt.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path (optional)")
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    if args.report is not None:
        report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
                  "tests_run": result.testsRun, "successful": result.wasSuccessful(),
                  "counts": {status: sum(case["status"] == status for case in result.cases)
                             for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
