"""evaluate() and aevaluate() run a local function over examples and score it with local functions; experiments.wait
polls an experiment to a finished state. Deterministic fixtures and loopback HTTP only: no model, no external service."""

import argparse
import asyncio
import importlib
import json
import os
import signal
import sys
import threading
import time
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers

json_reply, TOKEN = helpers.json_reply, helpers.TOKEN
DATA = [{"input": "2+2", "reference": "4"}, {"input": "3+3", "reference": "6"}, {"input": "5+5", "reference": "10"}]
PATH = helpers.BASE_PATH + "/studio/v1/experiments/exp-1"


def solve(question):
    return str(eval(question))


def exact(input, output, reference, example):
    return {"key": "exact", "score": 1 if output == reference else 0}


def experiment(status, done):
    return {"protocol": "studio-experiments/1", "id": "exp-1", "name": "n", "status": status, "total": 3, "done": done, "results": []}


class EvaluateCases(helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.mod = importlib.import_module("omega_client.evaluate")

    def test_scores_each_output_in_the_datas_order_and_summarises(self):
        run = self.mod.evaluate(lambda q: "7" if q == "3+3" else solve(q), DATA, [exact, lambda input, output, reference, example: {"key": "length", "score": len(output)}])
        self.assertEqual([(r["index"], r["output"]) for r in run["results"]], [(0, "4"), (1, "7"), (2, "10")])
        self.assertEqual([[(s["key"], s["score"]) for s in r["scores"]] for r in run["results"]],
                         [[("exact", 1), ("length", 1)], [("exact", 0), ("length", 1)], [("exact", 1), ("length", 2)]])
        self.assertEqual(run["summary"], {"total": 3, "succeeded": 3, "failed": 0, "notRun": 0, "evaluatorErrors": {}, "scores": {
            "exact": {"count": 3, "mean": 2 / 3, "min": 0, "max": 1}, "length": {"count": 3, "mean": 4 / 3, "min": 1, "max": 2}}})

    def test_gives_the_target_the_input_and_the_example_and_each_evaluator_the_four_arguments(self):
        seen = []
        example = {"id": "row-1", "input": "q", "reference": "r", "metadata": {"tag": "a"}}
        self.mod.evaluate(lambda input, example: seen.append(("target", input, example)) or "out:" + input, [example],
                          [lambda **kwargs: seen.append(("evaluator", kwargs)) or 1])
        self.assertEqual(seen, [("target", "q", example), ("evaluator", {"input": "q", "output": "out:q", "reference": "r", "example": example})])

    def test_a_target_may_take_only_the_input(self):
        run = self.mod.evaluate(lambda q: q.upper(), [{"input": "a"}], [lambda output: {"key": "k", "score": len(output)}])
        self.assertEqual(run["results"][0]["scores"], [{"key": "k", "score": 1}])

    def test_evaluator_return_shapes(self):
        def named():
            return 0.5
        run = self.mod.evaluate(lambda q: "x", [{"input": 1}], [named, lambda: True, lambda: {"key": "tone", "score": 0.25, "comment": "curt"},
                                                                  lambda: [{"key": "a", "score": 1}, {"key": "b", "score": 2}]])
        self.assertEqual(run["results"][0]["scores"], [{"key": "named", "score": 0.5}, {"key": "score", "score": 1},
                                                       {"key": "tone", "score": 0.25, "comment": "curt"}, {"key": "a", "score": 1}, {"key": "b", "score": 2}])

    def test_a_target_that_raises_is_that_examples_error_and_the_run_goes_on(self):
        def target(n):
            if n == 2:
                raise ValueError("bad input")
            return n
        run = self.mod.evaluate(target, [{"input": 1}, {"input": 2}, {"input": 3}], [lambda: {"key": "k", "score": 1}])
        self.assertEqual([len(r["scores"]) for r in run["results"]], [1, 0, 1])
        self.assertEqual(run["results"][1]["error"], {"type": "ValueError", "message": "bad input"})
        self.assertEqual((run["summary"]["succeeded"], run["summary"]["failed"], run["summary"]["scores"]["k"]["count"]), (2, 1, 2))

    def test_an_evaluator_that_raises_is_recorded_and_the_others_keep_their_scores(self):
        def broken():
            raise RuntimeError("judge down")
        run = self.mod.evaluate(lambda q: "x", [{"input": 1}, {"input": 2}], [broken, lambda: {"key": "ok", "score": 1}])
        for row in run["results"]:
            self.assertEqual(row["evaluatorErrors"], [{"evaluator": "broken", "message": "judge down"}])
            self.assertEqual(row["scores"], [{"key": "ok", "score": 1}])
            self.assertNotIn("error", row)

    def test_max_concurrency_bounds_how_many_examples_run_at_once(self):
        lock, state = threading.Lock(), {"running": 0, "peak": 0}
        def target(n):
            with lock:
                state["running"] += 1
                state["peak"] = max(state["peak"], state["running"])
            time.sleep(0.02)
            with lock:
                state["running"] -= 1
            return n
        data = [{"input": n} for n in range(8)]
        self.mod.evaluate(target, data, [lambda: 1], max_concurrency=3)
        self.assertEqual(state["peak"], 3)
        state["peak"] = 0
        self.mod.evaluate(target, data, [lambda: 1], max_concurrency=1)
        self.assertEqual(state["peak"], 1)

    def test_an_interrupt_lets_the_running_examples_finish_and_starts_no_other(self):
        lock, started = threading.Lock(), []
        def target(n):
            with lock:
                started.append(n)
            time.sleep(0.2)
            return n
        timer = threading.Timer(0.1, os.kill, (os.getpid(), signal.SIGINT))
        timer.start()
        try:
            with self.assertRaises(KeyboardInterrupt):
                self.mod.evaluate(target, [{"input": n} for n in range(20)], [], max_concurrency=2)
        finally:
            timer.cancel()
        time.sleep(0.5)
        with lock:
            self.assertEqual(sorted(started), [0, 1])

    def test_the_example_goes_only_to_a_second_required_argument_or_one_named_example(self):
        seen = []
        run = lambda target: self.mod.evaluate(target, [{"input": 1}], [])["results"][0]["output"]
        self.assertEqual(run(lambda x, retries=3: retries), 3)
        self.assertEqual(run(lambda x, example=None: example["input"]), 1)
        self.assertEqual(run(lambda x, e: e["input"]), 1)
        self.assertEqual(run(lambda *a: len(a)), 1)

    def test_an_async_callable_in_the_sync_evaluate_is_refused_with_a_clear_error(self):
        async def judge(output):
            return 1

        class Late:
            async def __call__(self, x):
                return x

        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            run = self.mod.evaluate(lambda x: x, [{"input": 1}], [judge])
            self.assertIn("use aevaluate", run["results"][0]["evaluatorErrors"][0]["message"])
            run = self.mod.evaluate(Late(), [{"input": 1}], [])
        self.assertEqual((run["summary"]["failed"], "use aevaluate" in run["results"][0]["error"]["message"]), (1, True))

    def test_a_cancellation_inside_a_target_is_that_examples_error_and_a_cancelled_call_leaves_nothing_running(self):
        async def inner_cancelled(n):
            task = asyncio.ensure_future(asyncio.sleep(10))
            task.cancel()
            return await task

        run = asyncio.run(self.mod.aevaluate(inner_cancelled, [{"input": 0}], []))
        self.assertEqual(run["results"][0]["error"]["type"], "CancelledError")
        ran = []

        async def slow(n):
            await asyncio.sleep(0.2)
            ran.append(n)

        async def main():
            task = asyncio.ensure_future(self.mod.aevaluate(slow, [{"input": n} for n in range(3)], [], max_concurrency=3))
            await asyncio.sleep(0.05)
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            await asyncio.sleep(0.4)

        asyncio.run(main())
        self.assertEqual(ran, [])

    def test_names_the_run(self):
        self.assertTrue(self.mod.evaluate(lambda q: 1, [], [])["name"].startswith("evaluate-"))
        self.assertEqual(self.mod.evaluate(lambda q: 1, [], [], name="nightly")["name"], "nightly")

    def test_bad_arguments_are_refused_before_anything_runs(self):
        calls = []
        target = lambda q: calls.append(q)
        for args, kwargs in ((("x", [], []), {}), ((target, "x", []), {}), ((target, [{}], []), {}), ((target, [], "x"), {}), ((target, [], [1]), {}),
                             ((target, [], []), {"max_concurrency": 0}), ((target, [], []), {"max_concurrency": 1.5}), ((target, [1], []), {})):
            with self.assertRaises(TypeError):
                self.mod.evaluate(*args, **kwargs)
        self.assertEqual(calls, [])

    def test_a_dataset_name_reads_the_rows_through_the_client(self):
        rows = [{"id": "r1", "input": "2+2", "output": "4", "source": None, "createdAt": None}, {"id": "r2", "input": "3+3", "output": "6", "source": None, "createdAt": None}]
        server = self.fixture([json_reply({"protocol": "studio-datasets/1", "name": "support questions", "location": None, "rows": rows})])
        run = self.mod.evaluate(solve, "support questions", [exact], client=self.client(server))
        self.assertEqual(server.calls[0]["path"], helpers.BASE_PATH + "/studio/v1/datasets/support%20questions")
        self.assertEqual([(r["example"]["id"], r["output"], r["scores"][0]["score"]) for r in run["results"]], [("r1", "4", 1), ("r2", "6", 1)])

    def test_a_dataset_name_needs_a_client(self):
        with self.assertRaises(TypeError) as caught:
            self.mod.evaluate(solve, "support", [])
        self.assertIn("client", str(caught.exception))

    def test_server_refusals_raise_the_clients_typed_errors_without_the_token(self):
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (404, "dataset_not_found")):
            server = self.fixture([json_reply({"error": {"code": code, "message": "refused " + TOKEN}}, status)])
            error = self.error(lambda: self.mod.evaluate(solve, "support", [], client=self.client(server)), code, status)
            self.assertNotIn(TOKEN, str(error))

    def test_aevaluate_takes_async_and_sync_functions_and_bounds_concurrency(self):
        state = {"running": 0, "peak": 0}
        async def target(n):
            state["running"] += 1
            state["peak"] = max(state["peak"], state["running"])
            await asyncio.sleep(0.02)
            state["running"] -= 1
            return n
        async def judge(output):
            return {"key": "async", "score": output}
        data = [{"input": n} for n in range(6)]
        run = asyncio.run(self.mod.aevaluate(target, data, [judge, lambda output: {"key": "sync", "score": 1}], max_concurrency=2))
        self.assertEqual(state["peak"], 2)
        self.assertEqual([r["output"] for r in run["results"]], list(range(6)))
        self.assertEqual(run["summary"]["scores"]["async"]["mean"], 2.5)
        self.assertEqual(run["summary"]["scores"]["sync"]["count"], 6)

    def test_aevaluate_records_errors_per_example(self):
        async def target(n):
            if n == 1:
                raise KeyError("missing")
            return n
        run = asyncio.run(self.mod.aevaluate(target, [{"input": 0}, {"input": 1}], [lambda output: 1]))
        self.assertEqual((run["results"][1]["error"]["type"], run["summary"]["failed"]), ("KeyError", 1))


