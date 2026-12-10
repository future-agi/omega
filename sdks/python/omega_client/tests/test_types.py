"""Typed views and the multitask strategy option, over deterministic loopback HTTP.

The typed views are checked by reading the module, not by running a type
checker. The multitask strategy cases are protocol simulation against the run
routes, not a native-agent acceptance test. No model or external API is used.
"""

import argparse
import collections.abc
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import typing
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
sse_reply = _helpers.sse_reply
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult
BASE_PATH, TOKEN, RUN_BODY, END, SRC = _helpers.BASE_PATH, _helpers.TOKEN, _helpers.RUN_BODY, _helpers.END, _helpers.SRC

# The JavaScript client's literal sets, copied by hand from packages/sdk/src/remote/types.ts, in its order.
RUN_STATUS = ("succeeded", "failed", "waiting", "running", "paused", "interrupted", "cancelled", "queued")
STREAM_MODE = ("values", "updates", "messages", "messages-tuple", "custom", "debug", "events", "tasks", "checkpoints")
MULTITASK_STRATEGY = ("reject", "enqueue", "interrupt", "rollback")
CANCEL_ACTION = ("interrupt", "rollback")
THREAD_STATUS = ("idle", "busy", "waiting", "paused", "interrupted", "error")

VIEWS = ("ServerInfo", "Entry", "EntryList",
         "AssistantRef", "AssistantConfig", "AssistantVersion", "Assistant", "AssistantCatalog",
         "AssistantDiff", "AssistantDeleted",
         "ThreadRun", "ThreadTtl", "Thread", "ThreadList", "ThreadDeleted", "ThreadState",
         "RunState", "CheckpointState", "Checkpoint", "HistoryPage", "CheckpointPage",
         "RunStep", "RunPolicyView", "Run", "RunListItem", "RunList", "RunRequest",
         "Interrupt", "InterruptList", "InterruptResolved",
         "Cron", "CronCreate", "CronList", "CronDeleted",
         "StoreItem", "StoreSearchItem", "StoreSearchResult", "StoreDeleted",
         "StreamPart", "ModeFrame", "ForkPlan", "ForkPreview", "ForkResult")

# Unused port: these tests read methods off a client and never send a request with it.
OFFLINE = "http://127.0.0.1:9"


def strategy_responder(call):
    if call["method"] == "POST":
        status = "running" if call["headers"].get("prefer") == "respond-async" else "succeeded"
        return json_reply(run_record("r1", status), 202 if status == "running" else 200)
    return sse_reply(END)


