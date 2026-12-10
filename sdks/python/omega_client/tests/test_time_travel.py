"""Time travel and entry introspection contracts over deterministic loopback HTTP.

This is protocol simulation against the deployment's checkpoint, fork, rerun,
continue, resume, graph and schema routes, not a native-agent acceptance test.
No model or external API is used.
"""

import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest


HERE = Path(__file__).resolve().parent
# Explicit sibling import also works under python -I, without admitting cwd.
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
Reply = _helpers.Reply
json_reply = _helpers.json_reply
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN = _helpers.BASE_PATH, _helpers.TOKEN

# One hostile id for entries, runs and checkpoints; its encoded form is written out, not computed.
ID = "c /?#%é"
SEG = "c%20%2F%3F%23%25%C3%A9"
ENTRY = BASE_PATH + "/studio/v1/entries/" + SEG
RUN = BASE_PATH + "/studio/v1/runs/" + SEG
ASYNC = "respond-async"

GRAPH = {"protocol": "studio-graph/1", "entryId": ID, "kind": "workflow", "static": True,
         "workflowId": "wf_1", "name": "Greet", "nodes": [{"id": "a"}], "edges": []}
SCHEMAS = {"protocol": "studio-schemas/1", "entryId": ID,
           "input": {"source": "manifest", "schema": {"type": "object", "properties": {"name": {"type": "string"}}}},
           "output": None, "state": None,
           "tools": [{"name": "lookup", "description": "Finds a row.", "input": {"type": "object"}, "nodeIds": ["tools/lookup"]}]}
CHECKPOINT = {"runId": ID, "threadId": "t1", "checkpoint": {"id": ID, "step": 2, "values": {"name": "Hello café"}}}
PAGE = {"order": "newest-first", "items": [CHECKPOINT], "before": "cp_older"}
RUNNING = {"id": "r2", "threadId": "t1", "status": "running", "createdAt": "2026-11-15T10:00:00.000Z"}
QUEUED = {**RUNNING, "status": "queued"}
POLICY = {"multitaskStrategy": "enqueue", "onDisconnect": "continue", "afterSeconds": 5, "durability": "sync"}
CONTINUE = {"checkpointId": "cp_2", "breakpoints": {"before": ["review"]}}
RESUME = {"checkpointId": "cp_2", "approval": {"nodeId": "review", "approved": True}, "input": {"note": "ok"}}
FORK = {"checkpointId": ID, "patch": [{"nodeId": "draft", "op": "replace", "path": "/title", "value": "Hello café"}],
        "reason": "try another title", "acknowledgeDrift": True, "preset": None}
PLAN = {"kind": "fork", "runId": ID, "checkpointId": ID, "step": 2, "editedNodeIds": ["draft"],
        "inheritedNodeIds": ["plan"], "reroute": {"removedEdgeIds": [], "addedEdgeIds": []},
        "frontier": ["review"], "wasFrontier": ["review"], "willRun": ["review", "publish"], "nowUnreachable": [],
        "inheritedDecisions": [], "droppedDecisions": [],
        "drift": {"status": "ok", "reason": None, "nodeIds": [], "acknowledged": True},
        "notRewound": ["sandbox files", "outside services", "memory", "model sampling"]}
PREVIEW = {"plan": PLAN}
FORKED = {"run": RUNNING, "plan": PLAN}


def refusal(status, code, message, details=None):
    error = {"code": code, "message": message, **({} if details is None else {"details": details})}
    return json_reply({"error": error}, status)