class Unprintable(Exception):
    """An exception whose text cannot be read."""
    def __str__(self):
        raise RuntimeError("no text")


class EvaluateRepairCases(helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        self.mod = importlib.import_module("omega_client.evaluate")

    def test_the_summary_counts_per_evaluator_the_examples_where_it_raised_or_gave_no_score(self):
        def good(output):
            return 1

        def judge(input):
            if input == 2:
                raise RuntimeError("judge down")
            return {"key": "quality", "score": 0.5}

        def malformed(output):
            return "high"

        for run in (self.mod.evaluate(lambda n: n, [{"input": 1}, {"input": 2}], [good, judge, malformed]),
                    asyncio.run(self.mod.aevaluate(lambda n: n, [{"input": 1}, {"input": 2}], [good, judge, malformed]))):
            self.assertEqual(run["summary"], {"total": 2, "succeeded": 2, "failed": 0, "notRun": 0, "evaluatorErrors": {"judge": 1, "malformed": 2},
                                              "scores": {"good": {"count": 2, "mean": 1, "min": 1, "max": 1},
                                                         "quality": {"count": 1, "mean": 0.5, "min": 0.5, "max": 0.5}}})

    def test_the_summary_has_a_not_run_count_of_zero_and_an_empty_score_key_takes_the_evaluators_name(self):
        def named(output):
            return {"key": "", "score": 1}

        for run in (self.mod.evaluate(lambda n: n, [{"input": 1}], [named]), asyncio.run(self.mod.aevaluate(lambda n: n, [{"input": 1}], [named]))):
            self.assertEqual(run["summary"]["notRun"], 0)
            self.assertEqual(list(run["summary"]["scores"]), ["named"])
            self.assertEqual(run["results"][0]["evaluatorErrors"], [])

    def test_an_evaluator_name_counts_once_per_example_when_listed_twice_or_shared(self):
        def bad(output):
            return "x"

        def other(output):
            raise RuntimeError("down")
        other.__name__ = "bad"
        run = self.mod.evaluate(lambda n: n, [{"input": n} for n in range(3)], [bad, bad, other])
        self.assertEqual((len(run["results"][0]["evaluatorErrors"]), run["summary"]["evaluatorErrors"]), (3, {"bad": 3}))

    def test_an_exception_whose_text_cannot_be_read_is_recorded_and_the_run_goes_on(self):
        def target(n):
            if n == 1:
                raise Unprintable()
            return n

        def judge(output):
            raise Unprintable()

        async def atarget(n):
            return target(n)

        for run in (self.mod.evaluate(target, [{"input": 1}, {"input": 2}], [judge]),
                    asyncio.run(self.mod.aevaluate(atarget, [{"input": 1}, {"input": 2}], [judge]))):
            self.assertEqual(run["results"][0]["error"], {"type": "Unprintable", "message": "<unprintable Unprintable>"})
            self.assertEqual((run["results"][1]["output"], run["results"][1]["evaluatorErrors"]),
                             (2, [{"evaluator": "judge", "message": "<unprintable Unprintable>"}]))
            self.assertEqual((run["summary"]["total"], run["summary"]["failed"], run["summary"]["evaluatorErrors"]), (2, 1, {"judge": 1}))

    def test_the_sync_evaluate_refuses_an_async_client_naming_aevaluate_before_any_request(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture([])
        client = aio.AsyncClient(self.client(server))
        import warnings
        with warnings.catch_warnings():
            warnings.simplefilter("error")
            with self.assertRaises(TypeError) as caught:
                self.mod.evaluate(solve, "arithmetic", [exact], client=client)
        self.assertIn("aevaluate", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_evaluator_errors_and_default_scores_use_evaluator_key_attribute(self):
        first = lambda output: (_ for _ in ()).throw(RuntimeError("first failed"))
        first.key = "faithfulness"

        class Second:
            key = "relevance"

            def __call__(self, output):
                raise RuntimeError("second failed")

        def named_check(input):
            if input == 2:
                raise RuntimeError("check failed")
            return 1

        named_check.key = "latency_ok"
        for run in (self.mod.evaluate(lambda n: n, [{"input": 1}, {"input": 2}], [first, Second(), named_check]),
                    asyncio.run(self.mod.aevaluate(lambda n: n, [{"input": 1}, {"input": 2}], [first, Second(), named_check]))):
            self.assertEqual(run["results"][0]["scores"], [{"key": "latency_ok", "score": 1}])
            self.assertEqual(run["results"][0]["evaluatorErrors"], [
                {"evaluator": "faithfulness", "message": "first failed"},
                {"evaluator": "relevance", "message": "second failed"},
            ])
            self.assertEqual(run["results"][1]["evaluatorErrors"], [
                {"evaluator": "faithfulness", "message": "first failed"},
                {"evaluator": "relevance", "message": "second failed"},
                {"evaluator": "latency_ok", "message": "check failed"},
            ])
            self.assertEqual(run["summary"]["evaluatorErrors"], {"faithfulness": 2, "relevance": 2, "latency_ok": 1})
            self.assertEqual(run["summary"]["scores"], {"latency_ok": {"count": 1, "mean": 1, "min": 1, "max": 1}})

    def test_anonymous_evaluator_failures_use_returned_score_key_instead_of_merging(self):
        evaluators = [
            lambda input: (_ for _ in ()).throw(RuntimeError("exact failed")) if input == 2 else {"key": "exact", "score": 1},
            lambda input: "not-a-score" if input == 2 else {"key": "length", "score": 2},
        ]
        for run in (self.mod.evaluate(lambda n: n, [{"input": 1}, {"input": 2}], evaluators),
                    asyncio.run(self.mod.aevaluate(lambda n: n, [{"input": 1}, {"input": 2}], evaluators))):
            self.assertEqual([e["evaluator"] for e in run["results"][1]["evaluatorErrors"]], ["exact", "length"])
            self.assertEqual(run["summary"]["evaluatorErrors"], {"exact": 1, "length": 1})


class WaitCases(helpers.RemoteClientTests):
    def test_reads_until_the_status_is_not_running_and_returns_that_answer(self):
        server = self.fixture([json_reply(experiment("running", 0)), json_reply(experiment("running", 2)), json_reply(experiment("completed", 3))])
        self.assertEqual(self.client(server).experiments.wait("exp-1", interval=0.01), experiment("completed", 3))
        self.assertEqual([(c["method"], c["path"]) for c in server.calls], [("GET", PATH)] * 3)
        self.assertEqual(server.calls[0]["headers"].get("authorization"), "Bearer " + TOKEN)

    def test_an_interrupted_experiment_and_an_already_finished_one_end_the_wait(self):
        self.assertEqual(self.client(self.fixture([json_reply(experiment("interrupted", 1))])).experiments.wait("exp-1", interval=0.01)["status"], "interrupted")
        server = self.fixture([json_reply(experiment("completed", 3))])
        self.client(server).experiments.wait("exp-1")
        self.assertEqual(len(server.calls), 1)

    def test_the_wait_between_reads_grows_up_to_a_ceiling(self):
        stamps = []
        def respond(call):
            stamps.append(time.monotonic())
            return json_reply(experiment("running" if len(stamps) < 5 else "completed", 0))
        self.client(self.fixture(responder=respond)).experiments.wait("exp-1", interval=0.02, max_interval=0.04)
        gaps = [b - a for a, b in zip(stamps, stamps[1:])]
        self.assertGreaterEqual(gaps[0], 0.015)
        self.assertGreaterEqual(gaps[2], gaps[0])
        self.assertLess(max(gaps), 0.15)

    def test_raises_wait_timeout_naming_the_experiment_and_its_progress(self):
        server = self.fixture(responder=lambda call: json_reply(experiment("running", 1)))
        error = self.error(lambda: self.client(server).experiments.wait("exp-1", timeout=0.05, interval=0.005), "wait_timeout")
        self.assertRegex(str(error), r"exp-1.*1 of 3")

    def test_server_refusals_keep_status_and_code_without_the_token_after_one_read(self):
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (404, "experiment_not_found")):
            server = self.fixture([json_reply({"error": {"code": code, "message": "refused " + TOKEN}}, status), json_reply(experiment("completed", 3))])
            error = self.error(lambda: self.client(server).experiments.wait("exp-1", interval=0.01), code, status)
            self.assertNotIn(TOKEN, str(error))
            self.assertEqual(len(server.calls), 1)

    def test_bad_arguments_are_refused_before_any_request(self):
        server = self.fixture(responder=lambda call: json_reply(experiment("completed", 3)))
        experiments = self.client(server).experiments
        for call in (lambda: experiments.wait(""), lambda: experiments.wait(5), lambda: experiments.wait("exp-1", timeout=0), lambda: experiments.wait("exp-1", timeout="1"),
                     lambda: experiments.wait("exp-1", interval=-1), lambda: experiments.wait("exp-1", interval=2, max_interval=1)):
            self.error(call, "invalid_request")
        self.assertEqual(server.calls, [])

    def test_the_async_client_has_the_same_wait(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture([json_reply(experiment("running", 0)), json_reply(experiment("completed", 3))])
        async def run():
            return await aio.AsyncClient(self.client(server)).experiments.wait("exp-1", interval=0.01)
        self.assertEqual(asyncio.run(run())["status"], "completed")


def new_suite():
    names = [EvaluateCases, EvaluateRepairCases, WaitCases]
    return unittest.TestSuite(case(name) for case in names for name in sorted(case.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False, "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
