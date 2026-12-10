"""Thread state and history aliases over deterministic loopback HTTP.

These contracts simulate the shipped Studio routes; they do not run an agent,
model or external API. The async facade must preserve the same behavior.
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


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult

THREAD_ID = "t 1/a"
THREAD_PATH = _helpers.BASE_PATH + "/studio/v1/threads/t%201%2Fa"
STATE = {
    "threadId": THREAD_ID, "runId": "r/1",
    "state": {
        "runId": "r/1", "threadId": THREAD_ID, "status": "paused", "checkpointId": "cp/2",
        "phase": "after_superstep", "superstep": 2, "values": {"messages": ["Hello"], "count": 2},
        "next": ["answer"], "completed": ["start"], "output": None,
    },
}
HISTORY = {
    "order": "newest_first",
    "items": [{
        "runId": "r/1", "threadId": THREAD_ID,
        "checkpoint": {
            "id": "cp/2", "phase": "after_superstep", "superstep": 2,
            "createdAt": "2026-11-01T00:00:00.000Z", "completedNodeIds": ["start"],
            "scheduledNodeIds": ["start"], "matchedEdgeIds": [], "nextNodeIds": ["answer"],
            "state": {"messages": ["Hello"], "count": 2},
        },
    }],
    "before": "cp 2/a+?",
}


def history_states(page):
    """LangGraph's get_history answer for a one-item page of this file: a list of ThreadState built from the checkpoint."""
    item = page["items"][0]
    checkpoint = item["checkpoint"]
    return [{"values": checkpoint["state"], "next": checkpoint["nextNodeIds"], "tasks": [], "interrupts": [], "created_at": checkpoint["createdAt"],
             "checkpoint": {"thread_id": item["threadId"], "checkpoint_ns": "", "checkpoint_id": checkpoint["id"], "checkpoint_map": {}},
             "parent_checkpoint": None, "metadata": {}}]


def langgraph_state(base, thread_id, values, next_nodes, checkpoint_id):
    """The server's state envelope with the LangGraph keys get_state adds beside it, each spelled out."""
    checkpoint = None if checkpoint_id is None else {"thread_id": thread_id, "checkpoint_ns": "", "checkpoint_id": checkpoint_id, "checkpoint_map": {}}
    return {**base, "values": values, "next": next_nodes, "checkpoint": checkpoint, "parent_checkpoint": None,
            "created_at": None, "metadata": {}, "tasks": [], "interrupts": []}


STATE_WITH_LANGGRAPH_KEYS = langgraph_state(STATE, THREAD_ID, STATE["state"]["values"], STATE["state"]["next"], STATE["state"]["checkpointId"])


