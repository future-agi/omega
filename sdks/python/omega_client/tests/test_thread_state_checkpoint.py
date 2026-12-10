"""Thread checkpoint reads using deterministic loopback HTTP, not a live agent."""
import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import threading
import unittest

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_checkpoint_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
ID = "cp /+?&#,é"
PATH = _helpers.BASE_PATH + "/studio/v1/threads/t%201%2Fa/state"
QUERY = "?checkpointId=cp+%2F%2B%3F%26%23%2C%C3%A9"
STATE = {"threadId": "t 1/a", "runId": "old-run", "state": {
    "runId": "old-run", "threadId": "t 1/a", "checkpointId": ID, "status": "paused",
    "values": {"count": 1}, "next": ["answer"], "output": None}}


def langgraph_state(base, thread_id, values, next_nodes, checkpoint_id):
    """The server's state envelope with the LangGraph keys get_state adds beside it, each spelled out."""
    checkpoint = None if checkpoint_id is None else {"thread_id": thread_id, "checkpoint_ns": "", "checkpoint_id": checkpoint_id, "checkpoint_map": {}}
    return {**base, "values": values, "next": next_nodes, "checkpoint": checkpoint, "parent_checkpoint": None,
            "created_at": None, "metadata": {}, "tasks": [], "interrupts": []}


STATE_WITH_LANGGRAPH_KEYS = langgraph_state(STATE, "t 1/a", {"count": 1}, ["answer"], ID)


