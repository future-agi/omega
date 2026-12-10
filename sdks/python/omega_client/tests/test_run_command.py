"""LangGraph's command= on runs.create, runs.wait and runs.stream over deterministic loopback HTTP.

command={"resume": value} answers the thread's waiting interrupt; a command with update or goto goes in the thread's
run request. Every refusal makes no request. These are protocol simulations, not native-agent or hosted acceptance tests.
"""

import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import typing
import unittest
from collections.abc import Mapping


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
sse_reply = _helpers.sse_reply
frame = _helpers.frame
JsonResult = _helpers.JsonResult
BASE = _helpers.BASE_PATH

THREAD = "t 1/x"
THREAD_RUNS = BASE + "/studio/v1/threads/t%201%2Fx/runs"
LIST = BASE + "/studio/v1/interrupts?status=pending&threadId=t+1%2Fx"
RESUME = {"plan": "pro", "seats": 3, "note": "é /?#"}
RUNNING = {"id": "run 1", "status": "running", "threadId": THREAD, "output": None}
DONE = {"id": "run 1", "status": "succeeded", "threadId": THREAD, "output": {"plan": "pro"}}
END = frame("studio.end", {"kind": "studio.end", "runId": "run 1", "status": "succeeded"})
METHODS = ("create", "wait", "stream")