class ThreadNameContracts(_helpers.RemoteClientTests):
    def assert_read(self, call, path, client):
        self.assertEqual((call["method"], call["path"], call["has_body"]), ("GET", path, False))
        headers = call["headers"]
        self.assertEqual(headers.get("authorization"), "Bearer " + client._token)
        self.assertEqual(headers.get("accept"), "application/json")
        for field in ("content-type", "idempotency-key", "prefer", "cookie"):
            self.assertNotIn(field, headers)
        self.assertNotIn(client._token, call["path"])

    def test_supported_arguments_and_results_have_the_existing_types(self):
        server = self.fixture()
        threads = self.client(server).threads
        state = inspect.signature(threads.get_state).parameters
        history = inspect.signature(threads.get_history).parameters
        self.assertIs(state["thread_id"].default, inspect.Parameter.empty)
        self.assertIs(history["thread_id"].default, inspect.Parameter.empty)
        for field in ("limit", "before"):
            self.assertIs(history[field].kind, inspect.Parameter.KEYWORD_ONLY)
            self.assertIsNone(history[field].default)
        types = importlib.import_module("omega_client.types")
        self.assertEqual(typing.get_type_hints(type(threads).get_state)["return"], types.ThreadState)
        self.assertEqual(typing.get_type_hints(type(threads).get_history)["return"], typing.List[types.ThreadHistoryState])
        self.assertIn("ThreadState", types.__all__)
        self.assertIn("HistoryPage", types.__all__)
        self.assertEqual(server.calls, [])

    def test_get_state_sends_exactly_state_and_returns_the_whole_state_envelope(self):
        server = self.fixture(responder=lambda call: json_reply(STATE))
        client = self.client(server)
        self.assertEqual(client.threads.get_state(THREAD_ID), STATE_WITH_LANGGRAPH_KEYS)
        self.assertEqual(len(server.calls), 1)
        self.assertEqual(client.threads.state(THREAD_ID), STATE)
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_read(call, THREAD_PATH + "/state", client)

    def test_get_state_keeps_nulls_before_the_first_run(self):
        answer = {"threadId": THREAD_ID, "runId": None, "state": None}
        server = self.fixture([json_reply(answer)])
        self.assertEqual(self.client(server).threads.get_state(THREAD_ID), langgraph_state(answer, THREAD_ID, {}, [], None))
        self.assertEqual(len(server.calls), 1)

    def test_get_history_sends_exactly_history_and_keeps_the_page_and_cursor(self):
        server = self.fixture(responder=lambda call: json_reply(HISTORY))
        client = self.client(server)
        page = {"limit": 3, "before": "cp 2/a+?"}
        self.assertEqual(client.threads.get_history(THREAD_ID, **page), history_states(HISTORY))
        # A non-null cursor never triggers an automatic fetch of another page.
        self.assertEqual(len(server.calls), 1)
        self.assertEqual(client.threads.history(THREAD_ID, **page), HISTORY)
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_read(call, THREAD_PATH + "/history?limit=3&before=cp+2%2Fa%2B%3F", client)
        self.assertEqual(page, {"limit": 3, "before": "cp 2/a+?"})

    def test_get_history_omits_none_and_leaves_defaults_to_the_server(self):
        answer = {"order": "newest_first", "items": [], "before": None}
        server = self.fixture(responder=lambda call: json_reply(answer))
        client = self.client(server)
        cases = [({}, ""), ({"limit": None, "before": None}, ""),
                 ({"limit": 1}, "?limit=1"), ({"before": "cp/1"}, "?before=cp%2F1")]
        for page, _query in cases:
            self.assertEqual(client.threads.get_history(THREAD_ID, **page), answer["items"])
        self.assertEqual(len(server.calls), len(cases))
        for call, (_page, query) in zip(server.calls, cases):
            self.assert_read(call, THREAD_PATH + "/history" + query, client)

    def test_get_state_refuses_unsupported_keywords_and_extra_positionals_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(STATE))
        threads = self.client(server).threads
        # The checkpoint and checkpoint_id are positional as in langgraph-sdk; a third positional, or an option it lacks, is refused.
        cases = [
            ((), {"subgraphs": "yes"}, ValueError), ((), {"subgraphs": None}, ValueError),
            (("marker-checkpoint", "cp", True), {}, TypeError), ((), {"limit": 1}, TypeError),
            (({"checkpoint_id": "marker-checkpoint"}, "other-checkpoint"), {}, ValueError), ((None, True), {}, ValueError),
        ]
        for args, options, expected in cases:
            with self.subTest(args=args, options=options):
                with self.assertRaises(expected) as caught:
                    threads.get_state(THREAD_ID, *args, **options)
                self.assertNotIn("marker-checkpoint", str(caught.exception))
                self.assertEqual(server.calls, [])

    def test_get_history_refuses_unsupported_arguments_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(HISTORY))
        threads = self.client(server).threads
        cases = [
            ((), {"checkpoint_id": "marker-checkpoint"}), ((), {"subgraphs": False}),
            ((), {"offset": 0}), (({"metadata": {}},), {}), ((2, "cp/1"), {}),
        ]
        for args, options in cases:
            with self.subTest(args=args, options=options):
                with self.assertRaises(ValueError) as caught:
                    threads.get_history(THREAD_ID, *args, **options)
                self.assertRegex(str(caught.exception), "limit.*before.*metadata.*checkpoint")
                self.assertNotRegex(str(caught.exception), "marker|filter-value")
                self.assertEqual(server.calls, [])

    def test_get_history_sends_a_metadata_filter_as_one_json_query_value(self):
        server = self.fixture(responder=lambda call: json_reply(HISTORY))
        client = self.client(server)
        metadata = {"run_id": "r1", "step": 0}
        self.assertEqual(client.threads.get_history(THREAD_ID, metadata=metadata), history_states(HISTORY))
        client.threads.get_history(THREAD_ID, limit=3, before="cp 2", metadata={})
        self.assertEqual(metadata, {"run_id": "r1", "step": 0})
        self.assertEqual(len(server.calls), 2)
        self.assert_read(server.calls[0], THREAD_PATH + "/history?metadata=%7B%22run_id%22%3A%22r1%22,%22step%22%3A0%7D", client)
        self.assert_read(server.calls[1], THREAD_PATH + "/history?limit=3&before=cp+2&metadata=%7B%7D", client)

    def test_get_history_sends_a_checkpoint_id_from_a_string_or_a_dict(self):
        server = self.fixture(responder=lambda call: json_reply(HISTORY))
        client = self.client(server)
        client.threads.get_history(THREAD_ID, checkpoint="cp/1")
        client.threads.get_history(THREAD_ID, checkpoint={"checkpoint_id": "cp/1"})
        client.threads.get_history(THREAD_ID, limit=2, checkpoint={"checkpoint_ns": "", "checkpoint_id": "cp/1"})
        self.assertEqual(len(server.calls), 3)
        for call, query in zip(server.calls, ("?checkpoint=cp%2F1", "?checkpoint=cp%2F1", "?limit=2&checkpoint=cp%2F1")):
            self.assert_read(call, THREAD_PATH + "/history" + query, client)

    def test_get_history_keyword_signature_matches_langgraph(self):
        server = self.fixture()
        history = inspect.signature(self.client(server).threads.get_history).parameters
        for field in ("limit", "before", "metadata", "checkpoint"):
            self.assertIs(history[field].kind, inspect.Parameter.KEYWORD_ONLY)
            self.assertIsNone(history[field].default)

    def test_get_history_checks_metadata_and_checkpoint_before_dispatch(self):
        server = self.fixture(responder=lambda call: json_reply(HISTORY))
        threads = self.client(server).threads
        cases = [
            ({"metadata": ["marker"]}, TypeError), ({"metadata": "marker"}, TypeError),
            ({"metadata": {"marker": object()}}, TypeError), ({"metadata": {"marker": float("nan")}}, ValueError),
            ({"metadata": {1: "marker", None: "b"}}, TypeError), ({"metadata": {1: "a", "1": "marker"}}, TypeError),
            ({"metadata": {"marker": ("a", "b")}}, TypeError), ({"metadata": {"marker": {2: "x"}}}, TypeError),
            ({"metadata": {"marker": [[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]]}}, TypeError),
            ({"checkpoint": 42}, TypeError), ({"checkpoint": ""}, ValueError), ({"checkpoint": "  "}, ValueError),
            ({"checkpoint": {}}, ValueError), ({"checkpoint": {"checkpoint_id": 7}}, ValueError),
            ({"checkpoint": {"checkpoint_id": "marker", "checkpoint_ns": "  "}}, ValueError),
            ({"checkpoint": {"checkpoint_id": "marker", "checkpoint_map": {}}}, ValueError),
            ({"before": "cp/1", "checkpoint": "marker"}, ValueError),
        ]
        for options, expected in cases:
            with self.subTest(options=repr(options)):
                with self.assertRaises(expected) as caught:
                    threads.get_history(THREAD_ID, **options)
                self.assertNotIn("marker", str(caught.exception))
                self.assertEqual(server.calls, [])

    def test_get_history_leaves_page_value_validation_to_the_server_as_history_does(self):
        answer = {"error": {"code": "invalid_request", "message": "Invalid page.", "details": {"field": "limit"}}}
        server = self.fixture(responder=lambda call: json_reply(answer, 400))
        client = self.client(server)
        for method in (client.threads.get_history, client.threads.history):
            error = self.error(lambda: method(THREAD_ID, limit=0), "invalid_request", 400)
            self.assertEqual(error.details, {"field": "limit"})
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assert_read(call, THREAD_PATH + "/history?limit=0", client)

    def test_server_refusals_keep_status_code_and_details_without_retries(self):
        for name in ("get_state", "get_history"):
            with self.subTest(name=name):
                answer = {"error": {"code": "not_found", "message": "No thread has this id.",
                                    "details": {"resource": "thread"}}}
                server = self.fixture([json_reply(answer, 404)])
                method = getattr(self.client(server).threads, name)
                error = self.error(lambda: method(THREAD_ID), "not_found", 404)
                self.assertEqual(str(error), "No thread has this id.")
                self.assertEqual(error.details, {"resource": "thread"})
                self.assertEqual(len(server.calls), 1)

    def test_503_disconnects_and_truncated_bodies_are_not_retried(self):
        for name in ("get_state", "get_history"):
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(name=name, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(STATE)])
                    method = getattr(self.client(server).threads, name)
                    self.error(lambda: method(THREAD_ID), "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)

    def test_async_facade_preserves_alias_requests_results_and_local_refusals(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture([json_reply(STATE), json_reply(HISTORY), json_reply(HISTORY)])
        client = self.client(server)
        threads = aio.AsyncClient(client).threads

        async def read_and_refuse():
            self.assertEqual(await threads.get_state(THREAD_ID), STATE_WITH_LANGGRAPH_KEYS)
            self.assertEqual(await threads.get_history(THREAD_ID, limit=2, before="cp/1"), history_states(HISTORY))
            self.assertEqual(await threads.get_history(THREAD_ID, metadata={"step": 0}, checkpoint={"checkpoint_id": "cp/1"}), history_states(HISTORY))
            for operation in (
                lambda: threads.get_state(THREAD_ID, checkpoint={"checkpoint_id": "cp/1"}, checkpoint_id="cp/2"),
                lambda: threads.get_state(THREAD_ID, subgraphs="yes"),
                lambda: threads.get_history(THREAD_ID, before="cp/1", checkpoint="cp/2"),
            ):
                with self.assertRaises(ValueError):
                    await operation()

        asyncio.run(read_and_refuse())
        self.assertEqual(len(server.calls), 3)
        self.assert_read(server.calls[0], THREAD_PATH + "/state", client)
        self.assert_read(server.calls[1], THREAD_PATH + "/history?limit=2&before=cp%2F1", client)
        self.assert_read(server.calls[2], THREAD_PATH + "/history?metadata=%7B%22step%22%3A0%7D&checkpoint=cp%2F1", client)


def new_suite():
    # Do not run the inherited original contracts again under discovery or direct execution.
    return unittest.TestSuite(ThreadNameContracts(name) for name in sorted(ThreadNameContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases)
                         for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