class ThreadCheckpointContracts(_helpers.RemoteClientTests):
    def test_checkpoint_query_is_exact_for_both_methods(self):
        server = self.fixture(responder=lambda call: json_reply(STATE))
        client = self.client(server)
        for method in (client.threads.get_state, client.threads.state):
            self.assertEqual(method("t 1/a", checkpoint_id=ID), STATE if method == client.threads.state else STATE_WITH_LANGGRAPH_KEYS)
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            self.assertEqual((call["method"], call["path"], call["has_body"]), ("GET", PATH + QUERY, False))
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
            self.assertEqual(call["headers"].get("accept"), "application/json")
            self.assertNotIn("content-type", call["headers"])

    def test_a_str_enum_checkpoint_id_is_sent_as_its_plain_value(self):
        from enum import Enum
        class Checkpoint(str, Enum):
            DRAFT = ID
        server = self.fixture(responder=lambda call: json_reply(STATE))
        client = self.client(server)
        client.threads.state("t 1/a", checkpoint_id=Checkpoint.DRAFT)
        client.threads.get_state("t 1/a", checkpoint_id=Checkpoint.DRAFT)
        client.threads.get_state("t 1/a", checkpoint={"checkpoint_id": Checkpoint.DRAFT})
        self.assertEqual([call["path"] for call in server.calls], [PATH + QUERY] * 3)

    def test_no_checkpoint_keeps_the_original_request_and_null_envelope(self):
        empty = {"threadId": "t 1/a", "runId": None, "state": None}
        server = self.fixture(responder=lambda call: json_reply(empty))
        threads = self.client(server).threads
        self.assertEqual(threads.state("t 1/a"), empty)
        for options in ({}, {"checkpoint": None}, {"checkpoint_id": None}, {"subgraphs": False}):
            self.assertEqual(threads.get_state("t 1/a", **options), langgraph_state(empty, "t 1/a", {}, [], None))
        self.assertEqual(threads.state("t 1/a", checkpoint_id=None), empty)
        for call in server.calls:
            self.assertEqual(call, server.calls[0])
            self.assertEqual(call["path"], PATH)

    def test_checkpoint_dict_maps_both_aliases_and_matching_ids(self):
        server = self.fixture(responder=lambda call: json_reply(STATE))
        threads = self.client(server).threads
        for checkpoint in ({"checkpoint_id": ID}, {"checkpointId": ID}, {"checkpoint_id": ID, "checkpointId": ID}):
            original = dict(checkpoint)
            self.assertEqual(threads.get_state("t 1/a", checkpoint=checkpoint, checkpoint_id=ID), STATE_WITH_LANGGRAPH_KEYS)
            self.assertEqual(threads.get_state("t 1/a", checkpoint=checkpoint), STATE_WITH_LANGGRAPH_KEYS)
            self.assertEqual(checkpoint, original)
        self.assertEqual([call["path"] for call in server.calls], [PATH + QUERY] * 6)

    def test_conflicts_and_invalid_values_fail_before_dispatch(self):
        server = self.fixture()
        threads = self.client(server).threads
        for options in (
            {"checkpoint_id": "one", "checkpoint": {"checkpoint_id": "two"}},
            {"checkpoint": {"checkpoint_id": "one", "checkpointId": "two"}},
            {"checkpoint": {"checkpoint_id": ID, "unknown": True}}, {"checkpoint": {}},
            {"checkpoint": ID}, {"checkpoint": []}, {"checkpoint_id": " \t"},
            {"checkpoint_id": 3}, {"checkpoint": {"checkpointId": None}},
            {"subgraphs": None}, {"subgraphs": 0}, {"subgraphs": "true"}, {"subgraphs": 1},
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                threads.get_state("t 1/a", **options)
        with self.assertRaises(ValueError):
            threads.state("t 1/a", checkpoint_id=3)
        self.assertEqual(server.calls, [])

    def test_unknown_keywords_and_positional_options_are_refused(self):
        server = self.fixture()
        threads = self.client(server).threads
        for method in (threads.get_state, threads.state):
            with self.assertRaises((TypeError, ValueError)):
                method("t 1/a", unknown=True)
            with self.assertRaises((TypeError, ValueError)):
                method("t 1/a", ID)
        self.assertEqual(server.calls, [])

    def test_state_options_have_keyword_only_defaults(self):
        threads = self.client(self.fixture()).threads
        parameters = inspect.signature(threads.get_state).parameters
        # checkpoint and checkpoint_id follow thread_id positionally, as in langgraph-sdk; subgraphs and select are keyword-only.
        for field, default, kind in (("checkpoint", None, inspect.Parameter.POSITIONAL_OR_KEYWORD), ("checkpoint_id", None, inspect.Parameter.POSITIONAL_OR_KEYWORD),
                                     ("subgraphs", False, inspect.Parameter.KEYWORD_ONLY)):
            self.assertIn(field, parameters)
            self.assertIs(parameters[field].kind, kind)
            self.assertIs(parameters[field].default, default)
        self.assertIs(inspect.signature(threads.state).parameters["checkpoint_id"].kind, inspect.Parameter.KEYWORD_ONLY)

    def test_server_errors_preserve_status_code_details_without_retries(self):
        for name in ("get_state", "state"):
            for status, code in ((404, "checkpoint_not_found"), (400, "invalid_request"), (503, "unavailable")):
                with self.subTest(name=name, status=status):
                    details = {"checkpointId": ID, "field": "checkpointId"}
                    server = self.fixture([json_reply({"error": {"code": code, "message": "Cannot read checkpoint", "details": details}}, status)])
                    method = getattr(self.client(server).threads, name)
                    error = self.error(lambda: method("t 1/a", checkpoint_id=ID), code, status)
                    self.assertEqual(error.details, details)
                    self.assertEqual(str(error), "Cannot read checkpoint")
                    self.assertEqual(len(server.calls), 1)

    def test_network_errors_are_not_retried(self):
        server = self.fixture([_helpers.Reply(disconnect=True), json_reply(STATE)])
        threads = self.client(server).threads
        self.error(lambda: threads.get_state("t 1/a", checkpoint_id=ID), "network_error", None)
        self.assertEqual(len(server.calls), 1)

    def test_async_facade_maps_aliases_and_preserves_refusals(self):
        aio = importlib.import_module("omega_client.aio")
        details = {"checkpointId": ID}
        server = self.fixture([json_reply(STATE), json_reply(STATE), json_reply({"error": {
            "code": "checkpoint_not_found", "message": "Missing", "details": details}}, 404)])
        threads = aio.AsyncClient(self.client(server)).threads

        async def run():
            self.assertEqual(await threads.get_state("t 1/a", checkpoint={"checkpointId": ID}, subgraphs=False), STATE_WITH_LANGGRAPH_KEYS)
            self.assertEqual(await threads.state("t 1/a", checkpoint_id=ID), STATE)
            with self.assertRaises(ValueError):
                await threads.get_state("t 1/a", subgraphs="yes")
            with self.assertRaises(ValueError):
                await threads.get_state("t 1/a", checkpoint_id=ID, checkpoint={"checkpoint_id": "other"})
            with self.assertRaises(self.error_type) as caught:
                await threads.get_state("t 1/a", checkpoint_id=ID)
            self.assertEqual((caught.exception.status, caught.exception.code, caught.exception.details),
                             (404, "checkpoint_not_found", details))

        asyncio.run(run())
        self.assertEqual([call["path"] for call in server.calls], [PATH + QUERY] * 3)

    def test_subgraphs_true_sends_one_query_flag_and_returns_the_nested_state(self):
        child = {"runId": "child-run", "threadId": None, "checkpointId": "c1", "status": "paused", "values": {"note": "inner"},
                 "next": ["ask"], "output": None}
        nested = {**STATE, "subgraphs": [{"node": "parent", "namespace": "parent:child", "index": 0, "state": child,
                                          "subgraphs": [{"node": "child", "namespace": "parent:child:leaf", "state": child,
                                                         "subgraphs": [], "cut": True}], "cut": False}]}
        nested_state = langgraph_state(nested, "t 1/a", {"count": 1}, ["answer"], ID)
        server = self.fixture(responder=lambda call: json_reply(nested))
        client = self.client(server)
        for method in (client.threads.get_state, client.threads.state):
            self.assertEqual(method("t 1/a", subgraphs=True), nested if method == client.threads.state else nested_state)
        self.assertEqual(client.threads.get_state("t 1/a", checkpoint_id=ID, subgraphs=True), nested_state)
        self.assertEqual(client.threads.get_state("t 1/a", checkpoint={"checkpointId": ID}, subgraphs=True), nested_state)
        paths = [call["path"] for call in server.calls]
        self.assertEqual(paths, [PATH + "?subgraphs=true"] * 2 + [PATH + QUERY + "&subgraphs=true"] * 2)
        for call in server.calls:
            self.assertEqual((call["method"], call["has_body"]), ("GET", False))
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)

    def test_subgraphs_false_keeps_the_unchanged_request_and_unavailable_marker_is_returned(self):
        unavailable = {**STATE, "subgraphs": [], "subgraphsUnavailable": {
            "runKind": "omega-agent", "reason": "subgraphs unavailable for this run kind"}}
        server = self.fixture(responder=lambda call: json_reply(unavailable))
        threads = self.client(server).threads
        threads.get_state("t 1/a", subgraphs=False)
        threads.state("t 1/a", subgraphs=False)
        self.assertEqual(threads.get_state("t 1/a", subgraphs=True), langgraph_state(unavailable, "t 1/a", {"count": 1}, ["answer"], ID))
        self.assertEqual([call["path"] for call in server.calls], [PATH, PATH, PATH + "?subgraphs=true"])

    def test_a_nonboolean_subgraphs_value_is_refused_by_state_before_dispatch(self):
        server = self.fixture()
        threads = self.client(server).threads
        for value in (None, 0, 1, "true", {}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                threads.state("t 1/a", subgraphs=value)
        self.assertEqual(server.calls, [])

    def test_a_server_refusal_of_subgraphs_keeps_status_code_and_details(self):
        details = {"field": "subgraphs"}
        server = self.fixture([json_reply({"error": {"code": "invalid_request", "message": "Invalid thread state parameter subgraphs",
                                                    "details": details}}, 400)])
        error = self.error(lambda: self.client(server).threads.get_state("t 1/a", subgraphs=True), "invalid_request", 400)
        self.assertEqual(error.details, details)
        self.assertEqual(len(server.calls), 1)

    def test_async_cancellation_propagates_without_retrying_the_worker(self):
        aio = importlib.import_module("omega_client.aio")
        started, release = threading.Event(), threading.Event()

        def respond(call):
            started.set()
            if not release.wait(5):
                raise AssertionError("test did not release the response")
            return json_reply(STATE)

        server = self.fixture(responder=respond)
        threads = aio.AsyncClient(self.client(server)).threads

        async def run():
            task = asyncio.create_task(threads.get_state("t 1/a", checkpoint_id=ID))
            try:
                self.assertTrue(await asyncio.to_thread(started.wait, 2), "checkpoint request did not start")
                task.cancel()
                with self.assertRaises(asyncio.CancelledError):
                    await task
            finally:
                release.set()
                await asyncio.gather(task, return_exceptions=True)

        asyncio.run(run())
        self.assertEqual([call["path"] for call in server.calls], [PATH + QUERY])


def new_suite():
    return unittest.TestSuite(ThreadCheckpointContracts(name) for name in sorted(ThreadCheckpointContracts.__dict__)
                              if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(new_suite())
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
