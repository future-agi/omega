"""runs.cancel refuses an action other than interrupt or rollback before any request.

Deterministic loopback HTTP; no live deployment.
"""
import argparse
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("test_runs_cancel_action_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
CREATED = {"id": "r1", "status": "running", "threadId": "t1", "output": None}
END = _helpers.frame("studio.end", {"kind": "studio.end", "runId": "r1", "status": "succeeded"})


class RunsCancelActionContracts(_helpers.RemoteClientTests):
    def reply(self, call):
        if call["method"] == "POST":
            return _helpers.json_reply(CREATED, 202)
        return _helpers.sse_reply(END)



    def test_cancel_refuses_another_action_before_any_request(self):
        for action in ("kill", "", None, "Interrupt"):
            with self.subTest(action=action):
                server = self.fixture(responder=self.reply)
                client = self.client(server)
                self.error(lambda: client.runs.cancel("r1", action=action), "invalid_request")
                self.assertEqual(server.calls, [])


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(RunsCancelActionContracts(name) for name in sorted(RunsCancelActionContracts.__dict__)
                              if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=_helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases)
                       for status in ("PASS", "FAIL", "ERROR", "SKIP")}, "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
