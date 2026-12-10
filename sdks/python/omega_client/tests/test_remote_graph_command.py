"""LangGraph's Command on RemoteGraph invoke and stream over deterministic loopback HTTP.

{"resume": value}, or a langgraph.types.Command when langgraph is loaded (with update and goto too), resumes the waiting
run of the thread named by configurable.thread_id through runs.wait / runs.stream. Refusals make no request. These are
protocol simulations, not native-agent, LangGraph or hosted acceptance tests.
"""

import argparse
import asyncio
from collections.abc import Mapping
from dataclasses import dataclass
import importlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import types
import unittest


HERE = Path(__file__).resolve().parent
sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("omega_client_contract_helpers", HERE / "test_client.py")
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply, sse_reply, frame, JsonResult = _helpers.json_reply, _helpers.sse_reply, _helpers.frame, _helpers.JsonResult
BASE = _helpers.BASE_PATH

THREAD = "t 1/x"
CONFIG = {"configurable": {"thread_id": THREAD}}
LIST = BASE + "/studio/v1/interrupts?status=pending&threadId=t+1%2Fx"
RESOLVE = BASE + "/studio/v1/interrupts/int%201/resolve"
RESUME = {"plan": "pro", "seats": 3, "note": "é /?#"}
RUNNING = {"id": "run 1", "status": "running", "threadId": THREAD, "output": None}
DONE = {"id": "run 1", "status": "succeeded", "threadId": THREAD, "output": {"plan": "pro"}}
WAITING = {"id": "run 1", "status": "waiting", "threadId": THREAD, "output": None, "approvals": [{"id": "a1"}]}
END = frame("studio.end", {"kind": "studio.end", "runId": "run 1", "status": "succeeded"})
NO_THREAD = "A Command resumes the thread named by configurable.thread_id: supply one."
PARENT = "command.graph is not sent by a client: Command.PARENT is returned by a node inside a graph to reach its parent graph."
NEEDS_RESUME = "command needs resume, update or goto: resume answers the thread's waiting interrupt."


def pending(interrupt_id):
    return {"id": interrupt_id, "runId": "run 1", "threadId": THREAD, "entryId": "wait-answer", "workflowId": "wait-answer",
            "kind": "wait", "nodeId": "plan", "label": None, "key": "plan-change", "checkpointId": "cp-1", "reason": "Which plan?",
            "input": None, "answerSchema": None, "decisions": ["answer"], "status": "pending",
            "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-01T00:00:00.000Z", "expiresAt": None, "resolution": None}


def list_of(*interrupts):
    return {"interrupts": list(interrupts), "pending": len(interrupts), "lastEventId": None}


def resolved_with(run):
    return {"interrupt": {**pending("int 1"), "status": "resolved"}, "receipt": {"id": "rcpt-1"}, "run": run}


@dataclass
class Command:
    """The shape of langgraph.types.Command: graph, update and resume default to None, goto to ()."""
    graph: object = None
    update: object = None
    resume: object = None
    goto: object = ()
    PARENT = "__parent__"


class CountingCommand(Command):
    """Counts reads of the four Command fields."""

    def __getattribute__(self, name):
        if name in ("graph", "update", "resume", "goto"):
            reads = object.__getattribute__(self, "__dict__").setdefault("_reads", {})
            reads[name] = reads.get(name, 0) + 1
        return object.__getattribute__(self, name)


class OnceMapping(Mapping):
    """A Mapping that counts item reads."""

    def __init__(self, data):
        self._data, self.reads = dict(data), {}

    def __getitem__(self, key):
        self.reads[key] = self.reads.get(key, 0) + 1
        return self._data[key]

    def __iter__(self):
        return iter(self._data)

    def __len__(self):
        return len(self._data)


