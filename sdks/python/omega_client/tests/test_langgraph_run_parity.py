"""The run calls written the langgraph-sdk way (0.4.14), over deterministic loopback HTTP.

Protocol simulation against the run routes, not a native-agent acceptance test. No model or external API is used.
Each test writes the call as a LangGraph user writes it and checks the request our client sends and what it returns.
"""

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


def mode_frame(mode, data, seq=1, ns=None):
    return frame(mode, {"mode": mode, "runId": "r1", "seq": seq, "ns": [] if ns is None else ns, "data": data}, f"r1:{seq}")


def end(status="succeeded"):
    return frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": status})


class Parity(_helpers.RemoteClientTests):
    def server(self, *, status="succeeded", output=None, stream=b"", extra=None):
        output = {"answer": 42} if output is None else output

        def responder(call):
            path = urlsplit(call["path"]).path
            if call["method"] == "GET" and path == BASE + "/presets/agent":
                return json_reply(NOT_FOUND, 404)
            if call["method"] == "GET" and path == BASE + "/presets/a1":
                return json_reply({"id": "a1", "entryId": "echo"})
            if call["method"] == "GET" and path.endswith("/stream"):
                return sse_reply(stream or end(status))
            if call["method"] == "GET" and path == BASE + "/threads/t1/runs":
                return json_reply({"runs": []})
            if call["method"] == "DELETE":
                return json_reply({"deleted": "r1"})
            if call["method"] == "POST" and path.endswith("/cancel"):
                return json_reply(run_record("r1", "cancelled"))
            if call["method"] == "POST":
                queued = call["headers"].get("prefer") == "respond-async"
                return json_reply(run_record("r1", "queued" if queued else status, output=output, **(extra or {})), 202 if queued else 200)
            return json_reply(run_record("r1", status, output=output, threadId="t1", **(extra or {})))
        return self.fixture(responder=responder)

    def refused(self, call, *needles):
        with self.assertRaises(self.error_type) as raised:
            call()
        self.assertEqual(raised.exception.code, "invalid_request")
        for needle in needles:
            self.assertIn(needle, str(raised.exception))
        return raised.exception

    def raised(self, call):
        with self.assertRaises(self.error_type) as raised:
            call()
        return raised.exception

    def posts(self, server):
        return [call for call in server.calls if call["method"] == "POST"]

    # Gap 1: positional thread_id, assistant_id and the keyword fields
    def test_create_with_positional_thread_and_assistant_names(self):
        server = self.server()
        run = self.client(server).runs.create("t1", "agent", input={"q": 1}, metadata={"k": "v"})
        self.assertEqual(run["status"], "queued")
        self.assertEqual([(c["method"], c["path"]) for c in server.calls],
                         [("GET", BASE + "/presets/agent"), ("POST", BASE + "/threads/t1/runs")])
        self.assertEqual(server.calls[1]["body"], {"input": {"q": 1}, "entry": "agent", "metadata": {"k": "v"}})
        self.assertEqual(server.calls[1]["headers"]["prefer"], "respond-async")

    def test_a_known_assistant_id_is_sent_as_the_preset(self):
        server = self.server()
        self.client(server).runs.create(None, "a1", input="hi")
        self.assertEqual(server.calls[1]["path"], BASE + "/runs")
        self.assertEqual(server.calls[1]["body"], {"input": "hi", "preset": {"id": "a1"}})

    def test_all_keyword_form_and_missing_input(self):
        server = self.server()
        self.client(server).runs.create(thread_id="t1", assistant_id="agent")
        self.assertEqual(server.calls[1]["body"], {"input": None, "entry": "agent"})

    def test_wait_and_stream_take_the_same_positional_names(self):
        server = self.server()
        client = self.client(server)
        client.runs.wait("t1", "agent", input={"q": 1})
        stream = client.runs.stream("t1", "agent", input={"q": 1}, stream_mode="values", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        list(stream)
        posts = self.posts(server)
        self.assertEqual([p["path"] for p in posts], [BASE + "/threads/t1/runs"] * 2)
        self.assertEqual(posts[0]["body"], {"input": {"q": 1}, "entry": "agent"})

    def test_the_omega_body_form_still_works_beside_the_langgraph_form(self):
        server = self.server()
        run = self.client(server).runs.wait({"entry": "echo", "input": "x"}, thread_id="t1")
        self.assertEqual(run["id"], "r1")
        self.assertEqual(server.calls[0]["body"], {"entry": "echo", "input": "x"})

    # Gap 2 and 3: config, context, checkpoint
    def test_config_and_context_are_refused_by_name_before_any_request(self):
        for keyword, value in (("config", {"configurable": {"a": 1}}), ("context", {"user": "u"})):
            for method in ("create", "wait", "stream"):
                with self.subTest(keyword=keyword, method=method):
                    server = self.server()
                    runs = self.client(server).runs
                    self.refused(lambda: getattr(runs, method)("t1", "agent", input={}, **{keyword: value}), keyword, "not supported by this server yet")
                    self.assertEqual(server.calls, [])

    def test_empty_config_and_context_are_accepted(self):
        server = self.server()
        self.client(server).runs.create("t1", "agent", input={}, config={}, context=None)
        self.assertEqual(server.calls[1]["body"], {"input": {}, "entry": "agent"})

    def test_checkpoint_and_checkpoint_id_are_refused_by_name(self):
        for keyword, value in (("checkpoint", {"checkpoint_id": "c1"}), ("checkpoint_id", "c1")):
            with self.subTest(keyword=keyword):
                server = self.server()
                runs = self.client(server).runs
                self.refused(lambda: runs.create("t1", "agent", input={}, **{keyword: value}), keyword, "runs.fork")
                self.assertEqual(server.calls, [])

    # Gap 4: stream parts
    def test_stream_parts_are_named_tuples_and_still_read_as_dicts(self):
        server = self.server(stream=mode_frame("values", {"values": {"a": 1}}) + end())
        stream = self.client(server).runs.join_stream("r1", stream_mode="values", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        part = next(iter(stream))
        event, data, event_id = part
        self.assertEqual((event, event_id), ("values", "r1:1"))
        self.assertEqual((part.event, part.data, part.id), (event, data, event_id))
        self.assertEqual(part["event"], "values")
        self.assertEqual(part, {"event": "values", "id": "r1:1", "data": data})
        self.assertEqual(dict(part)["data"], data)

    # Gap 5: async stream and join_stream are sync calls returning async iterators
    def test_async_stream_is_an_async_iterator_without_await_and_opens_lazily(self):
        server = self.server(stream=mode_frame("values", {"values": {"a": 1}}) + end())
        client = importlib.import_module("omega_client.aio").AsyncClient(self.client(server))

        async def go():
            call = client.runs.stream("t1", "agent", input={}, stream_mode="values", reconnect_delay=0, idle_timeout=0.5)
            self.assertEqual(server.calls, [])
            return [part async for part in call]
        parts = asyncio.run(go())
        self.assertEqual([p.event for p in parts], ["values", "studio.end"])
        self.assertEqual(len(self.posts(server)), 1)

    def test_async_join_stream_is_an_async_iterator_and_can_still_be_awaited(self):
        server = self.server(stream=mode_frame("values", {"values": {"a": 1}}) + end())
        client = importlib.import_module("omega_client.aio").AsyncClient(self.client(server))

        async def go():
            parts = [p async for p in client.runs.join_stream("t1", "r1", stream_mode="values", reconnect_delay=0, idle_timeout=0.5)]
            awaited = await client.runs.join_stream("r1", stream_mode="values", reconnect_delay=0, idle_timeout=0.5)
            async with awaited:
                again = [p async for p in awaited]
            return parts, again
        parts, again = asyncio.run(go())
        self.assertEqual(len(parts), 2)
        self.assertEqual(len(again), 2)

    # Gap 7 and 8: LangGraph framing and stream_mode
    def test_frame_view_langgraph_wraps_the_stream_in_metadata_and_end(self):
        server = self.server(stream=mode_frame("values", {"values": {"a": 1}}) + mode_frame("updates", {"n": {"a": 1}}, 2, ["sub:1"]) + end())
        stream = self.client(server).runs.join_stream("r1", stream_mode=["values", "updates"], frame_view="langgraph",
                                                      reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        parts = list(stream)
        self.assertEqual([p.event for p in parts], ["metadata", "values", "updates|sub:1", "end"])
        self.assertEqual(parts[0].data, {"run_id": "r1", "thread_id": None})
        self.assertEqual(parts[1].data, {"a": 1})
        self.assertIsNone(parts[3].data)

    def test_frame_view_langgraph_yields_an_error_part_for_a_failed_run(self):
        server = self.server(stream=end("failed"))
        stream = self.client(server).runs.join_stream("r1", stream_mode="values", frame_view="langgraph", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        parts = list(stream)
        self.assertEqual([p.event for p in parts], ["metadata", "error", "end"])
        self.assertEqual(parts[1].data["error"], "RunError")

    def test_frame_view_langgraph_reports_a_server_stream_error_as_an_error_part(self):
        server = self.server(stream=frame("studio.error", {"kind": "studio.error", "runId": "r1", "error": "boom"}))
        stream = self.client(server).runs.join_stream("r1", stream_mode="values", frame_view="langgraph", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        self.assertEqual([p.event for p in stream], ["metadata", "error", "end"])

    def test_frame_view_rejects_unknown_names(self):
        server = self.server()
        self.refused(lambda: self.client(server).runs.join_stream("r1", frame_view="other"), "frame_view")
        self.assertEqual(server.calls, [])

    def test_langgraph_form_stream_defaults_to_values_and_no_subgraphs(self):
        server = self.server()
        stream = self.client(server).runs.join_stream("t1", "r1", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        list(stream)
        self.assertEqual(server.calls[0]["path"], BASE + "/runs/r1")
        path = urlsplit(server.calls[1]["path"])
        self.assertEqual(path.path, BASE + "/runs/r1/stream")
        self.assertEqual(parse_qs(path.query), {"streamMode": ["values"], "subgraphs": ["false"]})

    def test_messages_tuple_is_a_stream_mode_and_the_langgraph_view_names_it_messages(self):
        pair = [{"type": "AIMessageChunk", "content": "hi"}, {"langgraph_node": "n"}]
        server = self.server(stream=mode_frame("messages-tuple", pair) + end())
        stream = self.client(server).runs.join_stream("r1", stream_mode="messages-tuple", frame_view="langgraph", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(stream.close)
        parts = list(stream)
        self.assertEqual(parse_qs(urlsplit(server.calls[0]["path"]).query)["streamMode"], ["messages-tuple"])
        self.assertEqual([p.event for p in parts], ["metadata", "messages", "end"])
        self.assertEqual(parts[1].data, pair)

    # Gap 9: wait and join return values and raise_error
    def test_langgraph_form_wait_returns_the_values(self):
        server = self.server(output={"answer": 42})
        self.assertEqual(self.client(server).runs.wait("t1", "agent", input={}), {"answer": 42})

    def test_failed_and_cancelled_runs_raise_by_default_and_return_an_error_value_when_asked(self):
        for status in ("failed", "cancelled"):
            with self.subTest(status=status):
                server = self.server(status=status)
                runs = self.client(server).runs
                error = self.raised(lambda: runs.wait("t1", "agent", input={}))
                self.assertIn(status, str(error))
                result = runs.wait("t1", "agent", input={}, raise_error=False)
                self.assertEqual(list(result), ["__error__"])
                self.assertEqual(result["__error__"]["error"], "RunError")
                self.assertIn(status, result["__error__"]["message"])

    def test_a_run_that_reached_its_recursion_limit_names_the_limit(self):
        steps = [{"nodeId": "loop", "status": "failed", "error": "GraphRecursionError: Recursion limit of 5 reached without hitting a stop condition."}]
        server = self.server(status="failed", extra={"steps": steps, "metadata": {"recursionLimit": 5}})
        runs = self.client(server).runs
        error = self.raised(lambda: runs.wait("t1", "agent", input={}))
        self.assertEqual(error.code, "recursion_limit")
        self.assertEqual(str(error), "The run reached its recursion limit (5).")
        result = runs.wait("t1", "agent", input={}, raise_error=False)
        self.assertEqual(result, {"__error__": {"error": "GraphRecursionError", "message": "The run reached its recursion limit (5)."}})

    def test_a_native_step_limit_stop_names_the_limit(self):
        stop = {"kind": "step_limit", "message": "Stopped at the step limit of 7 steps", "stepLimit": 7, "loops": []}
        server = self.server(status="failed", extra={"stopReason": stop})
        error = self.raised(lambda: self.client(server).runs.join("t1", "r1"))
        self.assertEqual(error.code, "recursion_limit")
        self.assertEqual(str(error), "The run reached its recursion limit (7).")

    def test_join_with_thread_and_run_ids_returns_values_and_omega_join_returns_the_run(self):
        server = self.server(output={"answer": 42})
        runs = self.client(server).runs
        self.assertEqual(runs.join("t1", "r1"), {"answer": 42})
        self.assertEqual(runs.join("r1")["id"], "r1")
        self.assertEqual({c["path"] for c in server.calls}, {BASE + "/runs/r1/join"})

    def test_join_raises_for_a_failed_run_unless_raise_error_is_false(self):
        server = self.server(status="failed")
        runs = self.client(server).runs
        self.raised(lambda: runs.join("t1", "r1"))
        self.assertIn("__error__", runs.join("t1", "r1", raise_error=False))

    def test_omega_wait_keeps_returning_the_run_view(self):
        server = self.server(status="failed")
        self.assertEqual(self.client(server).runs.wait({"entry": "echo", "input": 1}, thread_id="t1")["status"], "failed")

    # Gap 10: cancel_many selectors this server lacks
    def test_cancel_many_selectors_the_server_lacks_are_refused_by_name(self):
        server = self.server()
        runs = self.client(server).runs
        self.refused(lambda: runs.cancel_many(status="running"), "status without thread_id", "not supported by this server yet")
        self.refused(lambda: runs.cancel_many(thread_id="t1", run_ids=["r1"]), "thread_id together with run_ids", "not supported by this server yet")
        self.assertEqual(server.calls, [])

    # Gap 11: positional (thread_id, run_id) forms and keywords
    def test_get_join_delete_and_cancel_take_thread_and_run_ids(self):
        server = self.server()
        runs = self.client(server).runs
        runs.get("t1", "r1")
        runs.delete("t1", "r1")
        runs.cancel("t1", "r1")
        runs.cancel("t1", "r1", action="rollback", wait=False)
        runs.get(thread_id="t1", run_id="r1")
        self.assertEqual([(c["method"], c["path"]) for c in server.calls],
                         [("GET", BASE + "/runs/r1"), ("GET", BASE + "/runs/r1"), ("DELETE", BASE + "/runs/r1"),
                          ("GET", BASE + "/runs/r1"), ("POST", BASE + "/runs/r1/cancel"),
                          ("GET", BASE + "/runs/r1"), ("POST", BASE + "/runs/r1/cancel?action=rollback"), ("GET", BASE + "/runs/r1")])

    def test_the_omega_one_id_forms_are_unchanged(self):
        server = self.server()
        runs = self.client(server).runs
        runs.get("r1")
        runs.cancel("r1", "rollback")
        self.assertEqual([c["path"] for c in server.calls], [BASE + "/runs/r1", BASE + "/runs/r1/cancel?action=rollback"])

    def test_headers_are_sent_and_cannot_replace_authorization(self):
        server = self.server()
        runs = self.client(server).runs
        runs.get("t1", "r1", headers={"X-Trace": "abc"})
        runs.list("t1", headers={"X-Trace": "abc"})
        for call in server.calls:
            self.assertEqual(call["headers"]["x-trace"], "abc")
        before = len(server.calls)
        with self.assertRaises(self.error_type):
            runs.get("t1", "r1", headers={"Authorization": "Bearer other"})
        self.assertEqual(len(server.calls), before)

    def test_create_sends_headers_too(self):
        server = self.server()
        self.client(server).runs.create("t1", "agent", input={}, headers={"X-Trace": "abc"})
        self.assertEqual(server.calls[-1]["headers"]["x-trace"], "abc")

    def test_params_are_added_to_the_query_of_read_calls(self):
        server = self.server()
        runs = self.client(server).runs
        runs.get("t1", "r1", params={"a": "b", "flag": True})
        self.assertEqual(parse_qs(urlsplit(server.calls[0]["path"]).query), {"a": ["b"], "flag": ["true"]})

    def test_cancel_on_disconnect_true_is_refused_and_false_is_accepted(self):
        server = self.server()
        runs = self.client(server).runs
        self.refused(lambda: runs.join("t1", "r1", cancel_on_disconnect=True), "cancel_on_disconnect", "not supported by this server yet")
        self.refused(lambda: runs.join_stream("t1", "r1", cancel_on_disconnect=True), "cancel_on_disconnect")
        runs.join("t1", "r1", cancel_on_disconnect=False)
        self.assertEqual(len(server.calls), 1)

    def test_list_takes_a_positional_thread_id_and_select(self):
        item = {"id": "r1", "status": "succeeded", "threadId": "t1", "entryId": "echo", "createdAt": "c", "updatedAt": "u",
                "workflowId": "w", "lastCheckpointId": None}
        server = self.fixture(responder=lambda call: json_reply({"runs": [item], "total": 1, "nextOffset": None}))
        answer = self.client(server).runs.list("t1", limit=5, select=["run_id", "thread_id", "status", "created_at"])
        self.assertEqual(urlsplit(server.calls[0]["path"]).path, BASE + "/threads/t1/runs")
        self.assertEqual(answer, [{"run_id": "r1", "thread_id": "t1", "status": "succeeded", "created_at": "c"}])

    def test_list_select_refuses_an_unknown_field(self):
        server = self.server()
        self.refused(lambda: self.client(server).runs.list("t1", select=["nope"]), "select")
        self.assertEqual(server.calls, [])

    # The thread a LangGraph-form call names must be the run's thread (JS: runs-langgraph.ts onThread).
    def other_thread_server(self):
        def responder(call):
            if call["method"] == "GET" and urlsplit(call["path"]).path.endswith("/stream"):
                return sse_reply(end())
            return json_reply(run_record("r1", "succeeded", threadId="t2", output={"answer": 42}))
        return self.fixture(responder=responder)

    def test_thread_runs_calls_refuse_a_run_on_another_thread(self):
        calls = {
            "get": lambda runs: runs.get("t1", "r1"),
            "delete": lambda runs: runs.delete("t1", "r1"),
            "cancel": lambda runs: runs.cancel("t1", "r1"),
            "join": lambda runs: runs.join("t1", "r1"),
            "join_stream": lambda runs: list(runs.join_stream("t1", "r1", reconnect_delay=0, idle_timeout=0.5)),
            "keyword form": lambda runs: runs.get(thread_id="t1", run_id="r1"),
        }
        for name, call in calls.items():
            with self.subTest(call=name):
                server = self.other_thread_server()
                error = self.raised(lambda: call(self.client(server).runs))
                self.assertEqual((error.status, error.code), (404, "run_not_found"))
                self.assertIn("Run r1 is not on thread t1.", str(error))
                self.assertEqual([c["method"] for c in server.calls if c["method"] in ("DELETE", "POST")], [])
                self.assertFalse([c for c in server.calls if c["path"].endswith("/stream")])

    def test_thread_runs_calls_accept_a_run_on_the_named_thread(self):
        server = self.server()
        runs = self.client(server).runs
        self.assertEqual(runs.get("t1", "r1")["run_id"], "r1")
        self.assertEqual(runs.delete("t1", "r1"), {"deleted": "r1"})
        runs.cancel("t1", "r1")
        self.assertEqual(runs.join("t1", "r1"), {"answer": 42})
        self.assertEqual([(c["method"], c["path"]) for c in server.calls],
                         [("GET", BASE + "/runs/r1"), ("GET", BASE + "/runs/r1"), ("DELETE", BASE + "/runs/r1"),
                          ("GET", BASE + "/runs/r1"), ("POST", BASE + "/runs/r1/cancel"), ("GET", BASE + "/runs/r1/join")])

    def test_the_omega_one_id_forms_do_not_check_the_thread(self):
        server = self.other_thread_server()
        runs = self.client(server).runs
        self.assertEqual(runs.get("r1")["id"], "r1")
        runs.delete("r1")
        self.assertEqual(len(server.calls), 2)

    def test_list_with_a_positional_thread_id_returns_a_list_of_langgraph_runs(self):
        item = {"id": "r1", "status": "succeeded", "threadId": "t1", "entryId": "echo", "createdAt": "c", "updatedAt": "u",
                "workflowId": "w", "lastCheckpointId": None, "preset": {"id": "a1"}}
        server = self.fixture(responder=lambda call: json_reply({"runs": [item], "total": 1, "nextOffset": None}))
        runs = self.client(server).runs
        answer = runs.list("t1")
        self.assertIsInstance(answer, list)
        self.assertEqual(answer, [{**item, "run_id": "r1", "thread_id": "t1", "created_at": "c", "updated_at": "u", "assistant_id": "a1"}])
        self.assertIsInstance(runs.list("t1", select=["status"]), list)
        self.assertIsInstance(runs.list("t1", limit=2, status="success"), list)
        self.assertIsInstance(runs.list(thread_id="t1"), dict)
        self.assertIsInstance(runs.list(), dict)

    def test_create_and_get_in_the_langgraph_form_return_langgraph_run_fields(self):
        def responder(call):
            path = urlsplit(call["path"]).path
            if path == BASE + "/presets/a1":
                return json_reply({"id": "a1", "entryId": "echo"})
            run = run_record("r1", "queued", threadId="t1", createdAt="c", updatedAt="u", preset={"id": "a1"})
            return json_reply(run, 202 if call["method"] == "POST" else 200)
        server = self.fixture(responder=responder)
        runs = self.client(server).runs
        for run in (runs.create("t1", "a1", input={}), runs.get("t1", "r1")):
            self.assertEqual((run["run_id"], run["thread_id"], run["assistant_id"], run["created_at"], run["updated_at"]),
                             ("r1", "t1", "a1", "c", "u"))
            self.assertEqual((run["id"], run["threadId"]), ("r1", "t1"))
        omega = runs.create({"entry": "echo", "input": 1}, thread_id="t1")
        self.assertNotIn("run_id", omega)
        self.assertNotIn("run_id", runs.get("r1"))

    # Gap 12: status aliases on list filters
    def test_list_status_aliases(self):
        for alias, status in (("success", "succeeded"), ("error", "failed"), ("pending", "queued")):
            with self.subTest(alias=alias):
                server = self.fixture([json_reply({"runs": []})])
                self.client(server).runs.list("t1", status=alias)
                self.assertEqual(parse_qs(urlsplit(server.calls[0]["path"]).query)["status"], [status])
        server = self.fixture([json_reply({"runs": []})])
        self.client(server).runs.list(status=["success", "running"])
        self.assertEqual(parse_qs(urlsplit(server.calls[0]["path"]).query)["status"], ["succeeded,running"])

    # Gap 13: durability async and keywords with documented semantics
    def test_durability_async_is_sent_as_async(self):
        # The server accepts durability "async" directly (background checkpoints on LangGraph bridge entries, "sync" elsewhere).
        server = self.server()
        self.client(server).runs.create("t1", "agent", input={}, durability="async")
        self.assertEqual(server.calls[1]["body"]["durability"], "async")

    def test_on_completion_is_sent_and_the_ignored_keywords_change_nothing(self):
        server = self.server()
        self.client(server).runs.create(None, "agent", input={}, on_completion="keep", stream_resumable=True,
                                        feedback_keys=["k"], checkpoint_during=True, stream_mode="values", stream_subgraphs=True)
        self.assertEqual(server.calls[1]["body"], {"input": {}, "entry": "agent", "onCompletion": "keep"})

    def test_names_this_server_has_no_use_for_are_refused(self):
        for keyword, value in (("langsmith_tracing", {"project_name": "p"}), ("strict_resume", True), ("version", 2), ("params", {"a": "b"})):
            with self.subTest(keyword=keyword):
                server = self.server()
                runs = self.client(server).runs
                self.refused(lambda: runs.create("t1", "agent", input={}, **{keyword: value}), keyword)
                self.assertEqual(server.calls, [])

    def test_on_completion_values_are_checked(self):
        server = self.server()
        self.refused(lambda: self.client(server).runs.create(None, "agent", input={}, on_completion="drop"), "on_completion")
        self.assertEqual(server.calls, [])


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
