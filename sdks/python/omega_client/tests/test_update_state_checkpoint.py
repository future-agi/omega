"""threads.update_state takes LangGraph's checkpoint selector, using deterministic loopback HTTP, not a live agent."""
import argparse
import asyncio
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_update_state_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply
PATH = _helpers.BASE_PATH + "/studio/v1/threads/t%201/state"
WRITTEN = {"run": {"id": "r2"}, "plan": {}, "state": {}}
VALUES = {"answer": "edited"}


class UpdateStateCheckpointContracts(_helpers.RemoteClientTests):
    def bodies(self, server):
        return [(call["method"], call["path"], call["body"]) for call in server.calls]

    def test_checkpoint_dict_maps_both_aliases_and_an_empty_namespace(self):
        server = self.fixture(responder=lambda call: json_reply(WRITTEN, 201))
        threads = self.client(server).threads
        for checkpoint in ({"checkpoint_id": "c2"}, {"checkpointId": "c2"}, {"checkpoint_id": "c2", "checkpoint_ns": ""},
                           {"checkpoint_id": "c2", "checkpointId": "c2"}):
            original = dict(checkpoint)
            self.assertEqual(threads.update_state("t 1", VALUES, checkpoint=checkpoint), WRITTEN)
            self.assertEqual(checkpoint, original)
        self.assertEqual(self.bodies(server), [("POST", PATH, {"values": VALUES, "checkpointId": "c2"})] * 4)

    def test_checkpoint_and_checkpoint_id_may_name_the_same_checkpoint(self):
        server = self.fixture(responder=lambda call: json_reply(WRITTEN, 201))
        threads = self.client(server).threads
        threads.update_state("t 1", VALUES, checkpoint={"checkpoint_id": "c2"}, checkpoint_id="c2", as_node="draft")
        self.assertEqual(self.bodies(server), [("POST", PATH, {"values": VALUES, "asNode": "draft", "checkpointId": "c2"})])

    def test_no_selector_keeps_the_original_request(self):
        server = self.fixture(responder=lambda call: json_reply(WRITTEN, 201))
        threads = self.client(server).threads
        threads.update_state("t 1", VALUES)
        threads.update_state("t 1", VALUES, checkpoint=None, checkpoint_id="c2")
        self.assertEqual(self.bodies(server), [("POST", PATH, {"values": VALUES}), ("POST", PATH, {"values": VALUES, "checkpointId": "c2"})])

    def test_conflicts_and_invalid_selectors_fail_before_dispatch(self):
        server = self.fixture()
        threads = self.client(server).threads
        for options in (
            {"checkpoint_id": "one", "checkpoint": {"checkpoint_id": "two"}},
            {"checkpoint": {"checkpoint_id": "one", "checkpointId": "two"}},
            {"checkpoint": {"checkpoint_id": "c2", "checkpoint_ns": 1}},
            {"checkpoint": {"checkpoint_id": "c2", "thread_id": "t"}}, {"checkpoint": {}},
            {"checkpoint": {"checkpoint_ns": ""}}, {"checkpoint": {"checkpoint_id": " \t"}},
            {"checkpoint": {"checkpoint_id": 7}}, {"checkpoint": {"checkpointId": None}},
            {"checkpoint": "c2"}, {"checkpoint": []}, {"checkpoint_id": " \t"}, {"checkpoint_id": 3},
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                threads.update_state("t 1", VALUES, **options)
        self.assertEqual(server.calls, [])

    def test_unknown_keywords_and_positional_options_are_refused(self):
        server = self.fixture()
        threads = self.client(server).threads
        with self.assertRaises((TypeError, ValueError)):
            threads.update_state("t 1", VALUES, unknown=True)
        with self.assertRaises((TypeError, ValueError)):
            threads.update_state("t 1", VALUES, "draft", "c2")
        self.assertEqual(server.calls, [])

    def test_the_selector_is_keyword_only_with_a_none_default(self):
        parameters = inspect.signature(self.client(self.fixture()).threads.update_state).parameters
        self.assertIn("checkpoint", parameters)
        self.assertIs(parameters["checkpoint"].kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIs(parameters["checkpoint"].default, None)

    def test_async_facade_maps_the_selector_and_refuses_before_dispatch(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=lambda call: json_reply(WRITTEN, 201))
        threads = aio.AsyncClient(self.client(server)).threads

        async def run():
            self.assertEqual(await threads.update_state("t 1", VALUES, checkpoint={"checkpoint_id": "c2"}), WRITTEN)
            self.assertEqual(await threads.update_state("t 1", VALUES, checkpoint={"checkpoint_ns": "sub"}), WRITTEN)
            with self.assertRaises(ValueError):
                await threads.update_state("t 1", VALUES, checkpoint={"checkpoint_ns": ""})

        asyncio.run(run())
        self.assertEqual(self.bodies(server), [("POST", PATH, {"values": VALUES, "checkpointId": "c2"}),
                                               ("POST", PATH, {"values": VALUES, "checkpointNs": "sub"})])


def new_suite():
    return unittest.TestSuite(UpdateStateCheckpointContracts(name) for name in sorted(UpdateStateCheckpointContracts.__dict__)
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
