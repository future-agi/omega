"""RemoteGraph and client construction written the langgraph-sdk way (0.4.14 / langgraph 1.2), over loopback HTTP.

Protocol simulation against the studio routes, not a native-agent acceptance test. No model or external API is used.
Each test writes the call as a LangGraph user writes it and checks the request our client sends and what it returns.
"""

import argparse
import asyncio
import importlib
import importlib.util
import json
import os
from pathlib import Path
import sys
import unittest
from unittest import mock
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, sse_reply, frame, run_record, JsonResult = _helpers.json_reply, _helpers.sse_reply, _helpers.frame, _helpers.run_record, _helpers.JsonResult
Reply = _helpers.Reply
BASE = _helpers.BASE_PATH + "/studio/v1"
NOT_FOUND = {"error": {"code": "not_found", "message": "No such assistant."}}
EMPTY = {"interrupts": [], "pending": 0, "lastEventId": None}
INTERRUPT = {"id": "i1", "runId": "r1", "threadId": "t1", "entryId": "wait-answer", "workflowId": "w", "kind": "wait",
             "nodeId": "ask", "label": "Plan change", "key": "plan-change", "checkpointId": "c1", "reason": "waiting",
             "input": {"plan": "a"}, "answerSchema": None, "decisions": [], "status": "pending",
             "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z", "expiresAt": None, "resolution": None}