def pending(interrupt_id):
    return {"id": interrupt_id, "runId": "run 1", "threadId": THREAD, "entryId": "wait-answer", "workflowId": "wait-answer",
            "kind": "wait", "nodeId": "plan", "label": None, "key": "plan-change", "checkpointId": "cp-1", "reason": "Which plan?",
            "input": None, "answerSchema": None, "decisions": ["answer"], "status": "pending",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z", "expiresAt": None, "resolution": None}


def list_of(*interrupts):
    return {"interrupts": list(interrupts), "pending": len(interrupts), "lastEventId": None}


def resolved_with(run, interrupt_id="int 1"):
    return {"interrupt": {**pending(interrupt_id), "status": "resolved"}, "receipt": {"id": "rcpt-1"}, "run": run}


class OnceMapping(Mapping):
    """A Mapping that counts item reads; attribute reads would not reach its keys."""

    def __init__(self, data):
        self._data, self.reads = dict(data), {}

    def __getitem__(self, key):
        self.reads[key] = self.reads.get(key, 0) + 1
        return self._data[key]

    def __iter__(self):
        return iter(self._data)

    def __len__(self):
        return len(self._data)


class RunCommandContracts(_helpers.RemoteClientTests):
    def wire_of(self, server):
        return [(call["method"], call["path"]) for call in server.calls]

    def invoke(self, client, method, body, **options):
        if method == "stream":
            stream = client.runs.stream(body, reconnect_delay=0, idle_timeout=0.5, **options)
            self.addCleanup(stream.close)
            return stream
        return getattr(client.runs, method)(body, **options)

    def invoke_read(self, client, method, body, **options):
        """invoke, then read a stream: it starts its run on the first read, so the resolve requests and their refusals come then."""
        result = self.invoke(client, method, body, **options)
        if method == "stream":
            list(result)
        return result

    def test_command_is_a_keyword_only_option_and_a_public_typed_dict(self):
        module = importlib.import_module("omega_client")
        types = importlib.import_module("omega_client.types")
        self.assertIs(module.Command, types.Command)
        self.assertIn("Command", types.__all__)
        self.assertTrue(typing.is_typeddict(types.Command))
        self.assertEqual(set(typing.get_type_hints(types.Command)), {"goto", "update", "resume"})
        self.assertEqual(types.Command.__required_keys__, frozenset())
        server = self.fixture()
        client = self.client(server)
        for method in METHODS:
            parameter = inspect.signature(getattr(client.runs, method)).parameters["command"]
            self.assertIs(parameter.kind, inspect.Parameter.KEYWORD_ONLY)
            self.assertIsNone(parameter.default)
        self.assertEqual(server.calls, [])

    def test_without_command_every_method_sends_the_same_requests_as_before(self):
        body = {"input": {"q": "hi"}, "metadata": {"a": 1}}
        for method in METHODS:
            for extra in ({}, {"command": None}):
                with self.subTest(method=method, extra=extra):
                    replies = [json_reply(RUNNING if method != "wait" else DONE, 202 if method != "wait" else 200)]
                    if method == "stream":
                        replies.append(sse_reply(END))
                    server = self.fixture(replies)
                    client = self.client(server)
                    result = self.invoke(client, method, body, thread_id=THREAD, idempotency_key="k1", interrupt_before=["plan"], **extra)
                    if method == "stream":
                        list(result)
                    first = server.calls[0]
                    self.assertEqual((first["method"], first["path"]), ("POST", THREAD_RUNS))
                    self.assertEqual(first["body"], {"input": {"q": "hi"}, "metadata": {"a": 1}, "breakpoints": {"before": ["plan"]}})
                    self.assertEqual(first["headers"].get("idempotency-key"), "k1")
                    self.assertEqual(first["headers"].get("prefer"), "respond-early" if method == "wait" else "respond-async")
                    self.assertEqual(len(server.calls), 2 if method == "stream" else 1)

    def test_create_resumes_the_one_waiting_interrupt_with_the_resume_value_as_its_answer(self):
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202)])
        client = self.client(server)
        self.assertEqual(client.runs.create(None, thread_id=THREAD, command={"resume": RESUME}, idempotency_key="k2"), RUNNING)
        self.assertEqual(self.wire_of(server), [("GET", LIST), ("POST", BASE + "/studio/v1/interrupts/int%201/resolve")])
        self.assertFalse(server.calls[0]["has_body"])
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": RESUME})
        self.assertEqual(server.calls[1]["headers"].get("prefer"), "respond-async")
        self.assertEqual(server.calls[1]["headers"].get("idempotency-key"), "k2")

    def test_a_mapping_keyed_by_the_one_waiting_interrupt_id_sends_its_value_as_the_answer(self):
        for method in METHODS:
            with self.subTest(method=method):
                replies = [json_reply(list_of(pending("int 1"))), json_reply(resolved_with(DONE if method == "wait" else RUNNING), 200 if method == "wait" else 202)]
                if method == "stream":
                    replies.append(sse_reply(END))
                server = self.fixture(replies)
                result = self.invoke(self.client(server), method, None, thread_id=THREAD, command={"resume": {"int 1": RESUME}})
                if method == "stream":
                    list(result)
                self.assertEqual(self.wire_of(server)[1], ("POST", BASE + "/studio/v1/interrupts/int%201/resolve"))
                self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": RESUME})

    def test_a_mapping_answer_without_the_waiting_interrupt_id_is_sent_as_it_is(self):
        server = self.fixture([json_reply(list_of(pending("a"))), json_reply(resolved_with(RUNNING), 202)])
        self.client(server).runs.create(None, thread_id=THREAD, command={"resume": {"b": "B"}})
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": {"b": "B"}})

    def test_a_mapping_keyed_by_interrupt_ids_that_do_not_name_the_one_waiting_interrupt_is_refused_after_only_the_list(self):
        for stale in ("run 1:wait:old", "run 1:approval:old", "5c3bbab5020df8238911fef77302b826"):
            with self.subTest(stale=stale):
                server = self.fixture([json_reply(list_of(pending("run 1:wait:a"))), json_reply(resolved_with(RUNNING), 202)])
                error = self.error(lambda: self.client(server).runs.create(None, thread_id=THREAD, command={"resume": {stale: "L2"}}), "invalid_interrupt_batch")
                self.assertIn(stale, str(error))
                self.assertEqual(self.wire_of(server), [("GET", LIST)])

    def test_a_mapping_is_the_answer_unless_every_key_is_an_interrupt_id(self):
        hex_id = "a" * 32
        for value in ({hex_id: "v1", "plain": "v2"}, {"release:wait:notes": "n"}, {"run 1:wait:old": "x", "plain": 1}, {hex_id + "\n": "v"}):
            with self.subTest(value=value):
                server = self.fixture([json_reply(list_of(pending("run 1:wait:a"))), json_reply(resolved_with(RUNNING), 202)])
                self.client(server).runs.create(None, thread_id=THREAD, command={"resume": value})
                self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": value})
        for stale in ({hex_id: "v1", "b" * 32: "v2"}, {"run 1:wait:old": "x", "run 1:approval:older": "y"}):
            with self.subTest(stale=stale):
                server = self.fixture([json_reply(list_of(pending("run 1:wait:a"))), json_reply(resolved_with(RUNNING), 202)])
                self.error(lambda: self.client(server).runs.create(None, thread_id=THREAD, command={"resume": stale}), "invalid_interrupt_batch")
                self.assertEqual(self.wire_of(server), [("GET", LIST)])

    def test_a_native_run_id_prefix_is_read_as_an_interrupt_id(self):
        own, other = "workflow_run_3b1f8c52-6d0e-4a47-9a56-0c9f2d7e1a10", "workflow_run_9e2d4c71-1f3a-4b68-8d05-7a6c3e5f2b21"
        waiting = f"{own}:wait:plan-change"
        item = {**pending(waiting), "runId": own}
        for stale in ({f"{other}:wait:plan-change": "x"}, {f"{other}:approval:older": "x", f"{own}:wait:gone": "y"}):
            with self.subTest(stale=stale):
                server = self.fixture([json_reply(list_of(item)), json_reply(resolved_with(RUNNING), 202)])
                self.error(lambda: self.client(server).runs.create(None, thread_id=THREAD, command={"resume": stale}), "invalid_interrupt_batch")
                self.assertEqual(self.wire_of(server), [("GET", LIST)])
        server = self.fixture([json_reply(list_of(item)), json_reply(resolved_with(RUNNING), 202)])
        self.client(server).runs.create(None, thread_id=THREAD, command={"resume": {waiting: "team"}})
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": "team"})

    def test_a_hyphenated_or_digit_first_prefix_is_not_an_interrupt_id(self):
        uuid = "9e2d4c71-1f3a-4b68-8d05-7a6c3e5f2b21"
        for value in ({f"workflow-run-{uuid}:wait:k": "x"}, {f"1run_{uuid}:wait:k": "x"}, {f"Run Id_{uuid}:wait:k": "x"}):
            with self.subTest(value=value):
                server = self.fixture([json_reply(list_of(pending("run 1:wait:a"))), json_reply(resolved_with(RUNNING), 202)])
                self.client(server).runs.create(None, thread_id=THREAD, command={"resume": value})
                self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": value})

    def test_a_mapping_keyed_by_the_one_waiting_interrupt_id_and_other_keys_is_refused_after_only_the_list(self):
        # The caller saw a and b waiting; b was answered before the list was read.
        for method in METHODS:
            with self.subTest(method=method):
                server = self.fixture([json_reply(list_of(pending("a"))), json_reply(resolved_with(RUNNING), 202), sse_reply(END)])
                client = self.client(server)
                error = self.error(lambda: self.invoke_read(client, method, None, thread_id=THREAD, command={"resume": {"a": "A", "b": "B"}}), "invalid_request")
                self.assertIn("1 waiting interrupt (a)", str(error))
                self.assertIn("b", str(error))
                self.assertEqual(self.wire_of(server), [("GET", LIST)])

    def test_an_empty_body_or_input_none_is_accepted_next_to_command(self):
        for body in (None, {}, {"input": None}):
            with self.subTest(body=body):
                server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202)])
                self.assertEqual(self.client(server).runs.create(body, thread_id=THREAD, command={"resume": 1}), RUNNING)
                self.assertEqual(len(server.calls), 2)

    def test_wait_resolves_without_respond_async_and_joins_only_a_run_that_still_runs(self):
        for resolved, joined in ((DONE, False), (RUNNING, True)):
            with self.subTest(status=resolved["status"]):
                server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(resolved)), json_reply(DONE)])
                client = self.client(server)
                self.assertEqual(client.runs.wait({}, thread_id=THREAD, command={"resume": 0}), DONE)
                self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": 0})
                self.assertIsNone(server.calls[1]["headers"].get("prefer"))
                expected = [("GET", LIST), ("POST", BASE + "/studio/v1/interrupts/int%201/resolve")]
                self.assertEqual(self.wire_of(server), expected + ([("GET", BASE + "/studio/v1/runs/run%201/join")] if joined else []))

    def test_stream_resolves_in_the_background_and_streams_the_resumed_run(self):
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202), sse_reply(END)])
        client = self.client(server)
        stream = self.invoke(client, "stream", None, thread_id=THREAD, command={"resume": RESUME}, stream_mode="values")
        self.assertEqual(self.wire_of(server), [])
        self.assertEqual([part["event"] for part in stream], ["studio.end"])
        self.assertEqual(stream.run, RUNNING)
        self.assertEqual(self.wire_of(server), [("GET", LIST), ("POST", BASE + "/studio/v1/interrupts/int%201/resolve"),
                                             ("GET", BASE + "/studio/v1/runs/run%201/stream?streamMode=values")])
        self.assertEqual(server.calls[1]["headers"].get("prefer"), "respond-async")

    def test_no_waiting_interrupt_is_a_clear_error_after_only_the_list(self):
        for method in METHODS:
            with self.subTest(method=method):
                server = self.fixture([json_reply(list_of())])
                client = self.client(server)
                error = self.error(lambda: self.invoke_read(client, method, None, thread_id=THREAD, command={"resume": 1}), "no_waiting_interrupt")
                self.assertIn("this thread has no waiting interrupt to resume", str(error))
                self.assertEqual(self.wire_of(server), [("GET", LIST)])

    def test_a_retry_after_the_answer_finds_no_waiting_interrupt_and_points_at_the_runs(self):
        # A command resume is not deduplicated: the list carries no key, so a retry reads the thread as it is now.
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202), json_reply(list_of())])
        client = self.client(server)
        self.assertEqual(client.runs.create(None, thread_id=THREAD, idempotency_key="k9", command={"resume": "pro"}), RUNNING)
        error = self.error(lambda: client.runs.create(None, thread_id=THREAD, idempotency_key="k9", command={"resume": "pro"}), "no_waiting_interrupt")
        self.assertIn("runs.list(thread_id=", str(error))
        self.assertEqual(self.wire_of(server), [("GET", LIST), ("POST", BASE + "/studio/v1/interrupts/int%201/resolve"), ("GET", LIST)])
        self.assertEqual([call["headers"].get("idempotency-key") for call in server.calls], [None, "k9", None])

    def test_several_waiting_interrupts_are_answered_at_once_from_a_mapping_keyed_by_id(self):
        for method in METHODS:
            with self.subTest(method=method):
                replies = [json_reply(list_of(pending("a 1"), pending("b"))),
                           json_reply({"receipts": [{"id": "r1"}, {"id": "r2"}]}, 200 if method == "wait" else 202),
                           json_reply(DONE if method == "wait" else RUNNING)]
                if method == "stream":
                    replies.append(sse_reply(END))
                server = self.fixture(replies)
                client = self.client(server)
                result = self.invoke(client, method, None, thread_id=THREAD, idempotency_key="k3",
                                     command={"resume": {"b": "second", "a 1": {"first": True}}})
                if method == "stream":
                    list(result)
                    self.assertEqual(result.run, RUNNING)
                else:
                    self.assertEqual(result, DONE if method == "wait" else RUNNING)
                expected = [("GET", LIST), ("POST", BASE + "/studio/v1/interrupts/resolve"), ("GET", BASE + "/studio/v1/runs/run%201")]
                if method == "stream":
                    expected.append(("GET", BASE + "/studio/v1/runs/run%201/stream"))
                self.assertEqual(self.wire_of(server), expected)
                self.assertEqual(server.calls[1]["body"], {"resolutions": [
                    {"interruptId": "a 1", "decision": "answer", "answer": {"first": True}},
                    {"interruptId": "b", "decision": "answer", "answer": "second"}]})
                self.assertEqual(server.calls[1]["headers"].get("idempotency-key"), "k3")
                self.assertEqual(server.calls[1]["headers"].get("prefer"), None if method == "wait" else "respond-async")

    def test_several_waiting_interrupts_refuse_any_other_resume_naming_the_count(self):
        for resume in ("yes", {}, [1, 2]):
            with self.subTest(resume=resume):
                server = self.fixture([json_reply(list_of(pending("a"), pending("b")))])
                client = self.client(server)
                error = self.error(lambda: client.runs.create(None, thread_id=THREAD, command={"resume": resume}), "invalid_request")
                self.assertIn("2 waiting interrupts", str(error))
                self.assertEqual(len(server.calls), 1)

    def test_several_waiting_interrupts_refuse_a_mapping_naming_an_id_that_does_not_wait_after_only_the_list(self):
        for resume in ({"a": 1, "b": 2, "c": 3}, {"a": 1, "c": 2}):
            with self.subTest(resume=resume):
                server = self.fixture([json_reply(list_of(pending("a"), pending("b")))])
                client = self.client(server)
                error = self.error(lambda: client.runs.create(None, thread_id=THREAD, command={"resume": resume}), "invalid_interrupt_batch")
                self.assertIn("c", str(error))
                self.assertEqual(len(server.calls), 1)

    def test_one_of_two_waiting_interrupts_answered_by_its_id_leaves_the_other_waiting(self):
        server = self.fixture([json_reply(list_of(pending("a"), pending("b"))), json_reply({"receipts": []}, 202), json_reply(RUNNING)])
        client = self.client(server)
        self.assertEqual(client.runs.create(None, thread_id=THREAD, command={"resume": {"a": "first"}}), RUNNING)
        self.assertEqual(server.calls[1]["body"], {"resolutions": [{"interruptId": "a", "decision": "answer", "answer": "first"}]})

    def test_every_waiting_interrupt_is_answered_in_the_lists_order(self):
        server = self.fixture([json_reply(list_of(pending("a"), pending("b"))), json_reply({"receipts": []}, 202), json_reply(RUNNING)])
        client = self.client(server)
        client.runs.create(None, thread_id=THREAD, command={"resume": {"b": "second", "a": "first"}})
        self.assertEqual(server.calls[1]["body"], {"resolutions": [
            {"interruptId": "a", "decision": "answer", "answer": "first"}, {"interruptId": "b", "decision": "answer", "answer": "second"}]})

    def test_some_of_the_waiting_interrupts_can_be_answered_and_the_rest_keep_waiting(self):
        server = self.fixture([json_reply(list_of(pending("a"), pending("b"))), json_reply({"receipts": []}, 202), json_reply(RUNNING)])
        client = self.client(server)
        self.assertEqual(client.runs.create(None, thread_id=THREAD, command={"resume": {"b": "second"}}), RUNNING)
        self.assertEqual(server.calls[1]["body"], {"resolutions": [{"interruptId": "b", "decision": "answer", "answer": "second"}]})

    def test_a_bridged_rows_langgraph_id_is_a_key_in_the_waiting_order(self):
        rows = list_of({**pending("a"), "key": "langgraph:id:lg-a"}, {**pending("b"), "key": "langgraph:id:lg-b"})
        resume = OnceMapping({"b": "second", "lg-a": "first"})
        server = self.fixture([json_reply(rows), json_reply({"receipts": []}, 202), json_reply(RUNNING)])
        client = self.client(server)
        client.runs.create(None, thread_id=THREAD, command={"resume": resume})
        self.assertEqual(server.calls[1]["body"], {"resolutions": [
            {"interruptId": "a", "decision": "answer", "answer": "first"}, {"interruptId": "b", "decision": "answer", "answer": "second"}]})
        self.assertEqual(resume.reads, {"b": 1, "lg-a": 1})

    def test_a_listed_id_and_its_langgraph_id_together_are_refused_and_an_id_naming_no_waiting_interrupt_is_refused_before_any_resolve(self):
        rows = list_of({**pending("a"), "key": "langgraph:id:lg-a"}, pending("b"))
        server = self.fixture([json_reply(rows)])
        client = self.client(server)
        self.error(lambda: client.runs.create(None, thread_id=THREAD, command={"resume": {"a": 1, "lg-a": 2}}), "invalid_request")
        self.assertEqual(len(server.calls), 1)
        server = self.fixture([json_reply(rows)])
        client = self.client(server)
        error = self.error(lambda: client.runs.create(None, thread_id=THREAD, command={"resume": {"nope": "secret", "b": 1}}), "invalid_interrupt_batch")
        self.assertNotIn("secret", str(error))
        self.assertEqual(len(server.calls), 1)

    def test_a_list_without_an_interrupts_array_is_an_invalid_response(self):
        server = self.fixture([json_reply({"pending": 0})])
        client = self.client(server)
        self.error(lambda: client.runs.create(None, thread_id=THREAD, command={"resume": 1}), "invalid_response")
        self.assertEqual(len(server.calls), 1)

    def test_a_resolve_refusal_keeps_status_code_and_details_without_retrying(self):
        details = {"field": "answer"}
        server = self.fixture([json_reply(list_of(pending("int 1"))),
                               json_reply({"error": {"code": "invalid_answer", "message": "No.", "details": details}}, 422),
                               json_reply(DONE)])
        client = self.client(server)
        error = self.error(lambda: client.runs.wait(None, thread_id=THREAD, command={"resume": 1}), "invalid_answer", 422)
        self.assertEqual(error.details, details)
        self.masked(error)
        self.assertEqual(len(server.calls), 2)

    def test_refusals_make_no_request(self):
        cases = [
            ({"resume": None, "update": {"a": 1}}, {}, "command.resume is None"),
            ({"resume": None}, {}, "command.resume is None"),
            ({"resume": 1, "update": None}, {}, "command.update is None"),
            ({"resume": 1, "goto": None}, {}, "command.goto is None"),
            ({"goto": "late", "update": None}, {}, "command.update is None"),
            ({"update": "a"}, {}, "command.update is a mapping"),
            ({"update": []}, {}, "changes nothing"),
            ({"update": {}}, {}, "changes nothing"),
            ({"resume": 1, "update": [("a", 1, 2)]}, {}, "two items each"),
            ({"resume": 1, "update": ["a", 1]}, {}, "two items each"),
            ({"resume": 1, "update": [("", 1)]}, {}, "non-empty string"),
            ({"resume": 1, "update": [(1, 1)]}, {}, "non-empty string"),
            ({"goto": []}, {}, "command.goto is a node name"),
            ({"goto": " "}, {}, "command.goto is a node name"),
            ({"goto": {"node": "x"}}, {}, "command.goto is a node name"),
            ({"goto": [{"node": "x", "input": 1, "extra": 2}]}, {}, "command.goto is a node name"),
            ({"update": {"a": 1}}, {"thread_id": None}, "thread id"),
            ({"resume": 1, "graph": "__parent__"}, {}, "Command.PARENT"),
            ({"resume": 1, "later": True, "other": 2}, {}, "later, other"),
            ({"resume": 1, 7: True}, {}, "7"),
            ({}, {}, "command needs resume"),
            ({"resume": 1}, {"thread_id": None}, "thread id"),
            ({"resume": 1}, {"thread_id": ""}, "thread id"),
        ]
        for command, options, words in cases:
            for method in METHODS:
                with self.subTest(command=command, options=options, method=method):
                    server = self.fixture()
                    client = self.client(server)
                    kwargs = {"thread_id": THREAD, **options}
                    error = self.error(lambda: self.invoke(client, method, None, command=command, **kwargs), "invalid_request")
                    self.assertIn(words, str(error))
                    self.masked(error)
                    self.assertEqual(server.calls, [])

    def test_command_must_be_a_mapping(self):
        class Command:
            resume = 1
        for command in ("resume", 1, [("resume", 1)], Command(), True):
            with self.subTest(command=command):
                server = self.fixture()
                error = self.error(lambda: self.client(server).runs.create(None, thread_id=THREAD, command=command), "invalid_request")
                self.assertIn("command is a mapping", str(error))
                self.assertEqual(server.calls, [])

    def test_command_with_input_or_other_run_fields_is_refused_before_any_request(self):
        cases = [
            ({"input": {"q": 1}}, {}, "input or command, not both"),
            ({"input": 0}, {}, "input or command, not both"),
            ({"metadata": {"a": 1}, "entry": "x"}, {}, "metadata, entry"),
            ([1], {}, "run body is a JSON object"),
            (None, {"interrupt_before": ["plan"], "multitask_strategy": "enqueue"}, "multitask_strategy, interrupt_before"),
            (None, {"webhook": "https://example.com/h"}, "webhook"),
            (None, {"after_seconds": 5}, "after_seconds"),
            (None, {"after_seconds": 0}, "after_seconds"),
        ]
        for body, options, words in cases:
            for method in METHODS:
                with self.subTest(body=body, options=options, method=method):
                    server = self.fixture()
                    client = self.client(server)
                    error = self.error(lambda: self.invoke(client, method, body, thread_id=THREAD, command={"resume": 1}, **options), "invalid_request")
                    self.assertIn(words, str(error))
                    self.assertEqual(server.calls, [])

    def test_stream_refuses_its_own_options_before_any_request(self):
        # The answer cannot be taken back: a bad stream option is refused before the list, the resolve or a run starts.
        for options in ({"idle_timeout": 0}, {"max_reconnects": -1}, {"reconect_delay": 0}, {"stream_mode": 5}):
            for command in ({"resume": 1}, None):
                with self.subTest(options=options, command=command):
                    server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202), json_reply(RUNNING, 202)])
                    client = self.client(server)
                    with self.assertRaises((TypeError, self.error_type)):
                        client.runs.stream(None if command else {"input": 1}, thread_id=THREAD, command=command, **options)
                    self.assertEqual(server.calls, [])

    def test_mapping_command_and_resume_items_are_read_once_without_attribute_reads(self):
        command = OnceMapping({"resume": "first"})
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202)])
        self.client(server).runs.create(None, thread_id=THREAD, command=command)
        self.assertEqual(command.reads, {"resume": 1})
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": "first"})
        resume = OnceMapping({"a": "A", "b": "B"})
        server = self.fixture([json_reply(list_of(pending("a"), pending("b"))), json_reply({"receipts": []}, 202), json_reply(RUNNING)])
        self.client(server).runs.create(None, thread_id=THREAD, command={"resume": resume})
        self.assertEqual(resume.reads, {"a": 1, "b": 1})
        self.assertEqual([item["answer"] for item in server.calls[1]["body"]["resolutions"]], ["A", "B"])

    def test_async_facade_forwards_command_and_refuses_before_any_request(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(DONE))])
        client = self.client(server)
        self.assertEqual(asyncio.run(aio.AsyncClient(client).runs.wait(None, thread_id=THREAD, command={"resume": 2})), DONE)
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": 2})
        server = self.fixture()
        client = self.client(server)
        self.error(lambda: asyncio.run(aio.AsyncClient(client).runs.create(None, thread_id=THREAD, command={"goto": []})), "invalid_request")
        self.assertEqual(server.calls, [])
        server = self.fixture([json_reply(RUNNING, 202)])
        client = self.client(server)
        asyncio.run(aio.AsyncClient(client).runs.create(None, thread_id=THREAD, command={"goto": "x"}))
        self.assertEqual(server.calls[0]["body"], {"command": {"goto": "x"}})

    def test_update_and_goto_go_in_the_thread_run_request_with_sends(self):
        goto = ["late", {"node": "side", "input": {"topic": "cats"}}]
        for method in METHODS:
            with self.subTest(method=method):
                replies = [json_reply(DONE if method == "wait" else RUNNING, 200 if method == "wait" else 202)]
                if method == "stream":
                    replies.append(sse_reply(END))
                server = self.fixture(replies)
                client = self.client(server)
                result = self.invoke(client, method, {"input": None}, thread_id=THREAD, idempotency_key="k9",
                                     command={"resume": RESUME, "update": {"plan": "pro"}, "goto": goto})
                if method == "stream":
                    list(result)
                else:
                    self.assertEqual(result, DONE if method == "wait" else RUNNING)
                first = server.calls[0]
                self.assertEqual((first["method"], first["path"]), ("POST", THREAD_RUNS))
                self.assertEqual(first["body"], {"command": {"resume": RESUME, "update": {"plan": "pro"}, "goto": goto}})
                self.assertEqual(first["headers"].get("idempotency-key"), "k9")
                self.assertEqual(first["headers"].get("prefer"), None if method == "wait" else "respond-async")
                self.assertEqual(len(server.calls), 2 if method == "stream" else 1)

    def test_update_or_goto_alone_a_langgraph_send_and_update_pairs(self):
        class Send:
            def __init__(self, node, arg):
                self.node, self.arg = node, arg
        for command, sent in (
            ({"update": {"plan": "pro"}}, {"update": {"plan": "pro"}}),
            ({"goto": Send("side", {"topic": "dogs"})}, {"goto": {"node": "side", "input": {"topic": "dogs"}}}),
            ({"update": [("plan", "pro"), ["note", "n"]]}, {"update": [["plan", "pro"], ["note", "n"]]}),
            ({"resume": 1, "update": (("plan", "pro"),), "goto": "late"}, {"resume": 1, "update": [["plan", "pro"]], "goto": "late"}),
            ({"goto": (Send("side", None), "late")}, {"goto": [{"node": "side", "input": None}, "late"]}),
            # A channel named twice is LangGraph's own form for a reducer channel: sent as given, the server decides.
            ({"resume": 1, "update": [("items", ["a"]), ("items", ["b"])]}, {"resume": 1, "update": [["items", ["a"]], ["items", ["b"]]]}),
        ):
            with self.subTest(command=command):
                server = self.fixture([json_reply(RUNNING, 202)])
                self.client(server).runs.create(None, thread_id=THREAD, command=command)
                self.assertEqual(self.wire_of(server), [("POST", THREAD_RUNS)])
                self.assertEqual(server.calls[0]["body"], {"command": sent})

    def test_an_empty_update_beside_a_resume_or_a_goto_is_sent_as_given_a_no_op_as_in_langgraph(self):
        for command in ({"resume": 1, "update": []}, {"resume": 1, "update": {}}, {"goto": "late", "update": []},
                        {"goto": "late", "update": {}}, {"resume": 1, "update": (), "goto": "late"}):
            with self.subTest(command=command):
                server = self.fixture([json_reply(RUNNING, 202)])
                self.client(server).runs.create(None, thread_id=THREAD, command=command)
                self.assertEqual(self.wire_of(server), [("POST", THREAD_RUNS)])
                sent = dict(command)
                sent["update"] = {} if sent["update"] == {} else []
                self.assertEqual(server.calls[0]["body"], {"command": sent})

    def test_command_none_starts_an_ordinary_run_as_langgraph_reads_no_command(self):
        for method in METHODS:
            with self.subTest(method=method):
                replies = [json_reply(RUNNING if method != "wait" else DONE, 202 if method != "wait" else 200)]
                if method == "stream":
                    replies.append(sse_reply(END))
                server = self.fixture(replies)
                self.invoke_read(self.client(server), method, {"input": {"q": "hi"}}, thread_id=THREAD, command=None)
                self.assertEqual(self.wire_of(server)[0], ("POST", THREAD_RUNS))
                self.assertEqual(server.calls[0]["body"], {"input": {"q": "hi"}})

    def test_a_native_goto_refusal_keeps_the_server_status_code_and_details(self):
        details = {"field": "command.goto", "nodeId": "late"}
        message = 'command.goto names "late", a node this workflow does not have'
        server = self.fixture([json_reply({"error": {"code": "invalid_run", "message": message, "details": details}}, 409)])
        error = self.error(lambda: self.client(server).runs.wait(None, thread_id=THREAD, command={"resume": "yes", "goto": "late"}), "invalid_run", 409)
        self.assertEqual(error.details, details)
        self.assertIn("does not have", str(error))
        self.assertEqual(len(server.calls), 1)

    def test_goto_alone_keeps_the_retryable_invalid_run_for_a_run_outside_the_authorized_set(self):
        details = {"threadId": THREAD, "retryable": True}
        message = "The waiting run changed while the command was authorized; send the command again"
        server = self.fixture([json_reply({"error": {"code": "invalid_run", "message": message, "details": details}}, 409)])
        error = self.error(lambda: self.client(server).runs.create(None, thread_id=THREAD, command={"goto": "late"}), "invalid_run", 409)
        self.assertEqual(error.details, details)
        self.assertEqual(server.calls[0]["body"], {"command": {"goto": "late"}})
        self.assertEqual(len(server.calls), 1)


def new_suite():
    # Do not run inherited contracts a second time under discovery or script invocation.
    return unittest.TestSuite(RunCommandContracts(name) for name in sorted(RunCommandContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, help="Absolute JSON report path")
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