class RemoteGraphCommandContracts(_helpers.RemoteClientTests):
    def setUp(self):
        super().setUp()
        # LangGraph is not installed here: a stand-in langgraph.types module is loaded, as importing langgraph would.
        langgraph, lg_types = types.ModuleType("langgraph"), types.ModuleType("langgraph.types")
        lg_types.Command, langgraph.types = Command, lg_types
        saved = {name: sys.modules.get(name) for name in ("langgraph", "langgraph.types")}
        sys.modules.update({"langgraph": langgraph, "langgraph.types": lg_types})

        def restore():
            for name, module in saved.items():
                if module is None: sys.modules.pop(name, None)
                else: sys.modules[name] = module
        self.addCleanup(restore)

    def graph(self, server, **options):
        return importlib.import_module("omega_client").RemoteGraph(self.client(server), **options)

    def wire(self, server):
        return [(call["method"], call["path"]) for call in server.calls]

    def message(self, operation, code="invalid_request"):
        return str(self.error(operation, code))

    def test_invoke_with_resume_answers_the_waiting_interrupt_and_returns_the_output(self):
        for async_ in (False, True):
            with self.subTest(async_=async_):
                server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING)), json_reply(DONE)])
                # An assistant would be looked up for a new run; a resume carries on the waiting run instead.
                graph = self.graph(server, assistant="support", config={"metadata": {"source": "app"}})
                result = asyncio.run(graph.ainvoke({"resume": RESUME}, CONFIG)) if async_ else graph.invoke({"resume": RESUME}, CONFIG)
                self.assertEqual(result, {"plan": "pro"})
                self.assertEqual(self.wire(server), [("GET", LIST), ("POST", RESOLVE), ("GET", BASE + "/studio/v1/runs/run%201/join")])
                self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": RESUME})
                self.assertIsNone(server.calls[1]["headers"].get("prefer"))

    def test_resuming_returns_the_runs_final_output_not_the_wait_nodes_record(self):
        # The resolve answers with a run whose output (the graph's final state) differs from the wait node's interrupt record.
        final = {"plan": "pro", "seats": 3, "invoice": "inv-9"}
        for async_ in (False, True):
            for status_path in ("resolve", "join"):
                with self.subTest(async_=async_, via=status_path):
                    settled = {**DONE, "output": final}
                    if status_path == "resolve":
                        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(settled))])
                    else:
                        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING)), json_reply(settled)])
                    graph = self.graph(server)
                    result = asyncio.run(graph.ainvoke({"resume": RESUME}, CONFIG)) if async_ else graph.invoke({"resume": RESUME}, CONFIG)
                    self.assertEqual(result, final)
                    self.assertNotEqual(result, pending("int 1"))

    def test_invoke_takes_a_langgraph_command_and_reads_each_field_once(self):
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(DONE))])
        command = CountingCommand(resume=RESUME)
        self.assertEqual(self.graph(server).invoke(command, CONFIG), {"plan": "pro"})
        self.assertEqual(command.__dict__["_reads"], {"graph": 1, "update": 1, "resume": 1, "goto": 1})
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": RESUME})

    def test_a_mapping_command_is_read_once_item_by_item(self):
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(DONE))])
        command = OnceMapping({"resume": RESUME})
        self.assertEqual(self.graph(server).invoke(command, CONFIG), {"plan": "pro"})
        self.assertEqual(command.reads, {"resume": 1})

    def test_a_resumed_run_that_waits_again_returns_the_interrupt_shape_with_the_thread_from_with_config(self):
        server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(WAITING)), json_reply(list_of())])
        graph = self.graph(server).with_config(CONFIG)
        self.assertEqual(graph.invoke({"resume": 0}), {"__interrupt__": [{"id": "a1", "value": None}], "run_id": "run 1"})
        self.assertEqual(server.calls[1]["body"], {"decision": "answer", "answer": 0})

    def test_a_waiting_run_returns_its_list_else_its_approvals_else_its_pause_else_nothing(self):
        pause = {"nodeId": "answer", "kind": "wait", "resumeKey": "answer", "input": {"ask": "plan?"}}
        row = {**pending("int 7"), "input": {"ask": "listed?"}}
        own = {"id": "a1", "input": {"a": 1}}
        for fields, rows, expected in (({"approvals": [own], "pause": pause}, [row], [{"id": "int 7", "value": {"ask": "listed?"}}]),
                                       ({"approvals": [own], "pause": pause}, [], [{"id": "a1", "value": {"a": 1}}]),
                                       ({"approvals": [], "pause": pause}, [], [{"id": None, "value": {"ask": "plan?"}}]),
                                       ({"pause": pause}, [], [{"id": None, "value": {"ask": "plan?"}}]), ({}, [], [])):
            record = {"id": "run 1", "status": "waiting", "threadId": None, "output": None, **fields}
            for how in ("invoke", "ainvoke", "batch", "abatch"):
                with self.subTest(fields=fields, rows=len(rows), how=how):
                    # The list of pending interrupts is read first; the run's own approvals and pause answer when it has no row.
                    graph = self.graph(self.fixture([json_reply(record), json_reply(list_of(*rows))]))
                    call = getattr(graph, how)
                    result = call(["hi"] if "batch" in how else "hi")
                    result = asyncio.run(result) if how.startswith("a") else result
                    interrupt = {"__interrupt__": expected, "run_id": "run 1"}
                    self.assertEqual(result, [interrupt] if "batch" in how else interrupt)

    def test_stream_and_astream_resolve_in_the_background_and_stream_the_resumed_run(self):
        for async_ in (False, True):
            with self.subTest(async_=async_):
                server = self.fixture([json_reply(list_of(pending("int 1"))), json_reply(resolved_with(RUNNING), 202), sse_reply(END)])
                graph = self.graph(server, entry="wait-answer")
                if async_:
                    async def collect():
                        return [part async for part in graph.astream(Command(resume=RESUME), CONFIG, stream_mode="updates")]
                    parts = asyncio.run(collect())
                else:
                    parts = list(graph.stream({"resume": RESUME}, CONFIG, stream_mode="updates"))
                self.assertEqual([part["event"] for part in parts], ["studio.end"])
                self.assertEqual(self.wire(server), [("GET", LIST), ("POST", RESOLVE),
                                                     ("GET", BASE + "/studio/v1/runs/run%201/stream?streamMode=updates")])
                self.assertEqual(server.calls[1]["headers"].get("prefer"), "respond-async")

    def test_a_command_without_a_thread_is_refused_before_any_request(self):
        server = self.fixture()
        graph = self.graph(server, entry="wait-answer")
        for command in ({"resume": 1}, Command(resume=1)):
            for config in (None, {"configurable": {"thread_id": None}}):
                self.assertEqual(self.message(lambda: graph.invoke(command, config)), NO_THREAD)
                self.assertEqual(self.message(lambda: list(graph.stream(command, config))), NO_THREAD)
                self.assertEqual(self.message(lambda: asyncio.run(graph.ainvoke(command, config))), NO_THREAD)
        self.assertEqual(server.calls, [])

    def test_graph_is_refused_with_the_client_message_before_any_request(self):
        server = self.fixture()
        graph = self.graph(server, entry="wait-answer")
        for command in ({"resume": 1, "graph": "__parent__"}, Command(resume=1, graph=Command.PARENT), Command(goto="x", graph=Command.PARENT)):
            for config in (CONFIG, None):
                with self.subTest(command=command, config=config):
                    self.assertEqual(self.message(lambda: graph.invoke(command, config)), PARENT)
                    self.assertEqual(self.message(lambda: list(graph.stream(command, config))), PARENT)
        self.assertEqual(server.calls, [])

    def test_update_and_goto_go_in_the_thread_run_request_through_invoke_and_stream(self):
        class Send:
            def __init__(self, node, arg):
                self.node, self.arg = node, arg
        cases = [({"resume": 1, "update": {"a": 1}}, {"resume": 1, "update": {"a": 1}}),
                 (Command(goto="final"), {"goto": "final"}),
                 (Command(resume=1, update={"a": 1}, goto=["x", Send("side", {"topic": "cats"})]),
                  {"resume": 1, "update": {"a": 1}, "goto": ["x", {"node": "side", "input": {"topic": "cats"}}]})]
        for command, sent in cases:
            with self.subTest(command=command):
                server = self.fixture([json_reply(DONE)])
                self.assertEqual(self.graph(server).invoke(command, CONFIG), DONE["output"])
                self.assertEqual(self.wire(server), [("POST", BASE + "/studio/v1/threads/t%201%2Fx/runs")])
                self.assertEqual(server.calls[0]["body"], {"command": sent})
                server = self.fixture([json_reply(RUNNING, 202), sse_reply(END)])
                list(self.graph(server).stream(command, CONFIG))
                self.assertEqual(server.calls[0]["body"], {"command": sent})
                server = self.fixture()
                self.assertEqual(self.message(lambda: self.graph(server).invoke(command, None)), NO_THREAD)
                self.assertEqual(server.calls, [])

    def test_a_command_with_other_input_or_without_an_answer_is_refused_before_any_request(self):
        server = self.fixture()
        graph = self.graph(server)
        self.assertEqual(self.message(lambda: graph.invoke({"resume": 1, "ticket": "a-1", "note": "x"}, CONFIG)),
                         "Send input or a Command, not both: an input with resume is read as a Command, and this one also has "
                         "ticket, note. To start a run with this input, call client.runs.wait or client.runs.stream.")
        for command in ({"resume": 1, "update": {"a": 1}, "ticket": "a-1"}, {"resume": 1, "goto": "x", "ticket": "a-1"}):
            self.assertIn("also has ticket.", self.message(lambda: graph.invoke(command, CONFIG)))
        self.assertTrue(self.message(lambda: list(graph.stream({"resume": 1, "ticket": "a-1"}, CONFIG)))
                        .startswith("Send input or a Command, not both"))
        # LangGraph's Command() and Command(resume=None) carry no answer; {"resume": None} is refused by the client as the server refuses it.
        for command in (Command(), Command(resume=None)):
            self.assertEqual(self.message(lambda: graph.invoke(command, CONFIG)), NEEDS_RESUME)
        self.assertEqual(server.calls, [])

    def test_batch_refuses_a_command_among_its_inputs_before_any_request(self):
        server = self.fixture()
        graph = self.graph(server, entry="echo")
        for inputs in (["first", {"resume": 1}], [Command(resume=1)]):
            for async_ in (False, True):
                operation = (lambda: asyncio.run(graph.abatch(inputs, CONFIG, return_exceptions=True))) if async_ else \
                    (lambda: graph.batch(inputs, CONFIG, return_exceptions=True))
                self.assertEqual(self.message(operation),
                                 f"batch input {len(inputs) - 1} is a Command: batch starts a new run for each input, and a Command "
                                 "answers one thread's waiting interrupt and is not deduplicated across retries. "
                                 "Resume the thread with invoke or stream.")
        self.assertEqual(server.calls, [])

    def test_batch_reads_an_iterable_of_inputs_once(self):
        for async_ in (False, True):
            with self.subTest(async_=async_):
                server = self.fixture([json_reply({**DONE, "output": 1}), json_reply({**DONE, "output": 2})])
                graph = self.graph(server, entry="echo")
                inputs = (value for value in ({"a": 1}, {"b": 2}))
                result = asyncio.run(graph.abatch(inputs)) if async_ else graph.batch(inputs)
                self.assertEqual(result, [1, 2])
                self.assertEqual([call["body"] for call in server.calls], [{"input": {"a": 1}, "entry": "echo"},
                                                                         {"input": {"b": 2}, "entry": "echo"}])

    def test_plain_inputs_send_exactly_the_requests_they_sent_before(self):
        for value in ("hi", None, 7, ["resume"], {"ticket": "a-1"}, {"update": {"a": 1}, "goto": "final"}):
            with self.subTest(value=value):
                server = self.fixture([json_reply({**DONE, "output": "ok"})])
                self.assertEqual(self.graph(server, entry="echo").invoke(value, CONFIG), "ok")
                self.assertEqual(self.wire(server), [("POST", BASE + "/studio/v1/threads/t%201%2Fx/runs")])
                self.assertEqual(server.calls[0]["body"], {"input": value, "entry": "echo"})

    def test_langgraph_is_not_imported_by_the_client(self):
        program = ("import sys; sys.path.insert(0, sys.argv[1]); import omega_client; from omega_client import RemoteGraph; "
                   "print(any(name == 'langgraph' or name.startswith('langgraph.') for name in sys.modules))")
        source = str(Path(importlib.import_module("omega_client").__file__).resolve().parent.parent)
        result = subprocess.run([sys.executable, "-I", "-c", program, source], capture_output=True, text=True, check=True)
        self.assertEqual(result.stdout.strip(), "False")


def new_suite():
    # Do not run inherited contracts a second time under discovery or script invocation.
    return unittest.TestSuite(RemoteGraphCommandContracts(name) for name in sorted(RemoteGraphCommandContracts.__dict__)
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