class Parity(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.omega_client = importlib.import_module("omega_client")
        self.graph_type = self.omega_client.RemoteGraph

    def waiting_server(self, interrupts=(INTERRUPT,)):
        def responder(call):
            path, method = urlsplit(call["path"]).path, call["method"]
            if method == "GET" and path.startswith(BASE + "/presets/"):
                return json_reply(NOT_FOUND, 404)
            if method == "GET" and path == BASE + "/interrupts":
                return json_reply({"interrupts": list(interrupts), "pending": len(interrupts), "lastEventId": None})
            if method == "GET" and path.endswith("/state"):
                return json_reply({"runId": "r1", "state": {"values": {"x": 1}, "next": ["ask"], "checkpointId": "c1",
                                                            "status": "waiting"}})
            if method == "GET" and path.endswith("/history"):
                return json_reply({"order": "newest_first", "before": None, "items": [
                    {"runId": "r1", "threadId": "t1", "metadata": {"step": 2},
                     "checkpoint": {"id": "c2", "state": {"x": 2}, "nextNodeIds": [], "createdAt": "2026-01-01T00:00:02Z"}},
                    {"runId": "r1", "threadId": "t1", "metadata": {"step": 1},
                     "checkpoint": {"id": "c1", "state": {"x": 1}, "nextNodeIds": ["ask"], "createdAt": "2026-01-01T00:00:01Z"}}]})
            if method == "POST" and path.endswith("/runs"):
                return json_reply(run_record("r1", "waiting", threadId="t1"))
            return json_reply({"error": {"code": "unexpected"}}, 500)
        return self.fixture(responder=responder)

    def posts(self, server):
        return [c for c in server.calls if c["method"] == "POST"]

    # Errors
    def test_http_errors_are_status_errors_with_a_status_code(self):
        server = self.fixture([json_reply({"error": {"code": "not_found", "message": "No such thread."}}, 404)])
        with self.assertRaises(self.omega_client.NotFoundError) as raised:
            self.client(server).threads.get("t9")
        error = raised.exception
        self.assertIsInstance(error, self.omega_client.APIStatusError)
        self.assertIsInstance(error, self.error_type)
        self.assertEqual((error.status_code, error.response.status_code, error.status), (404, 404, 404))
        self.assertEqual(error.code, "not_found")

    def test_status_classes_follow_langgraph_names(self):
        for status, name in ((400, "BadRequestError"), (401, "AuthenticationError"), (403, "PermissionDeniedError"),
                             (409, "ConflictError"), (422, "UnprocessableEntityError"), (429, "RateLimitError"),
                             (500, "InternalServerError")):
            server = self.fixture([json_reply({"error": {"code": "x", "message": "m"}}, status)])
            with self.assertRaises(getattr(self.omega_client, name)):
                self.client(server).threads.get("t")

    def test_a_non_json_body_keeps_a_masked_truncated_copy(self):
        body = ("proxy says " + _helpers.TOKEN + " " + "z" * 5000).encode()
        server = self.fixture([Reply(502, body, {"Content-Type": "text/plain"})])
        with self.assertRaises(self.omega_client.APIStatusError) as raised:
            self.client(server).threads.get("t")
        error = raised.exception
        self.assertIn("proxy says", str(error))
        self.assertNotIn(_helpers.TOKEN, str(error))
        self.assertLess(len(str(error)), 1200)
        self.assertIn("proxy says", error.response.text)
        self.assertNotIn(_helpers.TOKEN, error.response.text)

    def test_a_network_failure_is_not_a_status_error(self):
        server = self.fixture([Reply(disconnect=True)])
        with self.assertRaises(self.error_type) as raised:
            self.client(server).threads.get("t")
        self.assertNotIsInstance(raised.exception, self.omega_client.APIStatusError)
        self.assertIsNone(raised.exception.status_code)

    # Construction
    def test_get_sync_client_takes_every_keyword_as_optional(self):
        with mock.patch.dict(os.environ, {"OMEGA_URL": "", "OMEGA_API_KEY": "env-key"}):
            client = self.omega_client.get_sync_client()
        self.assertEqual(client.url, "http://localhost:8080")

    def test_api_key_and_url_come_from_the_environment(self):
        server = self.fixture([json_reply(EMPTY)])
        with mock.patch.dict(os.environ, {"OMEGA_URL": server.url, "OMEGA_API_KEY": "env-key"}):
            client = self.omega_client.get_sync_client()
        client.interrupts.list()
        self.assertEqual(server.calls[0]["headers"]["authorization"], "Bearer env-key")

    def test_an_explicit_key_beats_the_environment(self):
        server = self.fixture([json_reply(EMPTY)])
        with mock.patch.dict(os.environ, {"OMEGA_API_KEY": "env-key"}):
            self.omega_client.get_sync_client(url=server.url, api_key="explicit").interrupts.list()
        self.assertEqual(server.calls[0]["headers"]["authorization"], "Bearer explicit")

    def test_no_key_anywhere_is_refused_by_name(self):
        with mock.patch.dict(os.environ, {"OMEGA_API_KEY": ""}):
            with self.assertRaises(self.error_type) as raised:
                self.omega_client.get_sync_client(url="http://127.0.0.1:1", api_key=None)
        self.assertEqual(raised.exception.code, "invalid_token")
        self.assertIn("OMEGA_API_KEY", str(raised.exception))

    def test_langgraph_key_variables_are_not_sent_to_an_omega_server(self):
        with mock.patch.dict(os.environ, {"OMEGA_API_KEY": "", "LANGSMITH_API_KEY": "ls-secret", "LANGCHAIN_API_KEY": "lc-secret",
                                          "LANGGRAPH_API_KEY": "lg-secret"}):
            with self.assertRaises(self.error_type) as raised:
                self.omega_client.get_sync_client(url="http://127.0.0.1:1")
        self.assertEqual(raised.exception.code, "invalid_token")
        self.assertNotIn("ls-secret", str(raised.exception))

    def test_async_get_client_has_the_same_defaults(self):
        server = self.fixture([json_reply(EMPTY)])
        with mock.patch.dict(os.environ, {"OMEGA_API_KEY": "env-key"}):
            client = self.omega_client.get_client(url=server.url)
        asyncio.run(client.interrupts.list())
        self.assertEqual(server.calls[0]["headers"]["authorization"], "Bearer env-key")

    def test_timeout_takes_none_a_number_an_httpx_style_object_or_a_four_tuple(self):
        connect = self.omega_client.connect
        self.assertIsNone(connect("http://127.0.0.1:1", "t", timeout=None).timeout)
        client = connect("http://127.0.0.1:1", "t", timeout=(5, 300, 301, 6))
        self.assertEqual((client.connect_timeout, client.timeout), (5, 300))

        class Timeout:  # the attributes httpx.Timeout has
            connect, read, write, pool = 2.0, 90.0, 10.0, 3.0
        client = connect("http://127.0.0.1:1", "t", timeout=Timeout())
        self.assertEqual((client.connect_timeout, client.timeout), (2.0, 90.0))
        with self.assertRaises(self.error_type):
            connect("http://127.0.0.1:1", "t", timeout=(1, 2, 3))
        with self.assertRaises(self.error_type):
            connect("http://127.0.0.1:1", "t", timeout=-1)

    # client.http
    def test_client_http_wraps_request(self):
        server = self.fixture([json_reply({"ok": True}), json_reply({"ok": 1}), json_reply({}), json_reply({}), json_reply({})])
        http = self.client(server).http
        self.assertEqual(http.get("/studio/v1/info", params={"a": "b c"}), {"ok": True})
        self.assertEqual(http.post("/studio/v1/x", json={"k": 1}, headers={"x-extra": "1"}), {"ok": 1})
        http.put("/studio/v1/x", json={"k": 2})
        http.patch("/studio/v1/x", json={"k": 3})
        http.delete("/studio/v1/x")
        self.assertEqual([(c["method"], c["path"]) for c in server.calls],
                         [("GET", "/team/studio/v1/info?a=b+c"), ("POST", "/team/studio/v1/x"), ("PUT", "/team/studio/v1/x"),
                          ("PATCH", "/team/studio/v1/x"), ("DELETE", "/team/studio/v1/x")])
        self.assertEqual(server.calls[1]["body"], {"k": 1})
        self.assertEqual(server.calls[1]["headers"]["x-extra"], "1")
        self.assertEqual(server.calls[0]["headers"]["authorization"], "Bearer " + _helpers.TOKEN)

    def test_async_client_http_is_awaitable(self):
        server = self.fixture([json_reply({"ok": True})])

        async def get():
            from omega_client.aio import async_connect
            return await async_connect(server.url, _helpers.TOKEN).http.get("/studio/v1/info")
        self.assertEqual(asyncio.run(get()), {"ok": True})

    # RemoteGraph construction
    def test_remote_graph_builds_from_an_assistant_id_and_url(self):
        server = self.waiting_server([])
        graph = self.graph_type("wait-answer", url=server.url, api_key=_helpers.TOKEN, headers={"x-trace": "1"})
        graph.invoke({"x": 1}, {"configurable": {"thread_id": "t1"}})
        post = self.posts(server)[0]
        self.assertEqual(post["body"]["entry"], "wait-answer")
        self.assertEqual(post["headers"]["x-trace"], "1")
        self.assertEqual(post["headers"]["authorization"], "Bearer " + _helpers.TOKEN)

    def test_remote_graph_takes_a_client_keyword_and_a_name(self):
        server = self.waiting_server([])
        graph = self.graph_type("wait-answer", client=self.client(server), name="remote")
        self.assertEqual(graph.name, "remote")
        graph.invoke({"x": 1})

    def test_the_omega_constructor_still_works(self):
        server = self.waiting_server([])
        self.graph_type(self.client(server), entry="echo").invoke({"x": 1})
        self.assertEqual(self.posts(server)[0]["body"]["entry"], "echo")

    def test_with_config_takes_keywords(self):
        server = self.waiting_server([])
        graph = self.graph_type("wait-answer", client=self.client(server)).with_config(
            metadata={"m": 1}, configurable={"thread_id": "t1"})
        graph.invoke({"x": 1})
        post = self.posts(server)[0]
        self.assertEqual(post["path"], BASE + "/threads/t1/runs")
        self.assertEqual(post["body"]["metadata"], {"m": 1})

    def test_invoke_forwards_headers_and_names_params_when_refused(self):
        server = self.waiting_server([])
        graph = self.graph_type("wait-answer", client=self.client(server))
        graph.invoke({"x": 1}, headers={"x-h": "1"})
        self.assertEqual(self.posts(server)[0]["headers"]["x-h"], "1")
        with self.assertRaises(self.error_type) as raised:
            graph.invoke({"x": 1}, params={"p": "q"})
        self.assertIn("params", str(raised.exception))

    def test_invoke_refuses_a_langgraph_keyword_it_cannot_honour_by_name(self):
        graph = self.graph_type("wait-answer", client=self.client(self.waiting_server([])))
        with self.assertRaises(self.error_type) as raised:
            graph.invoke({"x": 1}, version="v2")
        self.assertIn("version", str(raised.exception))

    # Interrupt payload of a wait step
    def test_invoke_returns_the_pending_interrupt_of_a_wait_step(self):
        server = self.waiting_server()
        result = self.graph_type("wait-answer", client=self.client(server)).invoke({"x": 1}, {"configurable": {"thread_id": "t1"}})
        item = result["__interrupt__"][0]
        self.assertEqual(item.id, "i1")
        # LangGraph's item: the payload as value and the list id, none of the Omega record's fields.
        self.assertEqual(dict(item), {"id": "i1", "value": {"plan": "a"}})
        self.assertEqual(result["run_id"], "r1")
        listing = [c for c in server.calls if c["path"].startswith(BASE + "/interrupts")][0]
        self.assertIn("runId=r1", listing["path"])
        self.assertIn("status=pending", listing["path"])

    def test_invoke_names_the_limit_when_a_run_stopped_at_its_recursion_limit(self):
        steps = [{"nodeId": "loop", "status": "failed", "error": "GraphRecursionError: Recursion limit of 5 reached without hitting a stop condition."}]
        server = self.fixture([json_reply(run_record("r1", "failed", steps=steps, metadata={"recursionLimit": 5}))])
        with self.assertRaises(self.omega_client.RemoteAgentError) as raised:
            self.graph_type(self.client(server), entry="echo").invoke({"x": 1})
        self.assertEqual((raised.exception.code, str(raised.exception), raised.exception.details),
                         ("recursion_limit", "The run reached its recursion limit (5).", {"runId": "r1", "status": "failed"}))

    def test_a_waiting_run_with_no_pending_interrupt_returns_an_empty_list(self):
        result = self.graph_type("wait-answer", client=self.client(self.waiting_server([]))).invoke({"x": 1})
        self.assertEqual(result["__interrupt__"], [])

    # State
    def test_get_state_is_an_attribute_snapshot_with_tasks(self):
        graph = self.graph_type("wait-answer", client=self.client(self.waiting_server()))
        state = graph.get_state({"configurable": {"thread_id": "t1"}})
        self.assertEqual(state.values["x"], 1)
        self.assertEqual(state.next, ("ask",))
        self.assertEqual(state.config["configurable"]["checkpoint_id"], "c1")
        self.assertEqual(state["values"], {"x": 1})
        self.assertEqual(state.tasks[0].name, "ask")
        self.assertEqual(dict(state.tasks[0].interrupts[0]), {"id": "i1", "value": {"plan": "a"}})
        self.assertEqual(state.interrupts[0].id, "i1")
        self.assertEqual(state.metadata["status"], "waiting")

    def test_get_state_forwards_checkpoint_id(self):
        server = self.waiting_server()
        self.graph_type("wait-answer", client=self.client(server)).get_state(
            {"configurable": {"thread_id": "t1", "checkpoint_id": "c9"}})
        self.assertIn("checkpointId=c9", [c for c in server.calls if c["path"].split("?")[0].endswith("/state")][0]["path"])

    def test_get_state_history_yields_snapshots(self):
        graph = self.graph_type("wait-answer", client=self.client(self.waiting_server()))
        snapshots = list(graph.get_state_history({"configurable": {"thread_id": "t1"}}, limit=2))
        self.assertEqual([s.config["configurable"]["checkpoint_id"] for s in snapshots], ["c2", "c1"])
        self.assertEqual(snapshots[1].values, {"x": 1})

    def test_aget_state_history_is_an_async_iterator_and_still_awaitable(self):
        graph = self.graph_type("wait-answer", client=self.client(self.waiting_server()))
        config = {"configurable": {"thread_id": "t1"}}

        async def run():
            seen = [s async for s in graph.aget_state_history(config)]
            page = await graph.aget_state_history(config)
            return seen, page
        seen, page = asyncio.run(run())
        self.assertEqual(len(seen), 2)
        self.assertEqual(len(page["items"]), 2)

    # Refusals named
    def test_update_state_without_values_is_refused_by_name(self):
        graph = self.graph_type("wait-answer", client=self.client(self.waiting_server()))
        with self.assertRaises(self.error_type) as raised:
            graph.update_state({"configurable": {"thread_id": "t1"}}, None, as_node="ask")
        self.assertIn("values", str(raised.exception))

    # Streaming keywords
    def test_stream_takes_subgraphs_and_headers(self):
        end = frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"})

        def responder(call):
            path = urlsplit(call["path"]).path
            if call["method"] == "GET" and path.startswith(BASE + "/presets/"):
                return json_reply(NOT_FOUND, 404)
            if call["method"] == "GET" and path.endswith("/stream"):
                return sse_reply(end)
            return json_reply(run_record("r1", "queued", threadId="t1"), 202)
        server = self.fixture(responder=responder)
        graph = self.graph_type("wait-answer", client=self.client(server))
        list(graph.stream({"x": 1}, subgraphs=True, headers={"x-s": "1"}, stream_mode="updates"))
        post = self.posts(server)[0]
        self.assertEqual(post["headers"]["x-s"], "1")
        self.assertFalse(any("subgraphs=false" in c["path"] for c in server.calls if c["method"] == "GET"))
        list(graph.stream({"x": 1}, subgraphs=False))
        self.assertTrue(any("subgraphs=false" in c["path"] for c in server.calls if c["method"] == "GET"))

    def test_frame_view_langgraph_yields_bare_data_and_tuples(self):
        def mode(name, data, seq, ns=None):
            return frame(name, {"mode": name, "runId": "r1", "seq": seq, "ns": ns or [], "data": data}, f"r1:{seq}")
        body = (mode("updates", {"n": {"a": 1}}, 1) + mode("values", {"values": {"a": 1}}, 2) + mode("updates", {"c": 2}, 3, ["sub:1"])
                + frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"}))

        def responder(call):
            path = urlsplit(call["path"]).path
            if call["method"] == "GET" and path.startswith(BASE + "/presets/"):
                return json_reply(NOT_FOUND, 404)
            if call["method"] == "GET" and path.endswith("/stream"):
                return sse_reply(body)
            return json_reply(run_record("r1", "queued", threadId="t1"), 202)
        graph = self.graph_type("wait-answer", client=self.client(self.fixture(responder=responder)))
        self.assertEqual(list(graph.stream({"x": 1}, stream_mode="updates", frame_view="langgraph")),
                         [{"n": {"a": 1}}, {"a": 1}, {"c": 2}])  # the fixture sends every mode whatever is asked
        self.assertEqual(list(graph.stream({"x": 1}, stream_mode=["updates", "values"], frame_view="langgraph"))[:2],
                         [("updates", {"n": {"a": 1}}), ("values", {"a": 1})])
        self.assertEqual(list(graph.stream({"x": 1}, stream_mode="updates", subgraphs=True, frame_view="langgraph")),
                         [((), {"n": {"a": 1}}), ((), {"a": 1}), (("sub:1",), {"c": 2})])
        self.assertEqual(list(graph.stream({"x": 1}, frame_view="langgraph"))[0], {"n": {"a": 1}})

        async def collect():
            return [part async for part in graph.astream({"x": 1}, stream_mode="updates", frame_view="langgraph")]
        self.assertEqual(asyncio.run(collect()), [{"n": {"a": 1}}, {"a": 1}, {"c": 2}])


def new_suite():
    return unittest.TestSuite(Parity(name) for name in sorted(Parity.__dict__) if name.startswith("test_"))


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
