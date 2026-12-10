"""The Python client's LangGraph forms that mirror the JavaScript client, over deterministic loopback HTTP; no live providers.

get_state interrupt ids beyond a plain wait (a bridged interrupt, one or in parallel, an approval, a wait that came back),
command.resume keyed by those ids, get_history and threads.search as lists, and checkpoint_map {} on every reference built here.
"""
import argparse
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import urlsplit

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("shapes_r6_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply

BASE = _helpers.BASE_PATH
REF = {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "c9", "checkpoint_map": {}}


def row(interrupt_id, key, kind="wait"):
    return {"id": interrupt_id, "runId": "r1", "kind": kind, "key": key, "status": "pending"}


def view(*interrupts):
    return {"values": {}, "next": [], "interrupts": list(interrupts)}


def state_of(waiting, native=None):
    body = {"threadId": "t1", "runId": "r1", "state": {"runId": "r1", "threadId": "t1", "status": "waiting", "checkpointId": "cp2",
            "phase": "waiting", "superstep": 1, "values": {}, "next": [], "completed": [], "output": {"waiting": waiting}}}
    return body if native is None else {**body, "native": native}


class ShapesR6(_helpers.RemoteClientTests):
    def interrupts(self, waiting, rows, native=None):
        def reply(call):
            return json_reply({"interrupts": rows} if "/interrupts" in call["path"] else state_of(waiting, native))
        server = self.fixture(responder=reply)
        return self.client(server).threads.get_state("t1")["interrupts"]

    # Item 1: interrupt ids
    def test_a_bridged_single_interrupt_is_the_native_value_with_the_row_id(self):
        found = self.interrupts({"kind": "interrupt", "value": {"question": "ok?"}}, [row("r1:wait:langgraph:id:lg1", "langgraph:id:lg1")],
                                view({"value": {"question": "ok?"}, "id": "lg1"}))
        self.assertEqual(found, [{"value": {"question": "ok?"}, "id": "r1:wait:langgraph:id:lg1"}])

    def test_a_bridged_pair_is_one_entry_each_with_and_without_the_native_view(self):
        waiting = {"kind": "interrupt", "value": [{"id": "a", "value": {"question": "first?"}}, {"id": "b", "value": {"question": "second?"}}]}
        rows = [row("r1:wait:langgraph:id:b", "langgraph:id:b"), row("r1:wait:langgraph:id:a", "langgraph:id:a")]
        expected = [{"value": {"question": "first?"}, "id": "r1:wait:langgraph:id:a"}, {"value": {"question": "second?"}, "id": "r1:wait:langgraph:id:b"}]
        native = view({"value": {"question": "first?"}, "id": "a"}, {"value": {"question": "second?"}, "id": "b"})
        self.assertEqual(self.interrupts(waiting, rows, native), expected)
        self.assertEqual(self.interrupts(waiting, rows), expected)

    def test_a_single_bridged_interrupt_without_a_native_view_takes_the_runs_one_langgraph_row(self):
        found = self.interrupts({"kind": "interrupt", "value": {"question": "ok?"}}, [row("r1:wait:langgraph:id:lg1", "langgraph:id:lg1")])
        self.assertEqual(found, [{"value": {"question": "ok?"}, "id": "r1:wait:langgraph:id:lg1"}])

    def test_approvals_waiting_together_take_the_row_of_their_approval_id(self):
        refund = {"kind": "approval", "nodeId": "refund", "approvalId": "refund", "reason": "r"}
        discount = {"kind": "approval", "nodeId": "discount", "approvalId": "discount", "reason": "d"}
        rows = [row("r1:approval:discount", "discount", "approval"), row("r1:approval:refund", "refund", "approval")]
        self.assertEqual(self.interrupts([refund, discount], rows),
                         [{"value": refund, "id": "r1:approval:refund"}, {"value": discount, "id": "r1:approval:discount"}])

    def test_an_approval_with_no_row_keeps_the_base_id(self):
        refund = {"kind": "approval", "approvalId": "refund"}
        self.assertEqual(self.interrupts(refund, []), [{"value": refund, "id": "r1:approval:refund"}])

    def test_a_wait_that_came_back_is_the_row_id_as_listed(self):
        passed = {"kind": "wait", "resumeKey": "again#pass2"}
        self.assertEqual(self.interrupts(passed, [row("r1:wait:again#pass2", "again#pass2")]), [{"value": passed, "id": "r1:wait:again#pass2"}])
        again = {"kind": "approval", "approvalId": "ok"}
        self.assertEqual(self.interrupts(again, [row("r1:approval:ok#2", "ok", "approval")]), [{"value": again, "id": "r1:approval:ok#2"}])

    # Item 1: command.resume decides approvals
    def resuming(self, pending, resume):
        def reply(call):
            if "/interrupts?" in call["path"]:
                return json_reply({"interrupts": pending})
            if call["path"].endswith("/resolve"):
                return json_reply({"run": {"id": "r1", "status": "succeeded"}, "interrupt": {}})
            return json_reply({"id": "r1", "status": "succeeded"})
        server = self.fixture(responder=reply)
        return server, lambda: self.client(server).runs.wait(None, thread_id="t1", command={"resume": resume})

    def test_command_resume_answers_approvals_by_id_with_a_decision(self):
        refund, discount = row("r1:approval:refund", "refund", "approval"), row("r1:approval:discount", "discount", "approval")
        server, run = self.resuming([refund], {"r1:approval:refund": "approve"})
        run()
        self.assertEqual(server.calls[-1]["path"], BASE + "/studio/v1/interrupts/r1%3Aapproval%3Arefund/resolve")
        self.assertEqual(server.calls[-1]["body"], {"decision": "approve"})
        server, run = self.resuming([refund, discount], {"r1:approval:refund": True, "r1:approval:discount": {"decision": "reject", "reason": "no"}})
        run()
        body = next(call["body"] for call in server.calls if call["path"] == BASE + "/studio/v1/interrupts/resolve")
        self.assertEqual(body, {"resolutions": [{"interruptId": "r1:approval:refund", "decision": "approve"},
                                               {"interruptId": "r1:approval:discount", "decision": "reject", "reason": "no"}]})

    def test_command_resume_refuses_an_approval_answer_that_is_not_a_decision_before_any_answer(self):
        server, run = self.resuming([row("r1:approval:refund", "refund", "approval")], {"r1:approval:refund": {"plan": "pro"}})
        self.error(run, "invalid_request")
        self.assertFalse(any(call["path"].endswith("/resolve") for call in server.calls))

    def test_command_resume_refuses_a_null_or_non_string_reason_like_the_js_client(self):
        for reason in (None, 5):
            server, run = self.resuming([row("r1:approval:refund", "refund", "approval")],
                                        {"r1:approval:refund": {"decision": "reject", "reason": reason}})
            self.error(run, "invalid_request")
            self.assertFalse(any(call["path"].endswith("/resolve") for call in server.calls))

    def test_command_resume_still_answers_a_wait_row_with_decision_answer(self):
        server, run = self.resuming([row("r1:wait:k1", "k1")], {"r1:wait:k1": "yes"})
        run()
        self.assertEqual(server.calls[-1]["body"], {"decision": "answer", "answer": "yes"})

    # Items 3, 4, 5
    def test_get_state_checkpoint_refs_carry_checkpoint_map(self):
        state = {"threadId": "t1", "runId": "r1", "state": {"runId": "r1", "threadId": "t1", "checkpointId": "c9", "parentCheckpointId": "c8",
                 "values": {}, "next": [], "output": None}}
        server = self.fixture(responder=lambda call: json_reply(state))
        got = self.client(server).threads.get_state("t1")
        self.assertEqual(got["checkpoint"], REF)
        self.assertEqual(got["parent_checkpoint"], {**REF, "checkpoint_id": "c8"})

    def test_update_state_checkpoint_carries_checkpoint_map(self):
        server = self.fixture(responder=lambda call: json_reply({"run": {"id": "r1", "lastCheckpointId": "c9"}, "state": {"checkpointId": "c9"}}))
        self.assertEqual(self.client(server).threads.update_state("t1", {"a": 1})["checkpoint"], REF)

    def history_server(self, items):
        return self.fixture(responder=lambda call: json_reply({"order": "newest_first", "items": items, "before": None}))

    @staticmethod
    def item(checkpoint_id, **extra):
        return {"runId": "r1", "threadId": "t1", "checkpoint": {"id": checkpoint_id, "state": {"k": checkpoint_id}, "nextNodeIds": ["n"],
                "createdAt": "2026-01-01T00:00:00.000Z"}, "metadata": {"step": 1}, **extra}

    def test_get_history_answers_a_list_of_thread_states_and_history_keeps_the_page(self):
        items = [self.item("c2"), self.item("c1")]
        threads = self.client(self.history_server(items)).threads
        got = threads.get_history("t1")
        self.assertIsInstance(got, list)
        self.assertEqual(got[0], {"values": {"k": "c2"}, "next": ["n"], "tasks": [], "interrupts": [], "created_at": "2026-01-01T00:00:00.000Z",
                                  "checkpoint": {**REF, "checkpoint_id": "c2"}, "parent_checkpoint": {**REF, "checkpoint_id": "c1"}, "metadata": {"step": 1}})
        self.assertIsNone(got[1]["parent_checkpoint"])
        self.assertEqual(threads.history("t1"), {"order": "newest_first", "items": items, "before": None})

    def test_get_history_uses_the_native_view_and_select_applies_per_item(self):
        native = {"values": {"z": 1}, "next": [], "tasks": [], "checkpoint": {"checkpoint_id": "n1", "checkpoint_map": None}}
        server = self.history_server([self.item("c2", native=native), self.item("c1")])
        threads = self.client(server).threads
        got = threads.get_history("t1")
        self.assertEqual(got[0], native)
        self.assertIsNot(got[0], native)
        self.assertEqual(threads.get_history("t1", select=["values.k"])[1], {"values": {"k": "c1"}})
        self.assertEqual(threads.get_history("t1", select=["checkpoint"])[1], {"checkpoint": {**REF, "checkpoint_id": "c1"}})
        threads.get_state("t1", checkpoint=got[1]["checkpoint"])
        self.assertEqual(urlsplit(server.calls[-1]["path"]).query, "checkpointId=c1")

    def test_get_history_fills_a_bare_item(self):
        got = self.client(self.history_server([{"checkpoint": {"id": "c1"}}])).threads.get_history("t9")
        self.assertEqual(got, [{"values": {}, "next": [], "tasks": [], "interrupts": [], "created_at": None,
                                "checkpoint": {**REF, "thread_id": "t9", "checkpoint_id": "c1"}, "parent_checkpoint": None, "metadata": {}}])

    def test_threads_search_answers_the_list_of_threads_and_list_keeps_the_page(self):
        page = {"threads": [{"id": "t1", "createdAt": "x", "updatedAt": "y"}], "total": 1, "nextOffset": None}
        server = self.fixture(responder=lambda call: json_reply(page))
        threads = self.client(server).threads
        self.assertEqual(threads.search(select=["thread_id", "created_at"]), [{"id": "t1", "createdAt": "x", "updatedAt": "y", "thread_id": "t1", "created_at": "x"}])
        self.assertEqual(threads.list(), page)


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ShapesR6(name) for name in sorted(ShapesR6.__dict__) if name.startswith("test_"))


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
            "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
            "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