class TimeTravelContracts(_helpers.RemoteClientTests):
    def calls(self, server):
        """The raw wire: method, undecoded path, body, whether a body was sent, and the run headers."""
        for call in server.calls:
            self.assertEqual(call["headers"].get("authorization"), "Bearer " + TOKEN)
            self.assertEqual(call["headers"].get("accept"), "application/json")
            self.assertEqual(call["headers"].get("content-type"),
                             "application/json" if call["has_body"] else None)
            self.assertNotIn("cookie", call["headers"])
            self.assertNotIn(TOKEN, call["path"])
        return [(call["method"], call["path"], call["body"], call["has_body"],
                 call["headers"].get("prefer"), call["headers"].get("idempotency-key")) for call in server.calls]

    def test_graph_opens_nested_graphs_only_for_a_positive_xray(self):
        server = self.fixture([json_reply(GRAPH)] * 4)
        client = self.client(server)
        self.assertEqual(client.graph(ID), GRAPH)
        self.assertEqual(client.graph(ID, xray=0), GRAPH)
        self.assertEqual(client.graph(ID, xray=-1), GRAPH)
        self.assertEqual(client.graph(ID, xray=2), GRAPH)
        self.assertEqual(self.calls(server), [
            ("GET", ENTRY + "/graph", None, False, None, None),
            ("GET", ENTRY + "/graph", None, False, None, None),
            ("GET", ENTRY + "/graph", None, False, None, None),
            ("GET", ENTRY + "/graph?xray=2", None, False, None, None)])

    def test_graph_takes_xray_by_keyword_only(self):
        server = self.fixture(responder=lambda _call: json_reply(GRAPH))
        with self.assertRaises(TypeError):
            self.client(server).graph(ID, 2)
        self.assertEqual(server.calls, [])

    def test_schemas_pass_through_as_declared(self):
        server = self.fixture([json_reply(SCHEMAS)])
        schemas = self.client(server).schemas(ID)
        self.assertEqual(schemas, SCHEMAS)
        self.assertEqual(self.calls(server), [("GET", ENTRY + "/schemas", None, False, None, None)])
        # Undeclared schemas stay null; nothing is filled in on the client.
        self.assertIsNone(schemas["output"])
        self.assertIsNone(schemas["state"])

    def test_checkpoints_send_limit_and_before_only_when_given(self):
        server = self.fixture([json_reply(PAGE)] * 5)
        runs = self.client(server).runs
        self.assertEqual(runs.checkpoints(ID), PAGE)
        self.assertEqual(runs.checkpoints(ID, limit=5), PAGE)
        self.assertEqual(runs.checkpoints(ID, before="cp_older"), PAGE)
        self.assertEqual(runs.checkpoints(ID, limit=5, before="cp_older"), PAGE)
        self.assertEqual(runs.checkpoints(ID, limit=0), PAGE)
        self.assertEqual(self.calls(server), [
            ("GET", RUN + "/checkpoints", None, False, None, None),
            ("GET", RUN + "/checkpoints?limit=5", None, False, None, None),
            ("GET", RUN + "/checkpoints?before=cp_older", None, False, None, None),
            ("GET", RUN + "/checkpoints?limit=5&before=cp_older", None, False, None, None),
            ("GET", RUN + "/checkpoints?limit=0", None, False, None, None)])

    def test_checkpoints_take_page_options_by_keyword_only(self):
        server = self.fixture(responder=lambda _call: json_reply(PAGE))
        with self.assertRaises(TypeError):
            self.client(server).runs.checkpoints(ID, 5)
        self.assertEqual(server.calls, [])

    def test_checkpoint_encodes_the_run_and_checkpoint_as_one_segment_each(self):
        server = self.fixture([json_reply(CHECKPOINT)])
        self.assertEqual(self.client(server).runs.checkpoint(ID, ID), CHECKPOINT)
        self.assertEqual(self.calls(server), [("GET", RUN + "/checkpoints/" + SEG, None, False, None, None)])

    def test_preview_fork_posts_the_body_with_dry_run_and_no_run_headers(self):
        server = self.fixture([json_reply(PREVIEW)])
        self.assertEqual(self.client(server).runs.preview_fork(ID, FORK), PREVIEW)
        self.assertEqual(self.calls(server), [("POST", RUN + "/fork?dryRun=1", FORK, True, None, None)])
        self.assertIsNone(server.calls[0]["body"]["preset"])

    def test_preview_fork_takes_no_run_options(self):
        server = self.fixture(responder=lambda _call: json_reply(PREVIEW))
        runs = self.client(server).runs
        with self.assertRaises(TypeError):
            runs.preview_fork(ID, FORK, background=True)
        with self.assertRaises(TypeError):
            runs.preview_fork(ID, FORK, idempotency_key="fork-key")
        with self.assertRaises(TypeError):
            runs.preview_fork(ID)
        self.assertEqual(server.calls, [])

    def test_fork_starts_a_run_and_returns_the_run_and_plan_without_joining(self):
        server = self.fixture([json_reply(FORKED, 201), json_reply(FORKED, 202), json_reply(FORKED, 201),
                               json_reply(FORKED, 202)])
        runs = self.client(server).runs
        self.assertEqual(runs.fork(ID, FORK), FORKED)
        self.assertEqual(runs.fork(ID, FORK, background=True), FORKED)
        self.assertEqual(runs.fork(ID, FORK, idempotency_key="fork-key"), FORKED)
        self.assertEqual(runs.fork(ID, FORK, background=True, idempotency_key="fork-key"), FORKED)
        self.assertEqual(self.calls(server), [
            ("POST", RUN + "/fork", FORK, True, None, None),
            ("POST", RUN + "/fork", FORK, True, ASYNC, None),
            ("POST", RUN + "/fork", FORK, True, None, "fork-key"),
            ("POST", RUN + "/fork", FORK, True, ASYNC, "fork-key")])

    def test_fork_requires_a_body_and_keyword_options(self):
        server = self.fixture(responder=lambda _call: json_reply(FORKED, 201))
        runs = self.client(server).runs
        with self.assertRaises(TypeError):
            runs.fork(ID)
        with self.assertRaises(TypeError):
            runs.fork(ID, FORK, True)
        self.assertEqual(server.calls, [])

    def test_rerun_sends_the_policy_or_an_empty_body_without_joining(self):
        server = self.fixture([json_reply(RUNNING, 201), json_reply(QUEUED, 202), json_reply(RUNNING, 201),
                               json_reply(QUEUED, 202)])
        runs = self.client(server).runs
        self.assertEqual(runs.rerun(ID), RUNNING)
        self.assertEqual(runs.rerun(ID, POLICY, background=True), QUEUED)
        self.assertEqual(runs.rerun(ID, idempotency_key="rerun-key"), RUNNING)
        self.assertEqual(runs.rerun(ID, POLICY, background=True, idempotency_key="rerun-key"), QUEUED)
        self.assertEqual(self.calls(server), [
            ("POST", RUN + "/rerun", {}, True, "respond-early", None),
            ("POST", RUN + "/rerun", POLICY, True, ASYNC, None),
            ("POST", RUN + "/rerun", {}, True, "respond-early", "rerun-key"),
            ("POST", RUN + "/rerun", POLICY, True, ASYNC, "rerun-key")])

    def test_continue_run_sends_the_request_or_an_empty_body_and_background_only(self):
        server = self.fixture([json_reply(RUNNING), json_reply(RUNNING, 202)])
        runs = self.client(server).runs
        self.assertEqual(runs.continue_run(ID), RUNNING)
        self.assertEqual(runs.continue_run(ID, CONTINUE, background=True), RUNNING)
        self.assertEqual(self.calls(server), [
            ("POST", RUN + "/continue", {}, True, None, None),
            ("POST", RUN + "/continue", CONTINUE, True, ASYNC, None)])

    def test_resume_sends_the_decision_and_background_only(self):
        server = self.fixture([json_reply(RUNNING), json_reply(QUEUED, 202)])
        runs = self.client(server).runs
        self.assertEqual(runs.resume(ID, RESUME), RUNNING)
        self.assertEqual(runs.resume(ID, RESUME, background=True), QUEUED)
        self.assertEqual(self.calls(server), [
            ("POST", RUN + "/resume", RESUME, True, None, None),
            ("POST", RUN + "/resume", RESUME, True, ASYNC, None)])
        self.assertIs(server.calls[0]["body"]["approval"]["approved"], True)

    def test_continue_and_resume_take_no_idempotency_key(self):
        server = self.fixture(responder=lambda _call: json_reply(RUNNING))
        runs = self.client(server).runs
        with self.assertRaises(TypeError):
            runs.continue_run(ID, CONTINUE, idempotency_key="continue-key")
        with self.assertRaises(TypeError):
            runs.resume(ID, RESUME, idempotency_key="resume-key")
        with self.assertRaises(TypeError):
            runs.resume(ID)
        with self.assertRaises(TypeError):
            runs.continue_run(ID, CONTINUE, True)
        self.assertEqual(server.calls, [])

    def test_refusals_raise_remote_agent_error(self):
        server = self.fixture([
            refusal(404, "entry_not_found", "No entry has the id \"nope\""),
            refusal(403, "forbidden", "Entry schemas are not shown here."),
            refusal(404, "not_found", "No run has the id \"r_missing\"", {"runId": "r_missing"}),
            refusal(404, "not_found", "No checkpoint has the id \"cp_missing\""),
            refusal(400, "invalid_request", "fork request checkpointId must be a non-empty string", {"field": "checkpointId"}),
            refusal(422, "fork_child_level", "Forks start at the parent level."),
            refusal(400, "invalid_request", "rerun policy cannot set input"),
            refusal(400, "invalid_request", "continue request checkpointId must be a string"),
            refusal(400, "invalid_request", "resume request checkpointId must be a non-empty string"),
            Reply(401)])
        client = self.client(server)
        runs = client.runs
        self.error(lambda: client.graph("nope", xray=1), "entry_not_found", 404)
        self.error(lambda: client.schemas(ID), "forbidden", 403)
        missing = self.error(lambda: runs.checkpoints("r_missing", limit=2), "not_found", 404)
        self.assertEqual(str(missing), "No run has the id \"r_missing\"")
        self.assertEqual(missing.details, {"runId": "r_missing"})
        self.error(lambda: runs.checkpoint(ID, "cp_missing"), "not_found", 404)
        bad = self.error(lambda: runs.preview_fork(ID, {"checkpointId": ""}), "invalid_request", 400)
        self.assertEqual(bad.details, {"field": "checkpointId"})
        self.error(lambda: runs.fork(ID, {**FORK, "ns": ["research"]}, idempotency_key="fork-key"), "fork_child_level", 422)
        self.error(lambda: runs.rerun(ID, {"input": {}}), "invalid_request", 400)
        self.error(lambda: runs.continue_run(ID, {"checkpointId": 2}, background=True), "invalid_request", 400)
        self.error(lambda: runs.resume(ID, {"checkpointId": ""}), "invalid_request", 400)
        self.masked(self.error(lambda: runs.fork(ID, FORK), "unauthorized", 401))
        self.assertEqual(len(server.calls), 10)
        self.calls(server)

    def test_requests_are_never_automatically_retried(self):
        actions = {"graph": lambda c: c.graph(ID, xray=1),
                   "schemas": lambda c: c.schemas(ID),
                   "checkpoints": lambda c: c.runs.checkpoints(ID, limit=1),
                   "checkpoint": lambda c: c.runs.checkpoint(ID, ID),
                   "preview_fork": lambda c: c.runs.preview_fork(ID, FORK),
                   "fork": lambda c: c.runs.fork(ID, FORK, idempotency_key="fork-key"),
                   "rerun": lambda c: c.runs.rerun(ID, idempotency_key="rerun-key"),
                   "continue_run": lambda c: c.runs.continue_run(ID),
                   "resume": lambda c: c.runs.resume(ID, RESUME, background=True)}
        for kind, action in actions.items():
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(kind=kind, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(RUNNING)])
                    self.error(lambda: action(self.client(server)), "http_503" if failure == "http" else "network_error",
                               503 if failure == "http" else None)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(TimeTravelContracts(name) for name in sorted(TimeTravelContracts.__dict__)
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
