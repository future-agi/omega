"""Assistant, interrupt and remote-tool contracts over deterministic loopback HTTP.

This is protocol simulation, not native-agent acceptance. Execute only on the
assigned cloud rig. --js-oracle requires the built public JavaScript SDK.
"""

import argparse
import importlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import threading
import time
import unittest
from urllib.parse import quote, urlsplit


HERE = Path(__file__).resolve().parent
# Explicit sibling import also works under python -I, without admitting cwd.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Fixture = _helpers.Fixture
Reply = _helpers.Reply
frame = _helpers.frame
json_reply = _helpers.json_reply
sse_reply = _helpers.sse_reply
run_record = _helpers.run_record
canonical_calls = _helpers.canonical_calls
compact = _helpers.compact
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN, ROOT, END = _helpers.BASE_PATH, _helpers.TOKEN, _helpers.ROOT, _helpers.END
JS_ORACLE = "--js-oracle" in sys.argv
DEFAULT_SCHEMA = {
    "type": "object",
    "properties": {"input": {"type": "string", "description": "The message or task for the deployed agent."}},
    "required": ["input"], "additionalProperties": False,
}
ENTRY_ID, ASSISTANT_ID, INTERRUPT_ID = "e /?#é", "p /?#é", "i /?#é"
CREATE_BODY = {"name": "Billing", "description": "Answers billing questions.",
               "config": {"instructions": "Be brief", "metadata": {"team": "a"}}, "default": True}
VERSION_BODY = {"config": {"instructions": "Be precise", "tools": ["lookup"]}, "note": "Updated"}
RESOLVE_BODY = {"decision": "answer", "answer": {"approved": True}, "edits": {"amount": 7}}


class SignalledChunks:
    """Notify only after the fixture has flushed a real response body chunk."""

    def __init__(self, body, sent):
        self.body, self.sent = body, sent

    def __iter__(self):
        yield self.body
        self.sent.set()


class HeartbeatChunks:
    """A bounded real HTTP stream lasting longer than the client's JSON timeout."""

    def __iter__(self):
        tick = threading.Event()
        for _ in range(7):
            yield b": heartbeat\n\n"
            tick.wait(0.1)
        yield END


def tool_responder(*, final=None, stream=None, assistant=None, cancel=None, cancelled=None):
    final = json_reply(run_record(output="authoritative")) if final is None else final
    stream = sse_reply(END) if stream is None else stream
    assistant = {"id": "p1", "entryId": "billing"} if assistant is None else assistant

    def respond(call):
        path, method = urlsplit(call["path"]).path, call["method"]
        if method == "GET" and "/presets/" in path:
            return json_reply(assistant)
        if method == "POST" and path.endswith("/runs"):
            return json_reply(run_record(status="running"), 202)
        if method == "GET" and path.endswith("/runs/r1/stream"):
            return stream
        if method == "GET" and path.endswith("/runs/r1"):
            return final
        if method == "POST" and path.endswith("/runs/r1/cancel"):
            if cancelled is not None:
                cancelled.set()
            return json_reply(run_record(status="cancelled")) if cancel is None else cancel
        return json_reply({"error": {"code": "unexpected_fixture_route"}}, 598)

    return respond


def oracle_responder():
    """Deterministic public-client workflow, deliberately not an agent runtime."""
    runs, streams = {}, {}

    def respond(call):
        path, method = urlsplit(call["path"]).path, call["method"]
        if method == "POST" and path.endswith("/runs"):
            run_id = f"r{len(runs) + 1}"
            body = call["body"]
            runs[run_id] = run_record(run_id, "failed" if body["input"] == "__failed__" else "succeeded",
                output={"received": body["input"], "entry": body.get("entry"), "preset": body.get("preset")},
                steps=[{"status": "failed", "error": "synthetic final failure"}] if body["input"] == "__failed__" else [])
            return json_reply(run_record(run_id, "running"), 202)
        if path.startswith(BASE_PATH + "/studio/v1/runs/"):
            run_id = path.split("/")[5]
            if run_id not in runs:
                return json_reply({"error": {"code": "unexpected_fixture_run"}}, 598)
            if path.endswith("/stream"):
                streams[run_id] = streams.get(run_id, 0) + 1
                value = runs[run_id]["output"]["received"]
                if value == "__loss__":
                    return sse_reply(frame("studio.error", {"error": "synthetic stream loss"}))
                if value == "__resume__" and streams[run_id] == 1:
                    return sse_reply(frame("values", {"not": "the answer"}, "1") + b": heartbeat\n\n")
                return sse_reply(frame("values", {"not": "the answer"}, "2") +
                    frame("studio.end", {"kind": "studio.end", "runId": run_id, "status": runs[run_id]["status"]}))
            if method == "GET":
                return json_reply(runs[run_id])
        if method == "GET" and path == BASE_PATH + "/studio/v1/presets/" + quote(ASSISTANT_ID, safe=""):
            return json_reply({"id": ASSISTANT_ID, "entryId": "billing", "activeVersion": 2})
        return json_reply({"ok": True})

    return respond


