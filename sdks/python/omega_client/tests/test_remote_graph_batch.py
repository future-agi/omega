"""RemoteGraph batch and async history contracts over deterministic loopback HTTP.

Protocol simulation only, not native-agent or live-provider acceptance evidence.
No model or external API is used.
"""
import argparse
import asyncio
import copy
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import threading
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, run_record, JsonResult = _helpers.json_reply, _helpers.run_record, _helpers.JsonResult

ERROR = {"code": "thread_busy", "message": "The thread is busy.",
         "details": {"threadId": "t/1", "reason": "running"}}


class RemoteGraphBatchContracts(_helpers.RemoteClientTests):
    def graph(self, server, **options):
        return importlib.import_module("omega_client").RemoteGraph(self.client(server), **options)

    def method(self, graph, name):
        method = getattr(graph, name, None)
        self.assertTrue(callable(method), f"RemoteGraph.{name} must be implemented")
        return method

    def batch(self, graph, inputs, config=None, *, async_=False, **options):
        method = self.method(graph, "abatch" if async_ else "batch")
        result = method(inputs, config, **options)
        return asyncio.run(result) if async_ else result

    def wire(self, server):
        return [(call["method"], call["path"].removeprefix(_helpers.BASE_PATH), call["body"])
                for call in server.calls]

    def ordered(self, async_):
        server = self.fixture([
            json_reply(run_record("r/1", "running")), json_reply(run_record("r/1", output={"answer": 1})),
            json_reply(run_record("r2", "running")), json_reply(run_record("r2", output={"answer": 2}))])
        graph = self.graph(server)
        self.assertEqual(self.batch(graph, ["first", "second"], async_=async_), [{"answer": 1}, {"answer": 2}])
        # Both joins must finish before the next input starts, not a gather of invokes.
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/runs", {"input": "first"}), ("GET", "/studio/v1/runs/r%2F1/join", None),
            ("POST", "/studio/v1/runs", {"input": "second"}), ("GET", "/studio/v1/runs/r2/join", None)])

    def test_batch_order_and_join_before_next_input(self):
        self.ordered(False)

    def test_abatch_order_and_join_before_next_input(self):
        self.ordered(True)

    def broadcast(self, async_):
        server = self.fixture(responder=lambda _call: json_reply(run_record(output="ok")))
        defaults = {"metadata": {"base": 1, "replace": "base"}}
        config = {"configurable": {"thread_id": "t /1"}, "metadata": {"call": 3, "replace": "call"}}
        before = copy.deepcopy((defaults, config))
        graph = self.graph(server, entry="echo", assistant="p1", config=defaults).with_config({"metadata": {"bound": 2}})
        self.assertEqual(self.batch(graph, ["a", None], config, async_=async_), ["ok", "ok"])
        self.assertEqual(self.wire(server), [("POST", "/studio/v1/threads/t%20%2F1/runs", {
            "input": value, "entry": "echo", "preset": {"id": "p1"},
            "metadata": {"base": 1, "bound": 2, "call": 3, "replace": "call"}}) for value in ["a", None]])
        self.assertEqual((defaults, config), before)
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + _helpers.TOKEN)
            self.assertNotIn("idempotency-key", call["headers"])

    def test_batch_broadcasts_config_and_merges_defaults(self):
        self.broadcast(False)

    def test_abatch_broadcasts_config_and_merges_defaults(self):
        self.broadcast(True)

    def per_input(self, async_):
        server = self.fixture(responder=lambda _call: json_reply(run_record(output=False)))
        graph = self.graph(server, config={"configurable": {"thread_id": "base"}, "metadata": {"base": True}})
        config = [{"configurable": {"thread_id": "t/1"}, "metadata": {"item": 1}}, {}]
        before = copy.deepcopy(config)
        self.assertEqual(self.batch(graph, [0, {"text": "two"}], config, async_=async_), [False, False])
        self.assertEqual(self.wire(server), [
            ("POST", "/studio/v1/threads/t%2F1/runs", {"input": 0, "metadata": {"base": True, "item": 1}}),
            ("POST", "/studio/v1/threads/base/runs", {"input": {"text": "two"}, "metadata": {"base": True}})])
        self.assertEqual(config, before)

    def test_batch_pairs_per_input_configs(self):
        self.per_input(False)

    def test_abatch_pairs_per_input_configs(self):
        self.per_input(True)

    def empty(self, async_):
        server = self.fixture()
        graph = self.graph(server)
        for config in (None, {}, []):
            self.assertEqual(self.batch(graph, [], config, async_=async_), [])
        self.assertEqual(server.calls, [])

    def test_batch_empty_inputs_make_no_requests(self):
        self.empty(False)

    def test_abatch_empty_inputs_make_no_requests(self):
        self.empty(True)

    def mismatch(self, async_):
        server = self.fixture()
        graph = self.graph(server, assistant="p1")
        for return_exceptions in (False, True):
            for inputs, configs in (([1, 2], [{}]), ([1], [{}, {}]), ([], [{}])):
                error = self.error(lambda: self.batch(graph, inputs, configs, async_=async_,
                                                     return_exceptions=return_exceptions), "invalid_request")
                self.assertIsNone(error.status)
        self.assertEqual(server.calls, [])

    def test_batch_mismatched_configs_refused_before_requests(self):
        self.mismatch(False)

    def test_abatch_mismatched_configs_refused_before_requests(self):
        self.mismatch(True)

    def stop(self, async_):
        for options in ({}, {"return_exceptions": False}):
            server = self.fixture([json_reply(run_record(output="first")), json_reply({"error": ERROR}, 409)])
            graph = self.graph(server)
            error = self.error(lambda: self.batch(graph, ["first", "refused", "never"], async_=async_, **options),
                               "thread_busy", 409)
            self.assertEqual(str(error), ERROR["message"])
            self.assertEqual(error.details, ERROR["details"])
            self.assertEqual(self.wire(server), [("POST", "/studio/v1/runs", {"input": value})
                                                 for value in ["first", "refused"]])

    def test_batch_stops_on_first_refusal_without_retries(self):
        self.stop(False)

    def test_abatch_stops_on_first_refusal_without_retries(self):
        self.stop(True)

    def returned_errors(self, async_):
        server = self.fixture([
            json_reply(run_record("r1", output=1)), json_reply({"error": ERROR}, 409),
            json_reply(run_record("r3", "failed")), json_reply(run_record("r4", output=4))])
        result = self.batch(self.graph(server), [1, 2, 3, 4], async_=async_, return_exceptions=True)
        self.assertEqual(len(result), 4)
        self.assertEqual(result[0], 1)
        self.assertIsInstance(result[1], self.error_type)
        self.assertEqual((result[1].status, result[1].code, result[1].details, str(result[1])),
                         (409, ERROR["code"], ERROR["details"], ERROR["message"]))
        self.assertIsInstance(result[2], self.error_type)
        self.assertEqual((result[2].status, result[2].code, result[2].details),
                         (None, "run_not_succeeded", {"runId": "r3", "status": "failed"}))
        self.assertEqual(result[3], 4)
        self.assertEqual(self.wire(server), [("POST", "/studio/v1/runs", {"input": value}) for value in [1, 2, 3, 4]])

    def test_batch_returns_refusals_in_order_and_continues_without_retries(self):
        self.returned_errors(False)

    def test_abatch_returns_refusals_in_order_and_continues_without_retries(self):
        self.returned_errors(True)

    def test_waiting_interrupts_remain_results_in_both_methods(self):
        approvals = [{"id": "approval1", "nodeId": "review", "input": {"plan": "a"}}]
        items = [{"id": "approval1", "value": {"plan": "a"}}]
        def responder(call):
            if "/interrupts" in call["path"]:
                return json_reply({"interrupts": [], "pending": 0, "lastEventId": None})
            return json_reply(run_record("r1", "waiting", approvals=approvals))
        for async_ in (False, True):
            server = self.fixture(responder=responder)
            result = self.batch(self.graph(server), [None, False], async_=async_)
            self.assertEqual(result, [{"__interrupt__": items, "run_id": "r1"}] * 2)
            self.assertEqual(len([call for call in server.calls if "/interrupts" not in call["path"]]), 2)

    def test_public_signatures(self):
        graph = self.graph(self.fixture())
        for name in ("batch", "abatch"):
            parameters = inspect.signature(self.method(graph, name)).parameters
            self.assertEqual(list(parameters), ["inputs", "config", "return_exceptions"])
            self.assertIsNone(parameters["config"].default)
            self.assertIs(parameters["return_exceptions"].default, False)
            self.assertIs(parameters["return_exceptions"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertTrue(inspect.iscoroutinefunction(graph.abatch))
        history = self.method(graph, "aget_state_history")
        self.assertTrue(inspect.iscoroutinefunction(history))
        self.assertEqual(inspect.signature(history), inspect.signature(graph.get_state_history))

    def test_aget_state_history_matches_sync_requests_and_results(self):
        page = {"order": "newest_first", "items": [
            {"runId": "r1", "threadId": "t/1", "checkpoint": {"id": "c1", "values": {"x": 1}}}], "before": "c1"}
        server = self.fixture(responder=lambda _call: json_reply(page))
        graph = self.graph(server, config={"configurable": {"thread_id": "default"}})
        history = self.method(graph, "aget_state_history")
        for config, options in (({"configurable": {"thread_id": "t/1"}}, {"limit": 2, "before": "c /1"}), ({}, {})):
            sync = graph.get_state_history(config, **options)
            self.assertEqual(asyncio.run(history(config, **options)), sync)
            self.assertEqual(sync, page)
            self.assertEqual(server.calls[-2], server.calls[-1])
        self.assertEqual(self.wire(server), [
            ("GET", "/studio/v1/threads/t%2F1/history?limit=2&before=c+%2F1", None),
            ("GET", "/studio/v1/threads/t%2F1/history?limit=2&before=c+%2F1", None),
            ("GET", "/studio/v1/threads/default/history", None),
            ("GET", "/studio/v1/threads/default/history", None)])

    def test_aget_state_history_preserves_validation_and_refusals(self):
        server = self.fixture([json_reply({"error": ERROR}, 409)])
        history = self.method(self.graph(server), "aget_state_history")
        self.error(lambda: asyncio.run(history({})), "invalid_request")
        self.assertEqual(server.calls, [])
        error = self.error(lambda: asyncio.run(history({"configurable": {"thread_id": "t/1"}})), "thread_busy", 409)
        self.assertEqual(error.details, ERROR["details"])
        self.assertEqual(len(server.calls), 1)

    def test_async_methods_delegate_sync_work_off_the_event_loop(self):
        server = self.fixture([json_reply(run_record(output="ok")), json_reply({"items": [], "before": None})])
        graph = self.graph(server)
        abatch, history = self.method(graph, "abatch"), self.method(graph, "aget_state_history")
        main_thread = threading.get_ident()
        observed = []
        def off_thread(method):
            def wrapped(*args, **kwargs):
                observed.append(threading.get_ident())
                return method(*args, **kwargs)
            return wrapped
        with mock.patch.object(graph, "batch", side_effect=off_thread(graph.batch)) as batch_call, \
                mock.patch.object(graph, "get_state_history", side_effect=off_thread(graph.get_state_history)) as history_call:
            self.assertEqual(asyncio.run(abatch(["hi"], {}, return_exceptions=True)), ["ok"])
            config = {"configurable": {"thread_id": "t/1"}}
            self.assertEqual(asyncio.run(history(config, limit=2, before="c1")), {"items": [], "before": None})
            batch_call.assert_called_once_with(["hi"], {}, return_exceptions=True)
            history_call.assert_called_once_with(config, limit=2, before="c1")
        self.assertEqual(len(observed), 2)
        self.assertTrue(all(thread != main_thread for thread in observed))


def new_suite():
    # Do not rediscover the inherited original client contracts.
    return unittest.TestSuite(RemoteGraphBatchContracts(name) for name in sorted(RemoteGraphBatchContracts.__dict__)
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
