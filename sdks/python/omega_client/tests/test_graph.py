"""RemoteGraph contracts over deterministic loopback HTTP, not hosted evidence."""
import argparse
import asyncio
import copy
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock
from urllib.parse import quote

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "src"))
sys.dont_write_bytecode = True
import test_client as support


class RemoteGraphTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(importlib.util.find_spec("omega_client._graph"),
                             "RemoteGraph facade must be implemented")
        module = importlib.import_module("omega_client")
        self.assertTrue(callable(getattr(module, "RemoteGraph", None)),
                        "omega_client must export RemoteGraph")
        self.graph_type, self.error_type = module.RemoteGraph, module.RemoteAgentError
        self.connect = module.connect

    def fixture(self, replies=None, responder=None):
        server = support.Fixture(replies, responder)
        self.addCleanup(server.close)
        return server

    def client(self, server):
        return self.connect(server.url, support.TOKEN, timeout=0.5)

    def wire(self, server, expected):
        self.assertEqual([(c["method"], c["path"], c["body"]) for c in server.calls],
                         [(method, support.BASE_PATH + path, body) for method, path, body in expected])
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + support.TOKEN)

    def error(self, operation, code, status=None):
        with self.assertRaises(self.error_type) as caught:
            operation()
        self.assertEqual(caught.exception.code, code)
        self.assertEqual(caught.exception.status, status)
        return caught.exception

    def observe_streams(self, client):
        streams, original = [], client.runs.stream
        def capture(*args, **kwargs):
            stream = original(*args, **kwargs)
            streams.append(stream)
            return stream
        patch = mock.patch.object(client.runs, "stream", side_effect=capture)
        patch.start()
        self.addCleanup(patch.stop)
        return streams

    def test_public_api_and_lazy_constructor(self):
        server = self.fixture()
        graph = self.graph_type(self.client(server), entry="echo")
        for name in ("invoke", "ainvoke", "stream", "astream", "get_state", "aget_state",
                     "get_state_history", "update_state", "aupdate_state", "get_graph", "aget_graph",
                     "with_config"):
            self.assertTrue(callable(getattr(graph, name, None)), name)
        self.assertEqual(server.calls, [])

    def test_invoke_exact_body_thread_encoding_and_output(self):
        output = {"answer": "café"}
        server = self.fixture([support.json_reply(support.run_record(output=output))])
        graph = self.graph_type(self.client(server), entry="echo", assistant="preset/1")
        result = graph.invoke({"message": "hi"}, {"configurable": {"thread_id": "t /?#é"},
                                                "metadata": {"source": "graph"}, "tags": ["local"]})
        self.assertEqual(result, output)
        self.wire(server, [("POST", "/studio/v1/threads/" + quote("t /?#é", safe="") + "/runs",
                            {"input": {"message": "hi"}, "entry": "echo", "preset": {"id": "preset/1"},
                             "metadata": {"source": "graph"}})])
        self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-early")

    def test_optional_fields_omitted_and_assistant_reference_preserved(self):
        server = self.fixture([support.json_reply(support.run_record(output=False)),
                               support.json_reply(support.run_record(output=None))])
        client = self.client(server)
        self.assertIs(self.graph_type(client).invoke(None), False)
        reference = {"id": "p1", "version": 3}
        self.assertIsNone(self.graph_type(client, assistant=reference).invoke("hi"))
        self.wire(server, [("POST", "/studio/v1/runs", {"input": None}),
                           ("POST", "/studio/v1/runs", {"input": "hi", "preset": reference})])

    def test_invoke_uses_existing_wait_join(self):
        server = self.fixture([support.json_reply(support.run_record("r/1", "running")),
                               support.json_reply(support.run_record("r/1", output=0))])
        self.assertEqual(self.graph_type(self.client(server)).invoke("hi"), 0)
        self.wire(server, [("POST", "/studio/v1/runs", {"input": "hi"}),
                           ("GET", "/studio/v1/runs/r%2F1/join", None)])

    def test_waiting_returns_langgraph_items_from_the_list_then_the_runs_own_approvals(self):
        empty = {"interrupts": [], "pending": 0, "lastEventId": None}
        approvals = [{"id": "approval-1", "reason": "Proceed?", "input": {"plan": "a"}, "runId": "r1"}]
        row = {"id": "int-9", "runId": "r3", "input": {"ask": "listed?"}, "key": "k", "nodeId": "n"}
        server = self.fixture([support.json_reply(support.run_record("r1", "waiting", approvals=approvals)),
                               support.json_reply(empty),
                               support.json_reply(support.run_record("r2", "waiting")),
                               support.json_reply(empty),
                               support.json_reply(support.run_record("r3", "waiting", approvals=approvals)),
                               support.json_reply({"interrupts": [row], "pending": 1, "lastEventId": None})])
        graph = self.graph_type(self.client(server))
        # The list is read first; a run it has no row for answers with its own approvals, in LangGraph's { id, value } shape.
        self.assertEqual(graph.invoke("hi"), {"__interrupt__": [{"id": "approval-1", "value": {"plan": "a"}}], "run_id": "r1"})
        self.assertEqual(len(server.calls), 2)
        self.assertEqual(graph.invoke("again"), {"__interrupt__": [], "run_id": "r2"})
        self.assertEqual(len(server.calls), 4)
        # A listed row wins: its input is the value and its id the item's id, with none of the Omega record's other fields.
        answer = graph.invoke("listed")
        self.assertEqual(answer, {"__interrupt__": [{"id": "int-9", "value": {"ask": "listed?"}}], "run_id": "r3"})
        self.assertEqual(sorted(answer["__interrupt__"][0]), ["id", "value"])

    def test_other_statuses_raise_run_not_succeeded_with_details(self):
        for status in ("failed", "paused", "cancelled", "interrupted", "queued", "running", "unknown"):
            with self.subTest(status=status):
                reply = support.json_reply(support.run_record("r1", status, output="not an answer"))
                server = self.fixture([reply, reply])
                graph = self.graph_type(self.client(server))
                error = self.error(lambda: graph.invoke("hi"), "run_not_succeeded")
                self.assertEqual(error.details, {"runId": "r1", "status": status})
                self.assertEqual(len(server.calls), 2 if status in ("queued", "running") else 1)

    def test_failure_uses_existing_error_redaction(self):
        server = self.fixture([support.json_reply(support.run_record(support.TOKEN, "failed"))])
        error = self.error(lambda: self.graph_type(self.client(server)).invoke("hi"), "run_not_succeeded")
        self.assertNotIn(support.TOKEN, str(error) + repr(error.details))
        self.assertEqual(error.details, {"runId": "[redacted]", "status": "failed"})

    def test_with_config_merges_without_mutating_or_sharing_defaults(self):
        server = self.fixture(responder=lambda _call: support.json_reply(support.run_record(output="ok")))
        config = {"configurable": {"thread_id": "t1", "checkpoint_id": "read-only"},
                  "metadata": {"a": 1, "nested": {"keep": True}, "replace": "base"}}
        original = copy.deepcopy(config)
        graph = self.graph_type(self.client(server), entry="echo", config=config)
        config["configurable"]["thread_id"] = "external-mutation"
        config["metadata"]["nested"]["keep"] = False
        override = {"configurable": {"thread_id": "t2"}, "metadata": {"b": 2, "replace": "bound"}}
        bound = graph.with_config(override)
        self.assertIsNot(bound, graph)
        override["metadata"]["b"] = 99
        call = {"metadata": {"c": 3, "replace": "call"}}
        before = copy.deepcopy(call)
        bound.invoke("bound", call)
        graph.invoke("base")
        bound.invoke("stateless", {"configurable": {"thread_id": None}})
        self.assertEqual(call, before)
        self.wire(server, [
            ("POST", "/studio/v1/threads/t2/runs", {"input": "bound", "entry": "echo",
                "metadata": {"a": 1, "nested": {"keep": True}, "b": 2, "c": 3, "replace": "call"}}),
            ("POST", "/studio/v1/threads/t1/runs", {"input": "base", "entry": "echo", "metadata": original["metadata"]}),
            ("POST", "/studio/v1/runs", {"input": "stateless", "entry": "echo",
                "metadata": {"a": 1, "nested": {"keep": True}, "b": 2, "replace": "bound"}}),
        ])

    def test_invalid_config_refused_before_dispatch(self):
        server = self.fixture()
        graph = self.graph_type(self.client(server))
        for config in ([], "bad", {"configurable": []}, {"metadata": []},
                       {"configurable": {"thread_id": ""}}, {"configurable": {"thread_id": 3}}):
            with self.subTest(config=config):
                self.error(lambda: graph.invoke("hi", config), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_state_unwraps_protocol_envelope(self):
        server = self.fixture([support.json_reply({"threadId": "t/1", "runId": "r1", "state": {
            "runId": "r1", "threadId": "t/1", "checkpointId": "c1", "values": {"answer": 42},
            "next": ["review"], "status": "waiting", "phase": "execute", "superstep": 2}}),
            support.json_reply({"interrupts": [], "pending": 0, "lastEventId": None})])
        graph = self.graph_type(self.client(server))
        self.assertEqual(graph.get_state({"configurable": {"thread_id": "t/1"}}), {
            "values": {"answer": 42}, "next": ["review"],
            "config": {"configurable": {"thread_id": "t/1", "checkpoint_id": "c1"}},
            "metadata": {"run_id": "r1", "status": "waiting"}, "tasks": []})
        self.wire(server, [("GET", "/studio/v1/threads/t%2F1/state", None),
                           ("GET", "/studio/v1/interrupts?status=pending&runId=r1", None)])

    def test_state_empty_thread_keeps_null_values(self):
        server = self.fixture([support.json_reply({"threadId": "empty", "runId": None, "state": None})])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "empty"}})
        self.assertEqual(graph.get_state({}), {
            "values": None, "next": [], "config": {"configurable": {"thread_id": "empty", "checkpoint_id": None}},
            "metadata": {"run_id": None, "status": None}, "tasks": []})

    def test_state_and_history_require_thread_before_request(self):
        server = self.fixture()
        graph = self.graph_type(self.client(server))
        for config in (None, {}, {"configurable": {}}, {"configurable": {"thread_id": None}}):
            with self.subTest(config=config):
                self.error(lambda: graph.get_state(config), "invalid_request")
                self.error(lambda: graph.get_state_history(config), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_history_preserves_protocol_page_and_pagination(self):
        page = {"order": "newest_first", "items": [
            {"runId": "r1", "threadId": "t/1", "checkpoint": {"id": "c1", "values": {"x": 1}}}], "before": "c1"}
        server = self.fixture([support.json_reply(page), support.json_reply(page)])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "t/1"}})
        self.assertEqual(graph.get_state_history({}, limit=2, before="c /1"), page)
        self.assertEqual(graph.get_state_history({}), page)
        self.wire(server, [("GET", "/studio/v1/threads/t%2F1/history?limit=2&before=c+%2F1", None),
                           ("GET", "/studio/v1/threads/t%2F1/history", None)])

    def updated(self, run_id="r/2", checkpoint_id="c/3"):
        state = {"runId": run_id, "threadId": "t/1", "status": "paused", "checkpointId": checkpoint_id,
                 "phase": "after_superstep", "superstep": 2, "values": {"draft": {"title": "café"}},
                 "next": ["review"], "completed": ["draft"], "output": None}
        plan = {"kind": "fork", "runId": "r1", "checkpointId": "c2", "step": 2, "editedNodeIds": ["draft"]}
        return support.json_reply({"run": support.run_record(run_id, "paused", threadId="t/1"),
                                   "plan": plan, "state": state}, 201)

    def test_threads_update_state_wire_sends_only_what_is_given(self):
        result = {"run": support.run_record("r/2", "paused", threadId="t/1"), "plan": {"kind": "fork"},
                  "state": {"runId": "r/2", "checkpointId": "c/3", "values": {"title": "café"}, "next": ["review"]}}
        server = self.fixture(responder=lambda _call: support.json_reply(result, 201))
        threads = self.client(server).threads
        # The answer keeps run, plan and state and gains LangGraph's checkpoint beside them.
        answer = {**result, "checkpoint": {"thread_id": "t/1", "checkpoint_ns": "", "checkpoint_id": "c/3", "checkpoint_map": {}}}
        self.assertEqual(threads.update_state("t/1", {"title": "café"}), answer)
        self.assertEqual(threads.update_state("t/1", {"title": "café"}, as_node="draft"), answer)
        self.assertEqual(threads.update_state("t /?#é", {"n": 0}, checkpoint_id="c /1"),
                         {**result, "checkpoint": {"thread_id": "t /?#é", "checkpoint_ns": "", "checkpoint_id": "c/3", "checkpoint_map": {}}})
        self.assertEqual(threads.update_state("t/1", {"a": None}, as_node="draft", checkpoint_id="c2"), answer)
        path = "/studio/v1/threads/t%2F1/state"
        self.wire(server, [
            ("POST", path, {"values": {"title": "café"}}),
            ("POST", path, {"values": {"title": "café"}, "asNode": "draft"}),
            ("POST", "/studio/v1/threads/" + quote("t /?#é", safe="") + "/state", {"values": {"n": 0}, "checkpointId": "c /1"}),
            ("POST", path, {"values": {"a": None}, "asNode": "draft", "checkpointId": "c2"})])
        for call in server.calls:
            self.assertEqual(call["headers"].get("content-type"), "application/json")
            self.assertNotIn("prefer", call["headers"])
            self.assertNotIn("idempotency-key", call["headers"])
        with self.assertRaises(TypeError):
            threads.update_state("t1", {"a": 1}, "draft")

    def test_threads_update_state_refusals_raise_remote_agent_error(self):
        def refusal(status, code, message, details=None):
            error = {"code": code, "message": message, **({} if details is None else {"details": details})}
            return support.json_reply({"error": error}, status)
        server = self.fixture([
            refusal(400, "invalid_request", "state update values must be an object of 1 to 100 keys", {"field": "values"}),
            refusal(404, "not_found", "No thread has this id."),
            refusal(409, "thread_has_no_state", "Thread t1 has no run yet: start one before writing its state", {"threadId": "t1"}),
            refusal(409, "thread_busy", "Thread t1 has a run executing", {"threadId": "t1", "runIds": ["r9"]}),
            refusal(422, "as_node_required", "Name the node", {"checkpointId": "c2", "nodeIds": ["draft", "plan"]}),
            refusal(404, "checkpoint_not_found", "Run r1 has no checkpoint c9", {"runId": "r1", "checkpointId": "c9"}),
            support.Reply(401)])
        threads = self.client(server).threads
        bad = self.error(lambda: threads.update_state("t1", {}), "invalid_request", 400)
        self.assertEqual(bad.details, {"field": "values"})
        self.error(lambda: threads.update_state("missing", {"a": 1}), "not_found", 404)
        empty = self.error(lambda: threads.update_state("t1", {"a": 1}), "thread_has_no_state", 409)
        self.assertEqual(str(empty), "Thread t1 has no run yet: start one before writing its state")
        self.error(lambda: threads.update_state("t1", {"a": 1}), "thread_busy", 409)
        required = self.error(lambda: threads.update_state("t1", {"a": 1}), "as_node_required", 422)
        self.assertEqual(required.details, {"checkpointId": "c2", "nodeIds": ["draft", "plan"]})
        self.error(lambda: threads.update_state("t1", {"a": 1}, checkpoint_id="c9"), "checkpoint_not_found", 404)
        denied = self.error(lambda: threads.update_state("t1", {"a": 1}), "unauthorized", 401)
        self.assertNotIn(support.TOKEN, str(denied) + repr(denied.details))
        self.assertEqual(len(server.calls), 7)

    def test_threads_update_state_is_never_automatically_retried(self):
        for failure in ("http", "disconnect", "truncated_body"):
            with self.subTest(failure=failure):
                reply = {"http": support.json_reply({}, 503), "disconnect": support.Reply(disconnect=True),
                         "truncated_body": support.Reply(201, b'{"run":', declared_length=100)}[failure]
                server = self.fixture([reply, support.json_reply({"run": {"id": "r2"}, "state": None}, 201)])
                threads = self.client(server).threads
                self.error(lambda: threads.update_state("t1", {"a": 1}, as_node="draft"),
                           "http_503" if failure == "http" else "network_error", 503 if failure == "http" else None)
                self.assertEqual(len(server.calls), 1)

    def test_update_state_goes_through_threads_update_state(self):
        server = self.fixture([self.updated()])
        client = self.client(server)
        graph = self.graph_type(client, config={"configurable": {"thread_id": "t/1"}})
        with mock.patch.object(client.threads, "update_state", wraps=client.threads.update_state) as write:
            graph.update_state({"configurable": {"checkpoint_id": "c2"}}, {"title": "x"}, as_node="draft")
        write.assert_called_once_with("t/1", {"title": "x"}, as_node="draft", checkpoint_id="c2")
        self.assertEqual(len(server.calls), 1)

    def test_update_state_writes_thread_state_and_returns_new_run_config(self):
        server = self.fixture([self.updated()])
        graph = self.graph_type(self.client(server), entry="echo", assistant="preset/1",
                                config={"metadata": {"source": "graph"}})
        values = {"title": "café", "tags": ["a"]}
        before = copy.deepcopy(values)
        config = {"configurable": {"thread_id": "t/1"}}
        self.assertEqual(graph.update_state(config, values), {
            "configurable": {"thread_id": "t/1", "checkpoint_id": "c/3", "run_id": "r/2"}})
        self.assertEqual(values, before)
        # One write: no state read first, no entry/preset/metadata, and no checkpoint when the config has none.
        self.wire(server, [("POST", "/studio/v1/threads/t%2F1/state", {"values": {"title": "café", "tags": ["a"]}})])
        self.assertNotIn("prefer", server.calls[0]["headers"])
        self.assertNotIn("idempotency-key", server.calls[0]["headers"])

    def test_update_state_names_the_node_with_as_node(self):
        server = self.fixture([self.updated(), self.updated("r3", None)])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "t/1"}})
        self.assertEqual(graph.update_state({}, {"title": "x"}, as_node="draft"),
                         {"configurable": {"thread_id": "t/1", "checkpoint_id": "c/3", "run_id": "r/2"}})
        self.assertEqual(graph.update_state(None, {"title": "y"}, None),
                         {"configurable": {"thread_id": "t/1", "checkpoint_id": None, "run_id": "r3"}})
        self.wire(server, [("POST", "/studio/v1/threads/t%2F1/state", {"values": {"title": "x"}, "asNode": "draft"}),
                           ("POST", "/studio/v1/threads/t%2F1/state", {"values": {"title": "y"}})])

    def test_update_state_writes_at_the_configs_checkpoint(self):
        server = self.fixture(responder=lambda _call: self.updated())
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "t/1", "checkpoint_id": "c /1"}})
        graph.update_state({}, {"title": "x"})
        graph.update_state({"configurable": {"checkpoint_id": "c2"}}, {"title": "y"}, as_node="draft")
        graph.update_state({"configurable": {"checkpoint_id": None}}, {"title": "z"})
        returned = graph.with_config({"configurable": {"checkpoint_id": None}}).update_state({}, {"title": "w"})
        graph.update_state(returned, {"title": "v"})
        path = "/studio/v1/threads/t%2F1/state"
        self.wire(server, [("POST", path, {"values": {"title": "x"}, "checkpointId": "c /1"}),
                           ("POST", path, {"values": {"title": "y"}, "asNode": "draft", "checkpointId": "c2"}),
                           ("POST", path, {"values": {"title": "z"}}),
                           ("POST", path, {"values": {"title": "w"}}),
                           ("POST", path, {"values": {"title": "v"}, "checkpointId": "c/3"})])

    def test_update_state_refuses_bad_arguments_before_dispatch(self):
        server = self.fixture()
        graph = self.graph_type(self.client(server))
        for config in (None, {}, {"configurable": {}}, {"configurable": {"thread_id": None}},
                       {"configurable": {"thread_id": ""}}, {"configurable": []}):
            with self.subTest(config=config):
                self.error(lambda: graph.update_state(config, {"title": "x"}), "invalid_request")
        bound = graph.with_config({"configurable": {"thread_id": "t1"}})
        for values in (None, {}, [], "x", [("title", "x")]):
            with self.subTest(values=values):
                self.error(lambda: bound.update_state({}, values), "invalid_request")
        for as_node in ("", 3, ["draft"]):
            with self.subTest(as_node=as_node):
                self.error(lambda: bound.update_state({}, {"title": "x"}, as_node), "invalid_request")
        for checkpoint in ("", 3, ["c1"]):
            with self.subTest(checkpoint=checkpoint):
                self.error(lambda: bound.update_state({"configurable": {"checkpoint_id": checkpoint}}, {"title": "x"}),
                           "invalid_request")
        self.assertEqual(server.calls, [])

    def test_update_state_thread_without_a_run_is_refused_after_one_request(self):
        server = self.fixture([support.json_reply({"error": {
            "code": "thread_has_no_state", "message": "Thread empty has no run yet: start one before writing its state",
            "details": {"threadId": "empty"}}}, 409)])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "empty"}})
        error = self.error(lambda: graph.update_state({}, {"title": "x"}), "thread_has_no_state", 409)
        self.assertEqual(error.details, {"threadId": "empty"})
        self.wire(server, [("POST", "/studio/v1/threads/empty/state", {"values": {"title": "x"}})])

    def test_update_state_refusals_propagate_without_retries(self):
        def refusal(status, code, details=None):
            return support.json_reply({"error": {"code": code, "message": "refused", "details": details}}, status)
        server = self.fixture([
            refusal(422, "as_node_required", {"checkpointId": "c2", "nodeIds": ["draft", "plan"]}),
            refusal(409, "thread_busy", {"threadId": "t1", "runIds": ["r9"]}),
            refusal(422, "checkpoint_not_found", {"runId": "r1"}),
            support.Reply(503, b"not JSON"),
            support.Reply(disconnect=True)])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "t1"}})
        write = lambda: graph.update_state({}, {"title": "x"})
        required = self.error(write, "as_node_required", 422)
        self.assertEqual(required.details, {"checkpointId": "c2", "nodeIds": ["draft", "plan"]})
        self.error(write, "thread_busy", 409)
        self.error(write, "checkpoint_not_found", 422)
        self.error(write, "http_503", 503)
        self.error(write, "network_error")
        self.assertEqual(len(server.calls), 5)
        self.assertTrue(all(call["path"] == support.BASE_PATH + "/studio/v1/threads/t1/state" for call in server.calls))

    def test_async_update_state_matches_sync(self):
        server = self.fixture([self.updated(), self.updated(), support.json_reply(
            {"error": {"code": "as_node_required", "message": "Name the node"}}, 422)])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "t/1"}})
        expected = graph.update_state({}, {"title": "x"}, as_node="draft")
        async def exercise():
            result = await graph.aupdate_state({}, {"title": "x"}, as_node="draft")
            with self.assertRaises(self.error_type) as caught:
                await graph.aupdate_state({}, {"title": "x"})
            self.assertEqual((caught.exception.code, caught.exception.status), ("as_node_required", 422))
            with self.assertRaises(self.error_type) as missing:
                await graph.aupdate_state({"configurable": {"thread_id": None}}, {"title": "x"})
            self.assertEqual(missing.exception.code, "invalid_request")
            return result
        self.assertEqual(asyncio.run(exercise()), expected)
        calls = [(c["method"], c["path"], c["body"]) for c in server.calls]
        self.assertEqual(len(calls), 3)
        self.assertEqual(calls[0], calls[1])

    def document(self, entry_id="echo/1"):
        node = {"id": "draft", "localId": "draft", "parentId": None, "depth": 0, "kind": "agent", "label": "Draft",
                "description": None, "config": None, "fingerprint": "sha256:" + "0" * 64, "subgraph": None}
        edge = {"id": "e1", "localId": "e1", "parentId": None, "source": "draft", "target": "review", "kind": "conditional",
                "label": "café", "condition": None, "config": None, "observed": True}
        # A field this client does not know yet: the document passes through as the server sent it.
        return {"protocol": "studio-graph/1", "entryId": entry_id, "kind": "langgraph", "static": True,
                "workflowId": None, "name": "Echo", "fingerprint": "sha256:" + "1" * 64, "entryNodeIds": ["draft"],
                "outputNodeId": None, "xray": {"requested": 0, "available": 2}, "nodes": [node], "edges": [edge],
                "issues": [], "later": {"kept": [1, None]}}

    def preset(self, preset_id="p/1", entry_id="echo/1"):
        return {"id": preset_id, "entryId": entry_id, "name": "Preset", "description": None, "activeVersion": 2,
                "latestVersion": 2, "default": False, "createdAt": "2026-01-01T00:00:00Z",
                "updatedAt": "2026-01-01T00:00:00Z", "versions": []}

    def test_get_graph_reads_the_entry_graph_document_unchanged(self):
        document = self.document()
        server = self.fixture(responder=lambda _call: support.json_reply(document))
        graph = self.graph_type(self.client(server), entry="echo/1", assistant="p/1",
                                config={"configurable": {"thread_id": "t1"}, "metadata": {"a": 1}})
        self.assertEqual(graph.get_graph(), document)
        self.assertEqual(graph.get_graph({"configurable": {"thread_id": "t2"}}, xray=False), document)
        self.assertEqual(graph.get_graph(None, xray=0), document)
        self.assertEqual(graph.get_graph(xray=True), document)
        self.assertEqual(graph.get_graph(xray=1), document)
        self.assertEqual(graph.get_graph(xray=3), document)
        path = "/studio/v1/entries/echo%2F1/graph"
        # The entry is named: no assistant lookup, no thread, no body.
        self.wire(server, [("GET", path, None), ("GET", path, None), ("GET", path, None),
                           ("GET", path + "?xray=1", None), ("GET", path + "?xray=1", None),
                           ("GET", path + "?xray=3", None)])
        for call in server.calls:
            self.assertNotIn("prefer", call["headers"])
            self.assertNotIn("idempotency-key", call["headers"])
        with self.assertRaises(TypeError):
            graph.get_graph(None, True)

    def test_get_graph_of_an_assistant_looks_its_entry_up_once(self):
        document = self.document("echo /é")
        server = self.fixture([support.json_reply(self.preset("p/1", "echo /é")), support.json_reply(document),
                               support.json_reply(document), support.json_reply(support.run_record(output="ok"))])
        graph = self.graph_type(self.client(server), assistant="p/1")
        self.assertEqual(graph.get_graph(), document)
        self.assertEqual(graph.get_graph(xray=2), document)
        # Runs still name only the assistant: the looked-up entry is not added to their body.
        self.assertEqual(graph.invoke("hi"), "ok")
        entry_path = "/studio/v1/entries/" + quote("echo /é", safe="") + "/graph"
        self.wire(server, [("GET", "/studio/v1/presets/p%2F1", None), ("GET", entry_path, None),
                           ("GET", entry_path + "?xray=2", None),
                           ("POST", "/studio/v1/runs", {"input": "hi", "preset": {"id": "p/1"}})])

    def test_get_graph_of_a_versioned_assistant_reference_looks_up_its_id(self):
        document = self.document("echo")
        server = self.fixture([support.json_reply(self.preset("p1", "echo")), support.json_reply(document)])
        graph = self.graph_type(self.client(server), assistant={"id": "p1", "version": 3})
        self.assertEqual(graph.get_graph(xray=True), document)
        self.wire(server, [("GET", "/studio/v1/presets/p1", None),
                           ("GET", "/studio/v1/entries/echo/graph?xray=1", None)])

    def test_get_graph_refuses_bad_arguments_before_any_request(self):
        server = self.fixture()
        client = self.client(server)
        for graph in (self.graph_type(client, entry="echo"), self.graph_type(client, assistant="p1")):
            for xray in (-1, 1.0, 1.5, "1", None, [1], {"depth": 1}):
                with self.subTest(xray=xray):
                    self.error(lambda: graph.get_graph(xray=xray), "invalid_request")
            for config in ([], "bad", {"configurable": []}, {"metadata": []}):
                with self.subTest(config=config):
                    self.error(lambda: graph.get_graph(config), "invalid_request")
        # Neither an entry nor an assistant: nothing names a graph to read.
        self.error(lambda: self.graph_type(client).get_graph(), "invalid_request")
        self.error(lambda: self.graph_type(client, config={"configurable": {"thread_id": "t1"}}).get_graph(xray=1),
                   "invalid_request")
        self.assertEqual(server.calls, [])

    def test_get_graph_refusals_propagate(self):
        server = self.fixture([
            support.json_reply({"error": {"code": "not_found", "message": "No entry has this id."}}, 404),
            support.json_reply({"error": {"code": "not_found", "message": "No preset has this id."}}, 404),
            support.Reply(401)])
        client = self.client(server)
        self.error(lambda: self.graph_type(client, entry="gone").get_graph(), "not_found", 404)
        graph = self.graph_type(client, assistant="gone")
        self.error(lambda: graph.get_graph(), "not_found", 404)
        denied = self.error(lambda: graph.get_graph(), "unauthorized", 401)
        self.assertNotIn(support.TOKEN, str(denied) + repr(denied.details))
        # A failed lookup is not kept: the next read looks the assistant up again.
        self.wire(server, [("GET", "/studio/v1/entries/gone/graph", None), ("GET", "/studio/v1/presets/gone", None),
                           ("GET", "/studio/v1/presets/gone", None)])

    def test_get_graph_is_never_automatically_retried(self):
        for owner in ("entry", "assistant"):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(owner=owner, failure=failure):
                    reply = {"http": support.json_reply({}, 503), "disconnect": support.Reply(disconnect=True),
                             "truncated_body": support.Reply(200, b'{"protocol":', declared_length=100)}[failure]
                    server = self.fixture([reply, support.json_reply(self.preset()), support.json_reply(self.document())])
                    graph = self.graph_type(self.client(server), **{owner: "echo/1" if owner == "entry" else "p/1"})
                    self.error(lambda: graph.get_graph(xray=1), "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)

    def test_async_get_graph_matches_sync(self):
        document = self.document()
        server = self.fixture(responder=lambda _call: support.json_reply(document))
        graph = self.graph_type(self.client(server), entry="echo/1")
        expected = (graph.get_graph(), graph.get_graph({}, xray=True), graph.get_graph(xray=4))
        async def exercise():
            results = (await graph.aget_graph(), await graph.aget_graph({}, xray=True), await graph.aget_graph(xray=4))
            for xray in (-1, "1"):
                with self.assertRaises(self.error_type) as caught:
                    await graph.aget_graph(xray=xray)
                self.assertEqual(caught.exception.code, "invalid_request")
            return results
        self.assertEqual(asyncio.run(exercise()), expected)
        calls = [(c["method"], c["path"], c["body"]) for c in server.calls]
        self.assertEqual(len(calls), 6)
        self.assertEqual(calls[:3], calls[3:])
        async def assistant():
            server = self.fixture([support.json_reply(self.preset()), support.json_reply(document),
                                   support.json_reply(document)])
            graph = self.graph_type(self.client(server), assistant="p/1")
            result = (await graph.aget_graph(), await graph.aget_graph())
            return result, [(c["method"], c["path"]) for c in server.calls]
        result, calls = asyncio.run(assistant())
        self.assertEqual(result, (document, document))
        self.assertEqual(calls, [("GET", support.BASE_PATH + "/studio/v1/presets/p%2F1"),
                                 ("GET", support.BASE_PATH + "/studio/v1/entries/echo%2F1/graph"),
                                 ("GET", support.BASE_PATH + "/studio/v1/entries/echo%2F1/graph")])

    def test_stream_forwards_events_mode_and_request_and_closes_on_exhaustion(self):
        data = {"mode": "values", "data": {"values": {"answer": 42}}}
        server = self.fixture([support.json_reply(support.run_record("r/1", "running")),
                               support.sse_reply(support.frame("values", data, "1") + support.END)])
        client = self.client(server)
        streams = self.observe_streams(client)
        graph = self.graph_type(client, entry="echo", assistant={"id": "p", "version": 2})
        events = list(graph.stream("hi", {"configurable": {"thread_id": "t1"}, "metadata": {"a": 1}},
                                   stream_mode=["values", "updates"]))
        self.assertEqual(events[0], {"event": "values", "id": "1", "data": data})
        self.assertEqual(events[1]["event"], "studio.end")
        self.assertTrue(streams[0]._closed)
        self.wire(server, [("POST", "/studio/v1/threads/t1/runs", {"input": "hi", "entry": "echo",
                            "preset": {"id": "p", "version": 2}, "metadata": {"a": 1}}),
                           ("GET", "/studio/v1/runs/r%2F1/stream?streamMode=values,updates", None)])
        self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-async")

    def test_stream_close_disposes_socket(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("values", {"x": 1}), stall=True)])
        client = self.client(server)
        streams = self.observe_streams(client)
        stream = self.graph_type(client).stream("hi")
        self.addCleanup(stream.close)
        self.assertEqual(next(stream)["data"], {"x": 1})
        stream.close()
        self.assertTrue(streams[0]._closed)
        self.assertTrue(server.peer_closed.wait(1), "Closing facade must close the HTTP stream")
        self.assertTrue(server.calls[-1]["path"].endswith("?streamMode=values"))

    def test_stream_error_closes_underlying_stream(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("studio.error", {"error": "bad run"}))])
        client = self.client(server)
        streams = self.observe_streams(client)
        self.error(lambda: list(self.graph_type(client).stream("hi")), "stream_failed")
        self.assertTrue(streams[0]._closed)

    def test_unstarted_stream_does_not_dispatch(self):
        server = self.fixture()
        stream = self.graph_type(self.client(server)).stream("hi")
        stream.close()
        self.assertEqual(server.calls, [])

    def test_async_invoke_and_state_match_sync(self):
        run = support.json_reply(support.run_record(output={"answer": 1}))
        state = support.json_reply({"threadId": "t1", "runId": "r1", "state": {
            "checkpointId": "c1", "values": {"answer": 1}, "next": [], "status": "succeeded"}})
        server = self.fixture([run, state, run, state])
        graph = self.graph_type(self.client(server), config={"configurable": {"thread_id": "t1"}})
        expected = (graph.invoke("hi"), graph.get_state({}))
        async def exercise():
            return await graph.ainvoke("hi"), await graph.aget_state({})
        self.assertEqual(asyncio.run(exercise()), expected)
        calls = [(c["method"], c["path"], c["body"]) for c in server.calls]
        self.assertEqual(calls[:2], calls[2:])

    def test_async_invoke_propagates_interrupt_and_failure(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "waiting", approvals=[{"id": "a"}])),
                               support.json_reply({"interrupts": [], "pending": 0, "lastEventId": None}),
                               support.json_reply(support.run_record("r2", "failed"))])
        graph = self.graph_type(self.client(server))
        async def exercise():
            self.assertEqual(await graph.ainvoke("hi"), {"__interrupt__": [{"id": "a", "value": None}], "run_id": "r1"})
            with self.assertRaises(self.error_type) as caught:
                await graph.ainvoke("hi")
            self.assertEqual(caught.exception.code, "run_not_succeeded")
            self.assertEqual(caught.exception.details, {"runId": "r2", "status": "failed"})
        asyncio.run(exercise())

    def test_async_state_missing_thread_has_no_dispatch(self):
        server = self.fixture()
        graph = self.graph_type(self.client(server))
        async def exercise():
            with self.assertRaises(self.error_type) as caught:
                await graph.aget_state({})
            self.assertEqual(caught.exception.code, "invalid_request")
        asyncio.run(exercise())
        self.assertEqual(server.calls, [])

    def test_async_stream_equivalent_events_and_finite_exhaustion(self):
        run = support.json_reply(support.run_record("r1", "running"))
        events = support.sse_reply(support.frame("updates", {"answer": 1}, "1") + support.END)
        server = self.fixture([run, events, run, events])
        client = self.client(server)
        streams = self.observe_streams(client)
        graph = self.graph_type(client, entry="echo")
        expected = list(graph.stream("hi", stream_mode="updates"))
        async def exercise():
            return [part async for part in graph.astream("hi", stream_mode="updates")]
        self.assertEqual(asyncio.run(exercise()), expected)
        calls = [(c["method"], c["path"], c["body"]) for c in server.calls]
        self.assertEqual(calls[:2], calls[2:])
        self.assertTrue(all(stream._closed for stream in streams))

    def test_async_stream_aclose_disposes_socket(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("values", {"x": 1}), stall=True)])
        client = self.client(server)
        streams = self.observe_streams(client)
        async def exercise():
            stream = self.graph_type(client).astream("hi")
            try:
                self.assertEqual((await stream.__anext__())["data"], {"x": 1})
            finally:
                await stream.aclose()
        asyncio.run(exercise())
        self.assertTrue(streams[0]._closed)
        self.assertTrue(server.peer_closed.wait(1))

    def test_async_stream_cancel_unblocks_inflight_read(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("values", {"x": 1}), stall=True)])
        client = self.client(server)
        streams = self.observe_streams(client)
        async def exercise():
            stream = self.graph_type(client).astream("hi")
            await stream.__anext__()
            entered = threading.Event()
            # The next read is on the existing connection; wrap to_thread to
            # signal the actual worker entry without timing/sleep assertions.
            original_to_thread = asyncio.to_thread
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
                    await stream.aclose()
        asyncio.run(exercise())
        self.assertTrue(streams[0]._closed)
        self.assertTrue(server.peer_closed.wait(1))

    def test_async_stream_close_does_not_wait_behind_blocked_read(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("values", {"x": 1}), stall=True)])
        client = self.connect(server.url, support.TOKEN, timeout=5)
        streams = self.observe_streams(client)
        async def exercise():
            from concurrent.futures import ThreadPoolExecutor
            # One worker: a blocked read must not keep closing queued behind it.
            asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=1))
            stream = self.graph_type(client).astream("hi")
            await stream.__anext__()
            entered, original_to_thread = threading.Event(), asyncio.to_thread
            async def tracked(function, *args, **kwargs):
                def call():
                    if function is next:
                        entered.set()
                    return function(*args, **kwargs)
                return await original_to_thread(call)
            with mock.patch("asyncio.to_thread", side_effect=tracked):
                task = asyncio.create_task(stream.__anext__())
                for _ in range(200):  # Poll on the loop: the only worker is busy reading.
                    if entered.is_set(): break
                    await asyncio.sleep(0.01)
                self.assertTrue(entered.is_set(), "the read worker entered before cancellation")
                task.cancel()
                # Cancellation runs astream's cleanup; it must not wait for the blocked read.
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 2)
        asyncio.run(exercise())
        self.assertTrue(streams[0]._closed)
        self.assertTrue(server.peer_closed.wait(1))

    def test_async_stream_close_failure_reaches_the_caller(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("values", {"x": 1}), stall=True)])
        client = self.client(server)
        streams = self.observe_streams(client)
        async def exercise():
            stream = self.graph_type(client).astream("hi")
            await stream.__anext__()
            original = streams[0].close
            def failing():
                original()
                raise RuntimeError("close failed")
            with mock.patch.object(streams[0], "close", side_effect=failing):
                with self.assertRaises(RuntimeError):
                    await stream.aclose()
        asyncio.run(exercise())
        self.assertTrue(streams[0]._closed)

    def test_async_cancel_during_creation_closes_late_stream(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running"))])
        client = self.client(server)
        started, release, streams = threading.Event(), threading.Event(), []
        original = client.runs.stream
        def delayed(*args, **kwargs):
            started.set()
            if not release.wait(2):
                raise AssertionError("Test did not release stream creation")
            stream = original(*args, **kwargs)
            streams.append(stream)
            return stream
        async def exercise():
            stream = self.graph_type(client).astream("hi")
            task = asyncio.create_task(stream.__anext__())
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 1))
                task.cancel()
                release.set()
                with self.assertRaises(asyncio.CancelledError):
                    await asyncio.wait_for(task, 2)
            finally:
                release.set()
                await stream.aclose()
        with mock.patch.object(client.runs, "stream", side_effect=delayed):
            asyncio.run(exercise())
        self.assertEqual(len(streams), 1)
        self.assertTrue(streams[0]._closed)
        self.assertEqual(server.calls, [], "Cancellation before the first read starts no run and opens no SSE connection")

    def test_async_stream_error_closes_underlying_stream(self):
        server = self.fixture([support.json_reply(support.run_record("r1", "running")),
                               support.sse_reply(support.frame("studio.error", {"error": "bad run"}))])
        client = self.client(server)
        streams = self.observe_streams(client)
        async def exercise():
            with self.assertRaises(self.error_type) as caught:
                async for _ in self.graph_type(client).astream("hi"):
                    pass
            self.assertEqual(caught.exception.code, "stream_failed")
        asyncio.run(exercise())
        self.assertTrue(streams[0]._closed)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", required=True, type=Path)
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(RemoteGraphTests)
    result = unittest.TextTestRunner(verbosity=2, resultclass=support.JsonResult).run(suite)
    report = {"evidence": "deterministic-loopback-simulation", "tests_run": result.testsRun,
              "successful": result.wasSuccessful(), "js_oracle_requested": False,
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