class ClientToolContracts(_helpers.RemoteClientTests):
    def resource(self, client, name, methods):
        resource = getattr(client, name, None)
        self.assertIsNotNone(resource, f"client.{name} must be implemented")
        for method in methods:
            self.assertTrue(callable(getattr(resource, method, None)), f"client.{name}.{method} must be callable")
        return resource

    def assistants(self, client):
        return self.resource(client, "assistants", ("list", "get", "create", "create_version", "activate", "diff", "set_default", "delete"))

    def interrupts(self, client):
        return self.resource(client, "interrupts", ("list", "get", "resolve"))

    def factory(self):
        factory = getattr(importlib.import_module("omega_client"), "as_tool", None)
        self.assertTrue(callable(factory), "omega_client.as_tool must be implemented and publicly callable")
        return factory

    def tool(self, client, **options):
        result = self.factory()(client, **{"name": "support", "description": "Answers support questions.", **options})
        self.assertTrue(callable(result), "as_tool must return a callable tool")
        self.assertTrue(callable(getattr(result, "execute", None)), "tool.execute must be callable")
        for attr in ("name", "description", "input_schema", "annotations"):
            self.assertTrue(hasattr(result, attr), f"tool.{attr} must be public")
        return result

    def start_worker(self, operation):
        done, outcome = threading.Event(), {}

        def work():
            try:
                outcome["value"] = operation()
            except BaseException as error:
                outcome["error"] = error
            finally:
                done.set()

        thread = threading.Thread(target=work, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 1)
        return done, outcome

    def worker_result(self, done, outcome, timeout=2):
        self.assertTrue(done.wait(timeout), "The tool operation did not settle within its bound")
        if "error" in outcome:
            raise outcome["error"]
        return outcome["value"]

    def aborted(self, done, outcome):
        # Less than the configured 0.5s transport timeout: caller stop must race
        # transport work, not merely wait for that work to time out.
        self.assertTrue(done.wait(0.4), "Caller stop must settle before the transport timeout")
        self.assertIn("error", outcome)
        error = outcome["error"]
        self.assertIsInstance(error, self.error_type)
        self.assertEqual(error.code, "aborted")
        self.masked(error)
        return error

    def run_wire(self, server, *, cancelled=False, streams=1):
        expected = [("POST", "/studio/v1/runs")] + [("GET", "/studio/v1/runs/r1/stream")] * streams
        expected += [("GET", "/studio/v1/runs/r1")]
        if cancelled:
            expected.append(("POST", "/studio/v1/runs/r1/cancel"))
        self.wire(server, expected)
        self.assertEqual(server.calls[0]["headers"].get("prefer"), "respond-async")
        if cancelled:
            self.assertEqual(server.calls[-1]["body"], {})

    def test_assistants_all_routes_bodies_and_escaped_identifiers(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        assistants = self.assistants(self.client(server))
        results = [assistants.list(ENTRY_ID), assistants.get(ASSISTANT_ID),
                   assistants.create(ENTRY_ID, CREATE_BODY), assistants.create_version(ASSISTANT_ID, VERSION_BODY),
                   assistants.activate(ASSISTANT_ID, 2), assistants.diff(ASSISTANT_ID, 0, 2),
                   assistants.set_default(ENTRY_ID, ASSISTANT_ID), assistants.set_default(ENTRY_ID, None),
                   assistants.delete(ASSISTANT_ID)]
        entry, preset = quote(ENTRY_ID, safe=""), quote(ASSISTANT_ID, safe="")
        self.assertEqual(results, [{"ok": True}] * 9)
        self.wire(server, [("GET", f"/studio/v1/entries/{entry}/presets"),
            ("GET", f"/studio/v1/presets/{preset}"), ("POST", f"/studio/v1/entries/{entry}/presets"),
            ("POST", f"/studio/v1/presets/{preset}/versions"), ("POST", f"/studio/v1/presets/{preset}/activate"),
            ("GET", f"/studio/v1/presets/{preset}/diff?from=0&to=2"),
            ("POST", f"/studio/v1/entries/{entry}/presets/default"), ("GET", f"/studio/v1/entries/{entry}/presets"),
            ("POST", f"/studio/v1/entries/{entry}/presets/default"), ("GET", f"/studio/v1/entries/{entry}/presets"),
            ("DELETE", f"/studio/v1/presets/{preset}")])
        self.assertEqual([call["body"] for call in server.calls], [None, None, CREATE_BODY, VERSION_BODY,
            {"version": 2}, None, {"presetId": ASSISTANT_ID}, None, {"presetId": None}, None, None])
        self.assertFalse(server.calls[-1]["has_body"], "Assistant deletion must send no body, not JSON null or {}")
        for call in server.calls:
            self.assertEqual(call["headers"].get("accept"), "application/json")
            self.assertNotIn("prefer", call["headers"])
            self.assertNotIn("idempotency-key", call["headers"])
            if call["has_body"]:
                self.assertEqual(call["headers"].get("content-type"), "application/json")

    def test_interrupt_filters_routes_background_and_idempotency_headers(self):
        server = self.fixture(responder=lambda _call: json_reply({"ok": True}))
        interrupts = self.interrupts(self.client(server))
        results = [interrupts.list(), interrupts.list(status="all", run_id="r /é", thread_id="t /é"),
                   interrupts.list(status=None, run_id=None, thread_id=None), interrupts.get(INTERRUPT_ID),
                   interrupts.resolve(INTERRUPT_ID, RESOLVE_BODY),
                   interrupts.resolve(INTERRUPT_ID, {"decision": "reject", "reason": "not now"},
                                      background=True, idempotency_key="resolve-key")]
        self.assertEqual(results, [{"ok": True}] * 6)
        calls = canonical_calls(server.calls)
        path = BASE_PATH + "/studio/v1/interrupts"
        escaped = quote(INTERRUPT_ID, safe="")
        self.assertEqual([(c["method"], c["path"]) for c in calls], [("GET", path)] * 3 +
            [("GET", path + "/" + escaped), ("POST", path + "/" + escaped + "/resolve")] +
            [("POST", path + "/" + escaped + "/resolve")])
        self.assertEqual([c["query"] for c in calls], [{}, {"status": ["all"], "runId": ["r /é"], "threadId": ["t /é"]}, {}, {}, {}, {}])
        self.assertEqual([c["body"] for c in calls], [None] * 4 + [RESOLVE_BODY, {"decision": "reject", "reason": "not now"}])
        self.assertEqual([c["headers"]["prefer"] for c in calls], [None] * 5 + ["respond-async"])
        self.assertEqual([c["headers"]["idempotency-key"] for c in calls], [None] * 5 + ["resolve-key"])
        self.assertTrue(all(c["headers"]["authorization"] == "Bearer " + TOKEN for c in calls))
        self.assertTrue(all(c["headers"]["cookie"] is None for c in calls))

    def test_assistant_and_interrupt_mutations_never_retry(self):
        operations = {
            "create": lambda a, i: a.create("echo", CREATE_BODY),
            "version": lambda a, i: a.create_version("p1", VERSION_BODY),
            "activate": lambda a, i: a.activate("p1", 2),
            "default": lambda a, i: a.set_default("echo", None),
            "delete": lambda a, i: a.delete("p1"),
            "resolve": lambda a, i: i.resolve("i1", RESOLVE_BODY, background=True, idempotency_key="once"),
        }
        for name, operation in operations.items():
            for failure in ("http", "disconnect", "truncated"):
                with self.subTest(operation=name, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply({"ok": True})])
                    client = self.client(server)
                    assistants, interrupts = self.assistants(client), self.interrupts(client)
                    error = self.error(lambda: operation(assistants, interrupts),
                        "http_503" if failure == "http" else "network_error", 503 if failure == "http" else None)
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)

    def test_resource_refusals_keep_typed_details_and_mask_credentials(self):
        server = self.fixture([json_reply({"error": {"code": "preset_not_found", "message": "missing " + TOKEN,
            "details": {"presetId": "gone", "echo": TOKEN}}}, 404),
            json_reply({"error": {"code": "interrupt_already_resolved", "message": "already answered",
                                  "details": {"interruptId": "i1"}}}, 409)])
        client = self.client(server)
        assistants, interrupts = self.assistants(client), self.interrupts(client)
        first = self.error(lambda: assistants.get("gone"), "preset_not_found", 404)
        self.masked(first)
        self.assertEqual(first.details, {"presetId": "gone", "echo": "[redacted]"})
        second = self.error(lambda: interrupts.resolve("i1", RESOLVE_BODY), "interrupt_already_resolved", 409)
        self.assertEqual(second.details, {"interruptId": "i1"})
        self.assertEqual(len(server.calls), 2)

    def test_tool_metadata_is_exact_and_construction_is_lazy(self):
        server = self.fixture()
        client = self.client(server)
        tool = self.tool(client, assistant="p1")
        self.assertEqual((tool.name, tool.description), ("support", "Answers support questions."))
        self.assertEqual(tool.input_schema, DEFAULT_SCHEMA)
        self.assertEqual(tool.annotations, {"openWorld": True})
        override = self.tool(client, annotations={"openWorld": False, "readOnly": True})
        self.assertEqual(override.annotations, {"openWorld": False, "readOnly": True})
        self.assertEqual(server.calls, [])

    def test_tool_uses_authoritative_output_not_stream_frames_and_closes_stream(self):
        server = self.fixture(responder=tool_responder(stream=sse_reply(
            frame("values", {"output": "wrong"}, "1") + END + frame("values", {"late": True}), stall=True)))
        tool = self.tool(self.client(server), entry="echo")
        self.assertEqual(tool.execute({"input": "hello"}), "authoritative")
        self.run_wire(server)
        self.assertEqual(server.calls[0]["body"], {"input": "hello", "entry": "echo"})
        self.assertEqual(server.calls[1]["headers"].get("accept"), "text/event-stream")
        self.assertTrue(server.peer_closed.wait(1), "The ended stream must be closed")

    def test_tool_callable_and_execute_are_equivalent(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server))
        self.assertEqual(tool({"input": "hello"}, run_id="caller", call_id="call"),
                         tool.execute({"input": "hello"}, run_id="caller", call_id="call"))
        calls = canonical_calls(server.calls)
        self.assertEqual(calls[:3], calls[3:])
        self.assertEqual(calls[0]["headers"]["idempotency-key"], "support:caller:call")

    def test_tool_default_input_missing_null_and_falsey_values(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server))
        args = [{}, {"input": None}, {"input": ""}, {"input": 0}, {"input": False}]
        for value in args:
            tool.execute(value)
        self.assertEqual([c["body"] for c in server.calls if c["method"] == "POST"],
                         [{"input": value} for value in (None, None, "", 0, False)])

    def test_custom_schema_without_mapper_strips_call_id_without_mutating_args(self):
        server = self.fixture(responder=tool_responder())
        schema = {"type": "object", "properties": {"order": {"type": "number"}}, "required": ["order"]}
        tool = self.tool(self.client(server), input_schema=schema)
        args = {"order": 7, "callId": "call_1"}
        tool.execute(args, run_id="parent")
        self.assertEqual(args, {"order": 7, "callId": "call_1"})
        self.assertEqual(tool.input_schema, schema)
        self.assertEqual(server.calls[0]["body"], {"input": {"order": 7}})
        self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "support:parent:call_1")

    def test_mappers_receive_stripped_args_and_full_final_run(self):
        seen_inputs, seen_outputs = [], []
        final = run_record(output="refund sent", steps=[], metadata={"receipt": 7})
        server = self.fixture(responder=tool_responder(final=json_reply(final)))

        def to_input(args):
            seen_inputs.append(args)
            return {"question": f"refund {args['order']}"}

        def to_output(run):
            seen_outputs.append(run)
            return {"runId": run["id"], "said": run["output"]}

        tool = self.tool(self.client(server), entry="billing", assistant={"id": "p/1", "version": 2},
                         thread_id="t /é", input_schema={"type": "object"}, to_input=to_input, to_output=to_output)
        self.assertEqual(tool.execute({"order": 7, "callId": "c"}, run_id="parent"), {"runId": "r1", "said": "refund sent"})
        self.assertEqual(seen_inputs, [{"order": 7}])
        self.assertEqual(seen_outputs, [final])
        self.assertEqual(server.calls[0]["path"], BASE_PATH + "/studio/v1/threads/t%20%2F%C3%A9/runs")
        self.assertEqual(server.calls[0]["body"], {"input": {"question": "refund 7"}, "entry": "billing", "preset": {"id": "p/1", "version": 2}})
        self.assertFalse(any("/presets/" in c["path"] for c in server.calls), "An explicit entry skips assistant lookup")

    def test_assistant_entry_lookup_is_cached_and_string_becomes_preset(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server), assistant="p/1")
        self.assertEqual(server.calls, [])
        self.assertEqual(tool.execute({"input": "one"}), "authoritative")
        self.assertEqual(tool.execute({"input": "two"}), "authoritative")
        self.wire(server, [("GET", "/studio/v1/presets/p%2F1")] +
            [("POST", "/studio/v1/runs"), ("GET", "/studio/v1/runs/r1/stream"), ("GET", "/studio/v1/runs/r1")] * 2)
        self.assertEqual([c["body"] for c in server.calls if c["method"] == "POST"],
            [{"input": value, "entry": "billing", "preset": {"id": "p/1"}} for value in ("one", "two")])

    def test_pinned_assistant_version_survives_entry_lookup(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server), assistant={"id": "p1", "version": 2})
        tool.execute({"input": "hi"})
        self.assertEqual(server.calls[1]["body"], {"input": "hi", "entry": "billing", "preset": {"id": "p1", "version": 2}})

    def test_failed_assistant_lookup_retries_only_on_next_execution(self):
        lookups = []
        normal = tool_responder()

        def respond(call):
            if "/presets/" in call["path"]:
                lookups.append(call)
                if len(lookups) == 1:
                    return json_reply({"error": {"code": "storage_unavailable", "message": "lookup refused"}}, 503)
            return normal(call)

        server = self.fixture(responder=respond)
        tool = self.tool(self.client(server), assistant="p1")
        self.error(lambda: tool.execute({"input": "hi"}), "storage_unavailable", 503)
        self.assertEqual(len(server.calls), 1)
        self.assertEqual(tool.execute({"input": "hi"}), "authoritative")
        self.assertEqual(tool.execute({"input": "hi again"}), "authoritative")
        self.assertEqual(len(lookups), 2)

    def test_concurrent_assistant_lookup_is_coalesced(self):
        lookup_seen, ready = threading.Event(), threading.Barrier(3)
        normal = tool_responder()

        def respond(call):
            if "/presets/" in call["path"]:
                lookup_seen.set()
                reply = json_reply({"id": "p1", "entryId": "billing"})
                reply.stall_before_headers = True
                return reply
            return normal(call)

        server = self.fixture(responder=respond)
        tool = self.tool(self.client(server), assistant="p1")

        def execute():
            ready.wait(2)
            return tool.execute({"input": "hi"})

        first, second = self.start_worker(execute), self.start_worker(execute)
        self.addCleanup(server.stop.set)
        ready.wait(2)
        self.assertTrue(lookup_seen.wait(1))
        self.assertFalse(first[0].is_set())
        self.assertFalse(second[0].is_set())
        server.stop.set()
        self.assertEqual(self.worker_result(*first), "authoritative")
        self.assertEqual(self.worker_result(*second), "authoritative")
        self.assertEqual(sum("/presets/" in c["path"] for c in server.calls), 1)
        self.assertEqual(sum(c["method"] == "POST" for c in server.calls), 2)

    def test_call_keys_use_js_quoting_scope_and_explicit_override(self):
        server = self.fixture(responder=tool_responder())
        name, parent, call = "tool !'()*:/é", "parent /:é", "call !'()*:/é"
        tool = self.tool(self.client(server), name=name, input_schema={"type": "object"})
        args = {"order": 7, "callId": call}
        tool.execute(args, run_id=parent)
        tool.execute(args, run_id=parent, call_id=None)
        tool.execute(args, run_id=parent + "2")
        tool.execute(args, run_id=parent, call_id="override")
        enc = lambda value: quote(value, safe="~()*!.'-")
        base = ":".join(map(enc, (name, parent, call)))
        posts = [c for c in server.calls if c["method"] == "POST"]
        self.assertEqual([c["headers"].get("idempotency-key") for c in posts], [base, base,
            ":".join(map(enc, (name, parent + "2", call))), ":".join(map(enc, (name, parent, "override")))])
        self.assertTrue(all(c["body"] == {"input": {"order": 7}} for c in posts))
        self.assertEqual(args, {"order": 7, "callId": call})

    def test_finite_numeric_call_ids_match_javascript_spelling(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server))
        for value in (1, 1.0, 0, -0.0, -2, 1.25):
            tool.execute({"input": "hi", "callId": value}, run_id="parent")
        self.assertEqual([c["headers"].get("idempotency-key") for c in server.calls if c["method"] == "POST"],
            ["support:parent:" + value for value in ("1", "1", "0", "0", "-2", "1.25")])

    def test_numeric_call_ids_match_javascript_decimal_exponent_boundaries(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server))
        values = (1e-7, 1e-6, 1e-5, 1e20, 1e21, 1e22, 1.0000000000000001e18, -1e-6, -1e21, 5e-324)
        for value in values:
            tool.execute({"input": "hi"}, run_id="parent", call_id=value)
        expected = ("1e-7", "0.000001", "0.00001", "100000000000000000000", "1e+21", "1e+22",
                    "1000000000000000100", "-0.000001", "-1e+21", "5e-324")
        self.assertEqual([c["headers"].get("idempotency-key") for c in server.calls if c["method"] == "POST"],
                         ["support:parent:" + quote(value, safe="~()*!.'-") for value in expected])

    def test_invalid_missing_or_overlong_call_ids_omit_key_and_are_stripped(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server), input_schema={"type": "object"})
        for value in (None, "", True, False, {}, [], float("nan"), float("inf"), "x" * 256):
            tool.execute({"order": 7, "callId": value}, run_id="parent")
        for parent in (None, "", False, 1, "x" * 256):
            tool.execute({"order": 7, "callId": "c"}, run_id=parent)
        tool.execute({"order": 7}, run_id="parent")
        # A bad explicit id must not fall back to a valid args.callId.
        tool.execute({"order": 7, "callId": "valid"}, run_id="parent", call_id=False)
        posts = [c for c in server.calls if c["method"] == "POST"]
        self.assertEqual(len(posts), 16)
        self.assertTrue(all("idempotency-key" not in c["headers"] for c in posts))
        self.assertTrue(all(c["body"] == {"input": {"order": 7}} for c in posts))

    def test_call_key_length_boundary_is_255_visible_characters(self):
        server = self.fixture(responder=tool_responder())
        tool = self.tool(self.client(server), name="n")
        tool.execute({"input": "hi"}, run_id="r", call_id="x" * 251)
        tool.execute({"input": "hi"}, run_id="r", call_id="x" * 252)
        posts = [c for c in server.calls if c["method"] == "POST"]
        self.assertEqual(posts[0]["headers"].get("idempotency-key"), "n:r:" + "x" * 251)
        self.assertNotIn("idempotency-key", posts[1]["headers"])

    def test_invalid_tool_options_fail_typed_without_requests(self):
        server = self.fixture()
        client, factory = self.client(server), self.factory()
        cases = [{"name": value} for value in (None, "", "  ", 7)]
        cases += [{"description": value} for value in (None, "", "  ", 7)]
        cases += [{"entry": 7}, {"thread_id": 7}, {"assistant": 7}, {"assistant": {}},
                  {"input_schema": []}, {"to_input": 7}, {"to_output": 7}, {"annotations": []}]
        for options in cases:
            with self.subTest(options=options):
                self.error(lambda: factory(client, **{"name": "support", "description": "Support.", **options}), "invalid_options")
        for invalid_client in (None, {}, object()):
            with self.subTest(client_type=type(invalid_client).__name__):
                self.error(lambda: factory(invalid_client, name="support", description="Support."), "invalid_options")
        self.assertEqual(server.calls, [])

    def test_tool_start_failures_never_retry_or_open_stream(self):
        for failure, code, status in ((json_reply({}, 503), "http_503", 503),
                                     (Reply(disconnect=True), "network_error", None),
                                     (Reply(200, b'{"id":', declared_length=100), "network_error", None)):
            with self.subTest(code=code, truncated=failure.declared_length):
                server = self.fixture([failure, json_reply(run_record())])
                tool = self.tool(self.client(server))
                self.error(lambda: tool.execute({"input": "hi"}, run_id="parent", call_id="once"), code, status)
                self.wire(server, [("POST", "/studio/v1/runs")])
                self.assertEqual(server.calls[0]["headers"].get("idempotency-key"), "support:parent:once")

    def test_tool_resumes_stream_without_creating_another_run(self):
        server = self.fixture([json_reply(run_record(status="running"), 202),
            sse_reply(frame("values", {"wrong": 1}, "1") + b": heartbeat\n\n"),
            sse_reply(frame("values", {"wrong": 2}, "2") + END), json_reply(run_record(output="final"))])
        self.assertEqual(self.tool(self.client(server)).execute({"input": "hi"}), "final")
        self.run_wire(server, streams=2)
        self.assertEqual([c["headers"].get("last-event-id") for c in server.calls], [None, None, "1", None])

    def test_tool_consumes_heartbeats_instead_of_waiting_on_join(self):
        server = self.fixture(responder=tool_responder(stream=sse_reply(chunks=HeartbeatChunks(), stall=True)))
        self.assertEqual(self.tool(self.client(server)).execute({"input": "hi"}), "authoritative")
        self.run_wire(server)
        self.assertTrue(server.peer_closed.wait(1))

    def test_all_non_success_statuses_raise_with_run_id_and_status(self):
        for status in ("failed", "waiting", "paused", "cancelled", "interrupted", "queued", "running"):
            with self.subTest(status=status):
                server = self.fixture(responder=tool_responder(final=json_reply(run_record(status=status))))
                tool = self.tool(self.client(server))
                error = self.error(lambda: tool.execute({"input": "hi"}), "run_not_succeeded")
                self.assertEqual(error.details, {"runId": "r1", "status": status})
                self.assertIn(status, str(error))
                if status in ("waiting", "paused"):
                    self.assertIn("interrupts.resolve", str(error))
                self.run_wire(server)

    def test_failed_run_uses_last_failed_step_and_masks_every_token_spelling(self):
        reason = "last failure " + TOKEN + " " + quote(TOKEN, safe="") + " " + json.dumps(TOKEN)[1:-1]
        final = run_record(status="failed", steps=[{"status": "failed", "error": "old failure"},
            {"status": "failed", "error": reason}, {"status": "succeeded", "error": "not a failure"},
            {"status": "failed", "error": ""}])
        server = self.fixture(responder=tool_responder(final=json_reply(final), stream=sse_reply(END, stall=True)))
        tool = self.tool(self.client(server))
        error = self.error(lambda: tool.execute({"input": "hi"}), "run_not_succeeded")
        self.masked(error)
        self.assertIn("last failure", str(error))
        self.assertNotIn("old failure", str(error))
        self.assertNotIn("not a failure", str(error))
        self.assertTrue(server.peer_closed.wait(1))

    def test_lost_stream_reconciles_success_and_applies_output_mapper(self):
        server = self.fixture(responder=tool_responder(stream=sse_reply(
            frame("studio.error", {"error": "lost " + TOKEN}), stall=True)))
        tool = self.tool(self.client(server), to_output=lambda run: {"runId": run["id"], "said": run["output"]})
        self.assertEqual(tool.execute({"input": "hi"}), {"runId": "r1", "said": "authoritative"})
        self.run_wire(server)
        self.assertTrue(server.peer_closed.wait(1))

    def test_lost_stream_reconciles_settled_failure_without_cancelling(self):
        for status in ("failed", "waiting", "paused", "interrupted", "cancelled"):
            with self.subTest(status=status):
                server = self.fixture(responder=tool_responder(stream=sse_reply(frame("studio.error", {"error": "lost"})),
                    final=json_reply(run_record(status=status, steps=[{"status": "failed", "error": "last failure"}]))))
                tool = self.tool(self.client(server))
                error = self.error(lambda: tool.execute({"input": "hi"}), "run_not_succeeded")
                self.assertEqual(error.details, {"runId": "r1", "status": status})
                if status == "failed":
                    self.assertIn("last failure", str(error))
                self.run_wire(server)

    def test_lost_stream_running_run_is_cancelled_and_original_redirect_preserved(self):
        cancelled = threading.Event()
        target = self.fixture()
        server = self.fixture(responder=tool_responder(stream=Reply(307, headers={"Location": target.url + "/never"}),
            final=json_reply(run_record(status="running")), cancelled=cancelled))
        tool = self.tool(self.client(server))
        error = self.error(lambda: tool.execute({"input": "hi"}), "redirect_refused", 307)
        self.assertEqual(error.details, {"runId": "r1"})
        self.assertIn("new call", str(error))
        self.assertTrue(cancelled.wait(1))
        self.run_wire(server, cancelled=True)
        self.assertEqual(target.calls, [])

    def test_lost_stream_queued_run_preserves_refusal_details_and_masks(self):
        cancelled = threading.Event()
        refusal = json_reply({"error": {"code": "run_not_found", "message": "lost " + TOKEN,
            "details": {"hint": "h", "echo": TOKEN}}}, 404)
        server = self.fixture(responder=tool_responder(stream=refusal, final=json_reply(run_record(status="queued")), cancelled=cancelled))
        tool = self.tool(self.client(server))
        error = self.error(lambda: tool.execute({"input": "hi"}), "run_not_found", 404)
        self.assertEqual(error.details, {"hint": "h", "echo": "[redacted]", "runId": "r1"})
        self.masked(error)
        self.assertTrue(cancelled.wait(1))
        self.run_wire(server, cancelled=True)

    def test_failed_or_malformed_reconciliation_cancels_once_and_keeps_stream_error(self):
        finals = [json_reply({}, 503), Reply(disconnect=True), Reply(200, b"not-json"),
                  json_reply(None), json_reply([]), json_reply({}), json_reply({"status": 7})]
        for index, final in enumerate(finals):
            with self.subTest(final=index):
                cancelled = threading.Event()
                server = self.fixture(responder=tool_responder(stream=json_reply({}, 502), final=final, cancelled=cancelled))
                tool = self.tool(self.client(server))
                error = self.error(lambda: tool.execute({"input": "hi"}), "http_502", 502)
                self.assertEqual(error.details, {"runId": "r1"})
                self.assertTrue(cancelled.wait(1))
                self.run_wire(server, cancelled=True)

    def test_reconciliation_read_has_its_own_short_bound(self):
        read_seen, cancelled = threading.Event(), threading.Event()
        final = Reply(body=b"{", headers={"Content-Type": "application/json"}, stall=True,
                      chunks=SignalledChunks(b"{", read_seen))
        server = self.fixture(responder=tool_responder(stream=json_reply({}, 502), final=final, cancelled=cancelled))
        tool = self.tool(self.client(server))
        done, outcome = self.start_worker(lambda: tool.execute({"input": "hi"}))
        self.assertTrue(read_seen.wait(1))
        self.assertTrue(done.wait(1.25), "Reconciliation must respect the client's 0.5s timeout, not an unbounded read")
        self.assertIn("error", outcome)
        error = outcome["error"]
        self.assertIsInstance(error, self.error_type)
        self.assertEqual((error.code, error.status, error.details), ("http_502", 502, {"runId": "r1"}))
        self.assertTrue(cancelled.wait(1))
        self.run_wire(server, cancelled=True)
        self.assertTrue(server.peer_closed.wait(1), "The expired read must close its response")

    def test_failed_cancellation_is_not_retried_or_substituted_for_stream_error(self):
        cancelled = threading.Event()
        server = self.fixture(responder=tool_responder(stream=json_reply({}, 502), final=json_reply(run_record(status="running")),
            cancel=json_reply({"error": {"code": "cancel_refused"}}, 503), cancelled=cancelled))
        tool = self.tool(self.client(server))
        error = self.error(lambda: tool.execute({"input": "hi"}), "http_502", 502)
        self.assertEqual(error.details, {"runId": "r1"})
        self.assertTrue(cancelled.wait(1))
        self.run_wire(server, cancelled=True)

    def test_already_cancelled_call_makes_no_request_even_for_assistant_lookup(self):
        server = self.fixture()
        event = threading.Event()
        event.set()
        tool = self.tool(self.client(server), assistant="p1")
        self.masked(self.error(lambda: tool.execute({"input": "hi"}, cancel_event=event), "aborted"))
        self.assertEqual(server.calls, [])

    def test_cancellation_during_start_returns_early_then_cancels_late_run_once(self):
        start_seen, cancelled, event = threading.Event(), threading.Event(), threading.Event()
        normal = tool_responder(cancelled=cancelled)

        def respond(call):
            if call["method"] == "POST" and call["path"].endswith("/runs"):
                start_seen.set()
                reply = json_reply(run_record(status="running"), 202)
                reply.stall_before_headers = True
                return reply
            return normal(call)

        server = self.fixture(responder=respond)
        tool = self.tool(self.client(server))
        done, outcome = self.start_worker(lambda: tool.execute({"input": "hi"}, cancel_event=event))
        self.addCleanup(server.stop.set)
        self.addCleanup(event.set)
        self.assertTrue(start_seen.wait(1))
        event.set()
        self.aborted(done, outcome)
        self.assertFalse(cancelled.is_set(), "There is no run id until the held POST answers")
        server.stop.set()
        self.assertTrue(cancelled.wait(1), "The late POST must still be read, then its run cancelled")
        self.wire(server, [("POST", "/studio/v1/runs"), ("POST", "/studio/v1/runs/r1/cancel")])
        self.assertEqual(server.calls[-1]["body"], {})

    def test_clearing_event_after_abort_still_cancels_late_run_once(self):
        start_seen, cancelled, event = threading.Event(), threading.Event(), threading.Event()
        normal = tool_responder(cancelled=cancelled)
        def respond(call):
            if call["method"] == "POST" and call["path"].endswith("/runs"):
                start_seen.set()
                reply = json_reply(run_record(status="running"), 202)
                reply.stall_before_headers = True
                return reply
            return normal(call)
        server = self.fixture(responder=respond)
        tool = self.tool(self.client(server))
        done, outcome = self.start_worker(lambda: tool.execute({"input": "hi"}, cancel_event=event))
        self.addCleanup(server.stop.set)
        self.addCleanup(event.set)
        self.assertTrue(start_seen.wait(1))
        event.set()
        self.aborted(done, outcome)
        event.clear()
        server.stop.set()
        self.assertTrue(cancelled.wait(1), "Observed cancellation must remain latched after Event.clear()")
        self.wire(server, [("POST", "/studio/v1/runs"), ("POST", "/studio/v1/runs/r1/cancel")])

    def test_cancellation_during_stream_closes_response_and_cancels_once(self):
        streaming, cancelled, event = threading.Event(), threading.Event(), threading.Event()
        stream = sse_reply(chunks=SignalledChunks(frame("values", {"partial": True}, "1"), streaming), stall=True)
        server = self.fixture(responder=tool_responder(stream=stream, cancelled=cancelled))
        tool = self.tool(self.client(server))
        done, outcome = self.start_worker(lambda: tool.execute({"input": "hi"}, cancel_event=event))
        self.addCleanup(event.set)
        self.assertTrue(streaming.wait(1))
        event.set()
        self.aborted(done, outcome)
        self.assertTrue(cancelled.wait(1))
        self.assertTrue(server.peer_closed.wait(1), "Caller stop must close the stream socket")
        self.wire(server, [("POST", "/studio/v1/runs"), ("GET", "/studio/v1/runs/r1/stream"),
                           ("POST", "/studio/v1/runs/r1/cancel")])
        self.assertEqual(server.calls[-1]["body"], {})

    def test_cancellation_during_lost_stream_read_is_prompt_and_independent(self):
        reading, cancelled, event = threading.Event(), threading.Event(), threading.Event()
        final = Reply(headers={"Content-Type": "application/json"}, chunks=SignalledChunks(b"{", reading), stall=True)
        server = self.fixture(responder=tool_responder(stream=json_reply({}, 502), final=final, cancelled=cancelled))
        tool = self.tool(self.client(server))
        done, outcome = self.start_worker(lambda: tool.execute({"input": "hi"}, cancel_event=event))
        self.addCleanup(event.set)
        self.assertTrue(reading.wait(1))
        event.set()
        self.aborted(done, outcome)
        self.assertTrue(cancelled.wait(1))
        self.run_wire(server, cancelled=True)
        self.assertTrue(server.peer_closed.wait(1))

    def test_cancellation_request_is_bounded_even_when_its_response_stalls(self):
        cancelled = threading.Event()
        server = self.fixture(responder=tool_responder(stream=json_reply({}, 502), final=json_reply(run_record(status="running")),
            cancel=Reply(headers={"Content-Type": "application/json"}, body=b"{", stall=True), cancelled=cancelled))
        tool = self.tool(self.client(server))
        done, outcome = self.start_worker(lambda: tool.execute({"input": "hi"}))
        self.assertTrue(cancelled.wait(1))
        self.assertTrue(done.wait(1), "The tool must not await a stalled cancellation response")
        self.assertIn("error", outcome)
        self.assertIsInstance(outcome["error"], self.error_type)
        self.assertEqual(outcome["error"].code, "http_502")
        # Fixture socket observation itself is bounded at three seconds. A client
        # configured with timeout=0.5 should finish well inside that observation.
        self.assertTrue(server.peer_closed.wait(2), "Cancellation must close its independently bounded request")
        self.run_wire(server, cancelled=True)

    def oracle_workflow(self, client):
        a, i = self.assistants(client), self.interrupts(client)
        output = {"resources": [a.list(ENTRY_ID), a.get(ASSISTANT_ID), a.create(ENTRY_ID, CREATE_BODY),
            a.create_version(ASSISTANT_ID, VERSION_BODY), a.activate(ASSISTANT_ID, 2), a.diff(ASSISTANT_ID, 0, 2),
            a.set_default(ENTRY_ID, ASSISTANT_ID), a.set_default(ENTRY_ID, None), a.delete(ASSISTANT_ID),
            i.list(), i.list(status="all", run_id="r /é", thread_id="t /é"), i.get(INTERRUPT_ID),
            i.resolve(INTERRUPT_ID, RESOLVE_BODY),
            i.resolve(INTERRUPT_ID, RESOLVE_BODY, background=True, idempotency_key="resolve-key")]}
        cached = self.tool(client, assistant=ASSISTANT_ID)
        output["metadata"] = {"name": cached.name, "description": cached.description,
                              "input_schema": cached.input_schema, "annotations": cached.annotations}
        output["answers"] = [cached.execute({"input": "one", "callId": "call_1"}, run_id="parent"),
                             cached.execute({"input": "two", "callId": 1.0}, run_id="parent")]
        mapped = self.tool(client, entry="billing", assistant={"id": ASSISTANT_ID, "version": 2},
            thread_id="t /é", input_schema={"type": "object"},
            to_input=lambda args: {"question": f"refund {args['order']}"},
            to_output=lambda run: {"runId": run["id"], "said": run["output"]},
            annotations={"openWorld": False, "readOnly": True})
        output["mapped_metadata"] = {"input_schema": mapped.input_schema, "annotations": mapped.annotations}
        output["answers"].append(mapped.execute({"order": 7, "callId": "c /é"}, run_id="r /é"))
        plain = self.tool(client, input_schema={"type": "object"})
        output["answers"].append(plain.execute({"order": 8, "callId": "c"}, run_id="parent"))
        bare = self.tool(client)
        output["answers"].append(bare.execute({}))
        for text in ("__resume__", "__loss__"):
            output["answers"].append(bare.execute({"input": text}))
        error = self.error(lambda: bare.execute({"input": "__failed__"}), "run_not_succeeded")
        output["failure"] = {"code": error.code, "status": error.status, "details": error.details}
        output["numeric_answers"] = [bare.execute({"input": "numeric"}, run_id="parent", call_id=value)
            for value in (1e-7, 1e-6, 1e-5, 1e20, 1e21, 1e22, 1.0000000000000001e18, -1e-6, -1e21, 5e-324)]
        return output

    @unittest.skipUnless(JS_ORACLE, "Enable --js-oracle for built public SDK comparison")
    def test_public_javascript_sdk_resource_tool_wire_output_and_metadata_parity(self):
        self.assertTrue((ROOT / "packages/sdk/dist/index.js").is_file(),
                        "--js-oracle requires the built public SDK; build absence is not a skip")
        node = shutil.which("node")
        self.assertIsNotNone(node, "--js-oracle requires Node")
        python_server = self.fixture(responder=oracle_responder())
        output = self.oracle_workflow(self.client(python_server))
        js_server = self.fixture(responder=oracle_responder())
        completed = subprocess.run([node, str(HERE / "public_sdk_oracle_s2.mjs"), js_server.url], cwd=ROOT,
            input=compact({"token": TOKEN}), text=True, capture_output=True, timeout=10,
            env={"PATH": os.defpath, "NO_PROXY": "127.0.0.1", "no_proxy": "127.0.0.1",
                 "OMEGA_OFFLINE": "1", "OMEGA_NO_UPDATE_CHECK": "1", "OMEGA_FI_TRACING": "off"})
        self.assertEqual(completed.returncode, 0, completed.stderr)
        self.assertEqual(json.loads(completed.stdout), output)
        self.assertEqual(canonical_calls(js_server.calls), canonical_calls(python_server.calls))
        self.assertEqual(len(output["answers"]), 7)
        self.assertEqual(output["answers"][0]["received"], "one")


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(ClientToolContracts(name) for name in sorted(ClientToolContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    parser.add_argument("--js-oracle", action="store_true")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "js_oracle_requested": args.js_oracle,
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