class TypedViewContracts(_helpers.RemoteClientTests):
    def types(self):
        return importlib.import_module("omega_client.types")

    def runs(self, server):
        return self.client(server).runs

    def stream(self, runs, body, **options):
        stream = runs.stream(body, reconnect_delay=0, idle_timeout=0.5, **options)
        self.addCleanup(stream.close)
        list(stream)
        return stream

    def test_types_module_names_every_view_as_a_typed_dict(self):
        types = self.types()
        for name in VIEWS:
            with self.subTest(name=name):
                self.assertTrue(typing.is_typeddict(getattr(types, name, None)), f"omega_client.types.{name}")
        from omega_client.types import Thread, Run, RunState, ThreadState, Assistant, Interrupt, Cron, CronList, StoreItem, StoreSearchResult
        self.assertIs(Run, types.Run)
        self.assertIs(sys.modules["omega_client"].types, types)

    def test_literal_values_equal_the_javascript_sets(self):
        types = self.types()
        for name, expected in (("RunStatus", RUN_STATUS), ("StreamMode", STREAM_MODE),
                               ("MultitaskStrategy", MULTITASK_STRATEGY), ("CancelAction", CANCEL_ACTION),
                               ("ThreadStatus", THREAD_STATUS)):
            with self.subTest(name=name):
                alias = getattr(types, name)
                self.assertIs(typing.get_origin(alias), typing.Literal)
                self.assertEqual(typing.get_args(alias), expected)

    def test_required_and_optional_keys_follow_the_wire_views(self):
        types = self.types()
        expected = {
            "Run": ({"id", "workflowId", "traceId", "status", "createdAt", "updatedAt", "startedAt", "endedAt",
                     "output", "supersteps", "steps", "checkpoints", "threadId", "entryId"},
                    {"approvals", "metadata", "lastCheckpointId", "pause", "policy", "preset", "lineage", "stopReason"}),
            "RunListItem": ({"id", "workflowId", "status", "createdAt", "updatedAt", "lastCheckpointId", "threadId", "entryId"},
                            {"project"}),
            "Thread": ({"id", "entryId", "name", "metadata", "status", "runs", "runCount", "lastRunId",
                        "lastRunStatus", "createdAt", "updatedAt"}, {"ttl", "extracted"}),
            "RunState": ({"runId", "threadId", "status", "checkpointId", "phase", "superstep", "values", "next",
                          "completed", "output"}, set()),
            "ThreadState": ({"threadId", "runId", "state"}, {"subgraphs", "subgraphsUnavailable"}),
            "Cron": ({"id", "schedule", "timezone", "entry", "threadId", "paused", "nextRunAt", "lastRunAt",
                      "lastRunId", "lastSkippedAt", "createdAt", "createdBy"},
                     {"newThread", "onRunCompleted", "webhook", "endTime"}),
            "CronList": ({"crons", "limit"}, set()),
            "StoreItem": ({"namespace", "key", "value", "expiresAt", "created_at", "updated_at"}, set()),
            "StoreSearchResult": ({"mode", "items"}, set()),
            # An older server omits `incarnation`, so it is an optional key.
            "Assistant": ({"id", "entryId", "name", "description", "activeVersion", "latestVersion", "default", "createdAt",
                           "updatedAt", "versions"}, {"incarnation"}),
            "AssistantDiff": ({"protocol", "presetId", "from", "to", "changes"}, set()),
            "StreamPart": ({"event", "id", "data"}, set()),
            "RunRequest": ({"input"}, {"entry", "preset", "metadata", "breakpoints", "sessionId", "userId",
                                       "workspaceId", "multitaskStrategy", "onDisconnect", "afterSeconds",
                                       "durability", "ifNotExists", "webhook", "webhookContext"}),
            "RunEvent": ({"noticeId", "attempt", "event", "state", "code", "webhookStatus"}, set()),
            "RunPolicyView": ({"multitaskStrategy", "onDisconnect", "afterSeconds", "durability", "startAfter",
                               "rerunOf"}, {"cancellationReason", "cancellationMessage", "webhook", "runEvents",
                                           "runEventsHeld"}),
        }
        for name, (required, optional) in expected.items():
            with self.subTest(name=name):
                view = getattr(types, name)
                self.assertEqual(set(view.__required_keys__), required)
                self.assertEqual(set(view.__optional_keys__), optional)
        hints = typing.get_type_hints(types.RunRequest)
        self.assertEqual(hints["multitaskStrategy"], types.MultitaskStrategy)
        self.assertEqual(hints["ifNotExists"], typing.Literal["create", "reject"])
        self.assertEqual(typing.get_type_hints(types.Run)["status"], types.RunStatus)
        self.assertIs(typing.get_type_hints(types.Run)["policy"], types.RunPolicyView)
        policy = typing.get_type_hints(types.RunPolicyView)
        self.assertEqual(policy["multitaskStrategy"], typing.Optional[types.MultitaskStrategy])
        self.assertEqual(policy["cancellationReason"], typing.Literal["interrupted", "studio_restart_before_start",
                                                                   "studio_restart_queued"])
        self.assertEqual(policy["cancellationMessage"], str)
        self.assertEqual(policy["webhook"], typing.Literal[True])
        self.assertEqual(policy["runEvents"], typing.List[types.RunEvent])
        self.assertIs(policy["runEventsHeld"], str)
        self.assertIn("RunPolicyView", types.__all__)

    def test_py_typed_ships_in_the_package(self):
        package = SRC / "omega_client"
        self.assertTrue((package / "py.typed").is_file())
        self.assertEqual((package / "py.typed").read_bytes(), b"")
        try:
            import tomllib
        except ImportError:
            self.skipTest("tomllib needs Python 3.11")
        config = tomllib.loads((SRC.parent / "pyproject.toml").read_text(encoding="utf-8"))
        self.assertIn("py.typed", config["tool"]["setuptools"]["package-data"]["omega_client"])

    def test_public_methods_return_the_typed_views(self):
        types = self.types()
        module = importlib.import_module("omega_client")
        client = self.connect(OFFLINE, TOKEN)
        table = {
            module.Client: {"info": types.ServerInfo, "entries": types.EntryList},
            type(client.assistants): {"list": types.AssistantCatalog, "get": types.Assistant, "create": types.Assistant,
                                      "create_version": types.Assistant, "activate": types.Assistant,
                                      "diff": types.AssistantDiff, "set_default": types.AssistantCatalog,
                                      "delete": types.AssistantDeleted},
            type(client.interrupts): {"list": types.InterruptList, "get": types.Interrupt,
                                      "resolve": types.InterruptResolved},
            type(client.threads): {"create": types.Thread, "list": typing.Union[types.ThreadList, types.ThreadSelectedList], "get": types.Thread,
                                   "update": types.Thread, "delete": types.ThreadDeleted, "state": types.ThreadState,
                                   "history": types.HistoryPage, "copy": types.Thread, "stream": module.EventStream},
            type(client.runs): {"create": types.Run, "wait": types.Run, "stream": module.EventStream,
                                "join_stream": module.EventStream, "get": types.Run, "list": typing.Union[types.RunList, typing.List[types.RunListItem]],
                                "join": types.Run, "cancel": types.Run, "state": types.RunState,
                                "rerun": types.Run, "continue_run": types.Run, "resume": types.Run,
                                "checkpoints": types.CheckpointPage, "checkpoint": types.CheckpointState,
                                "preview_fork": types.ForkPreview, "fork": types.ForkResult},
            type(client.store): {"put_item": types.StoreItem, "get_item": types.StoreItem,
                                 "delete_item": types.StoreDeleted, "search_items": types.StoreSearchResult,
                                 "list_namespaces": typing.List[typing.List[str]]},
            type(client.crons): {"create": types.Cron, "create_for_thread": types.Cron, "list": types.CronList,
                                 "get": types.Cron, "pause": types.Cron, "resume": types.Cron,
                                 "delete": types.CronDeleted},
        }
        for owner, methods in table.items():
            for name, expected in methods.items():
                with self.subTest(owner=owner.__name__, method=name):
                    self.assertEqual(typing.get_type_hints(getattr(owner, name))["return"], expected)
        parts = typing.get_type_hints(module.EventStream.__iter__)["return"]
        self.assertIs(typing.get_origin(parts), collections.abc.Iterator)
        self.assertEqual(typing.get_args(parts), (module.StreamPart,))
        self.assertEqual(typing.get_type_hints(module.connect)["return"], module.Client)

    def test_the_client_names_its_resources_and_a_run_stream_its_run(self):
        types = self.types()
        module = importlib.import_module("omega_client")
        client = self.connect(OFFLINE, TOKEN)
        hints = typing.get_type_hints(module.Client)
        for name in ("threads", "runs", "assistants", "interrupts", "store", "crons"):
            with self.subTest(name=name):
                self.assertIs(hints[name], type(getattr(client, name)))
        self.assertIs(hints["url"], str)
        stream = typing.get_type_hints(module.EventStream)
        self.assertIs(stream["run"], types.Run)
        self.assertEqual(stream["last_event_id"], typing.Optional[str])
        # Annotations only: a stream not started by runs.stream has no run.
        self.assertFalse(hasattr(client.runs.join_stream("r1"), "run"))

    def test_multitask_strategy_reaches_the_body_of_create_wait_and_stream(self):
        for strategy in MULTITASK_STRATEGY:
            with self.subTest(strategy=strategy):
                body = {**RUN_BODY, "metadata": {"note": "Hello café"}}
                given = json.loads(json.dumps(body))
                server = self.fixture(responder=strategy_responder)
                runs = self.runs(server)
                self.assertEqual(runs.create(body, multitask_strategy=strategy)["status"], "running")
                self.assertEqual(runs.create(body, thread_id="t/1", idempotency_key="k1",
                                             multitask_strategy=strategy)["status"], "running")
                self.assertEqual(runs.wait(body, thread_id="t/1", multitask_strategy=strategy)["status"], "succeeded")
                stream = self.stream(runs, body, thread_id="t/1", stream_mode="values", multitask_strategy=strategy)
                self.assertEqual(stream.run["id"], "r1")
                sent = {**given, "multitaskStrategy": strategy}
                self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
                    ("POST", BASE_PATH + "/studio/v1/runs", sent),
                    ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/runs", sent),
                    ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/runs", sent),
                    ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/runs", sent),
                    ("GET", BASE_PATH + "/studio/v1/runs/r1/stream?streamMode=values", None)])
                self.assertEqual([call["headers"].get("prefer") for call in server.calls],
                                 ["respond-async", "respond-async", "respond-early", "respond-async", None])
                self.assertEqual(server.calls[1]["headers"].get("idempotency-key"), "k1")
                # The caller's body is never changed.
                self.assertEqual(body, given)
                self.assertNotIn("multitaskStrategy", body)

    def test_none_sends_the_body_as_given(self):
        server = self.fixture(responder=strategy_responder)
        runs = self.runs(server)
        held = {**RUN_BODY, "multitaskStrategy": "enqueue"}
        runs.create(RUN_BODY, multitask_strategy=None)
        runs.wait(held, multitask_strategy=None)
        self.stream(runs, RUN_BODY, multitask_strategy=None)
        self.assertEqual([call["body"] for call in server.calls], [RUN_BODY, held, RUN_BODY, None])

    def test_an_invalid_multitask_strategy_is_refused_before_any_request(self):
        for value in ("queue", "Reject", "", " enqueue", 1, True, ["enqueue"], {"enqueue": True}):
            for method in ("create", "wait", "stream"):
                with self.subTest(value=value, method=method):
                    server = self.fixture(responder=strategy_responder)
                    runs = self.runs(server)
                    call = {"create": lambda: runs.create(RUN_BODY, multitask_strategy=value),
                            "wait": lambda: runs.wait(RUN_BODY, thread_id="t1", multitask_strategy=value),
                            "stream": lambda: runs.stream(RUN_BODY, multitask_strategy=value)}[method]
                    self.masked(self.error(call, "invalid_request"))
                    self.assertEqual(server.calls, [])

    def test_a_body_that_sets_multitask_strategy_too_is_refused_before_any_request(self):
        for held in ("enqueue", "reject", None):
            for method in ("create", "wait", "stream"):
                with self.subTest(held=held, method=method):
                    body = {**RUN_BODY, "multitaskStrategy": held}
                    server = self.fixture(responder=strategy_responder)
                    runs = self.runs(server)
                    call = {"create": lambda: runs.create(body, multitask_strategy="enqueue"),
                            "wait": lambda: runs.wait(body, multitask_strategy="enqueue"),
                            "stream": lambda: runs.stream(body, thread_id="t1", multitask_strategy="enqueue")}[method]
                    self.error(call, "invalid_request")
                    self.assertEqual(server.calls, [])
                    self.assertEqual(body, {**RUN_BODY, "multitaskStrategy": held})

    def test_leaving_multitask_strategy_out_changes_nothing(self):
        server = self.fixture(responder=strategy_responder)
        runs = self.runs(server)
        held = {**RUN_BODY, "multitaskStrategy": "rollback"}
        runs.create(RUN_BODY)
        runs.create(held, thread_id="t/1")
        runs.wait(RUN_BODY)
        runs.wait(held, thread_id="t/1")
        self.stream(runs, held, stream_mode=["values", "updates"])
        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
            ("POST", BASE_PATH + "/studio/v1/runs", RUN_BODY),
            ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/runs", held),
            ("POST", BASE_PATH + "/studio/v1/runs", RUN_BODY),
            ("POST", BASE_PATH + "/studio/v1/threads/t%2F1/runs", held),
            ("POST", BASE_PATH + "/studio/v1/runs", held),
            ("GET", BASE_PATH + "/studio/v1/runs/r1/stream?streamMode=values,updates", None)])
        self.assertEqual([call["headers"].get("prefer") for call in server.calls],
                         ["respond-async", "respond-async", "respond-early", "respond-early", "respond-async", None])


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(TypedViewContracts(name) for name in sorted(TypedViewContracts.__dict__)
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
