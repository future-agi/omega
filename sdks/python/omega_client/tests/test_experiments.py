"""Experiments contracts over deterministic loopback HTTP, without external services."""
import argparse
import asyncio
import importlib
import importlib.util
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
json_reply, JsonResult = _helpers.json_reply, _helpers.JsonResult
PATH = _helpers.BASE_PATH + "/studio/v1/experiments"
CREATE = {"dataset": "support-questions", "entry": "support", "preset": {"id": "fast", "version": 2},
          "evaluators": [{"ref": "tone@1"}], "name": "Fast preset"}
EXPERIMENT = {"protocol": "studio-experiments/1", "id": "exp-1", "name": "Fast preset", "status": "running", "total": 3,
              "done": 0, "extra": "kept", "results": []}
LIST = {"protocol": "studio-experiments/1", "experiments": [{"id": "exp-1"}]}
COMPARISON = {"protocol": "studio-experiments/1", "baselineId": "exp-0", "candidateId": "exp-1", "verdict": "better",
              "changes": [], "rows": []}
ID = "exp /?#é"
ENCODED = "/exp%20%2F%3F%23%C3%A9"
OPERATIONS = (
    ("start", lambda r: r.start(CREATE), "POST", "", CREATE, EXPERIMENT, 202),
    ("list", lambda r: r.list(dataset="support-questions", entry="support"), "GET", "?dataset=support-questions&entry=support", None, LIST, 200),
    ("get", lambda r: r.get(ID), "GET", ENCODED, None, EXPERIMENT, 200),
    ("compare", lambda r: r.compare(ID, "base /?#é"), "GET", ENCODED + "/compare?baseline=base+%2F%3F%23%C3%A9", None, COMPARISON, 200),
)


class ExperimentContracts(_helpers.RemoteClientTests):
    def test_exact_requests_and_complete_responses(self):
        for name, operation, method, suffix, body, answer, status in OPERATIONS:
            with self.subTest(method=name):
                server = self.fixture([json_reply(answer, status)])
                client = self.client(server)
                self.assertEqual(operation(client.experiments), answer)
                self.assertEqual(len(server.calls), 1)
                call = server.calls[0]
                self.assertEqual((call["method"], call["path"], call["has_body"]), (method, PATH + suffix, body is not None))
                if body is not None:
                    self.assertEqual(call["body"], body)
                self.assertEqual(call["headers"].get("accept"), "application/json")
                self.assertEqual(call["headers"].get("authorization"), "Bearer " + client._token)
                self.assertEqual(call["headers"].get("content-type"), "application/json" if body is not None else None)
                self.assertNotIn("idempotency-key", call["headers"])

    def test_list_sends_only_the_filters_it_was_given(self):
        server = self.fixture(responder=lambda call: json_reply(LIST))
        experiments = self.client(server).experiments
        experiments.list()
        experiments.list(dataset="a")
        experiments.list(entry="b", dataset=None)
        self.assertEqual([call["path"] for call in server.calls], [PATH, PATH + "?dataset=a", PATH + "?entry=b"])
        with self.assertRaises(TypeError):
            experiments.list(other="x")
        self.assertEqual(len(server.calls), 3)

    def test_start_preserves_the_body(self):
        server = self.fixture([json_reply(EXPERIMENT, 202)])
        body = {"dataset": "d", "entry": "e", "preset": None}
        self.client(server).experiments.start(body)
        self.assertEqual(body, {"dataset": "d", "entry": "e", "preset": None})
        self.assertEqual(server.calls[0]["body"], body)

    def test_start_sends_an_idempotency_key_only_when_given(self):
        server = self.fixture(responder=lambda call: json_reply(EXPERIMENT, 202))
        experiments = self.client(server).experiments
        experiments.start(CREATE, idempotency_key="start-1")
        experiments.start(CREATE, idempotency_key=None)
        experiments.start(CREATE)
        self.assertEqual([call["headers"].get("idempotency-key") for call in server.calls], ["start-1", None, None])
        for key in ("", " \t", 5, b"k", {}):
            self.error(lambda: experiments.start(CREATE, idempotency_key=key), "invalid_request")
        self.assertEqual(len(server.calls), 3)

    def test_list_declares_its_filters(self):
        import inspect
        parameters = inspect.signature(self.client(self.fixture()).experiments.list).parameters
        self.assertEqual([(name, parameter.kind, parameter.default) for name, parameter in parameters.items()],
                         [("dataset", inspect.Parameter.KEYWORD_ONLY, None), ("entry", inspect.Parameter.KEYWORD_ONLY, None)])

    def test_bad_arguments_are_refused_before_dispatch(self):
        server = self.fixture()
        experiments = self.client(server).experiments
        for body in (None, "exp", 1, True, [], (), b"x", {"entry": "e"}, {"dataset": "", "entry": "e"}, {"dataset": 1, "entry": "e"},
                     {"dataset": "d"}, {"dataset": "d", "entry": ""}):
            self.error(lambda: experiments.start(body), "invalid_request")
        for query in ({"dataset": ""}, {"entry": ""}, {"dataset": 5}, {"entry": ["a"]}):
            self.error(lambda: experiments.list(**query), "invalid_request")
        for value in (None, "", 7, True, [], {}, b"x"):
            self.error(lambda: experiments.get(value), "invalid_request")
            self.error(lambda: experiments.compare(value, "b"), "invalid_request")
            self.error(lambda: experiments.compare("a", value), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_server_refusals_keep_status_and_code_and_are_not_retried(self):
        for name, operation, *_ in OPERATIONS:
            for status, code in ((404, "dataset_not_found"), (409, "experiment_conflict"), (422, "invalid_experiment"), (401, "unauthorized")):
                with self.subTest(method=name, status=status, code=code):
                    server = self.fixture([json_reply({"error": {"code": code, "message": "Server refusal"}}, status), json_reply(EXPERIMENT)])
                    self.error(lambda: operation(self.client(server).experiments), code, status)
                    self.assertEqual(len(server.calls), 1)

    def test_public_types_and_async_facade(self):
        types = importlib.import_module("omega_client.types")
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=lambda call: json_reply(EXPERIMENT))
        client = self.client(server)
        for method, result in (("start", "Experiment"), ("list", "ExperimentList"), ("get", "Experiment"), ("compare", "ExperimentComparison")):
            self.assertEqual(typing.get_type_hints(getattr(type(client.experiments), method))["return"], getattr(types, result))
        for name in ("ExperimentCreate", "Experiment", "ExperimentSummary", "ExperimentList", "ExperimentComparison"):
            self.assertIn(name, types.__all__)
        async def read():
            return await aio.AsyncClient(client).experiments.get("exp-1")
        self.assertEqual(asyncio.run(read()), EXPERIMENT)
        self.assertEqual(len(server.calls), 1)


def new_suite():
    return unittest.TestSuite(ExperimentContracts(name) for name in sorted(ExperimentContracts.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True)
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
