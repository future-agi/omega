"""threads.get / get_state / update_state / get_history / search as langgraph-sdk 0.4.14 calls them, over deterministic
loopback HTTP; no live providers. Every call keeps the Omega keys it returned before and adds LangGraph's beside them."""
import argparse
import asyncio
import importlib
import importlib.util
import json
from pathlib import Path
import sys
import unittest
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
_spec = importlib.util.spec_from_file_location("threads_langgraph_parity_helpers", Path(__file__).with_name("test_client.py"))
_helpers = importlib.util.module_from_spec(_spec)
sys.modules[_spec.name] = _helpers
_spec.loader.exec_module(_helpers)
json_reply = _helpers.json_reply

BASE = _helpers.BASE_PATH + "/studio/v1/threads"
OMEGA_STATE = {"threadId": "t1", "runId": "r1", "state": {
    "runId": "r1", "threadId": "t1", "checkpointId": "c9", "status": "paused", "phase": "waiting", "superstep": 2,
    "values": {"count": 1}, "next": ["answer"], "completed": ["draft"], "output": None}}
WAITING = {**OMEGA_STATE, "state": {**OMEGA_STATE["state"], "output": {"waiting": {"kind": "wait", "resumeKey": "k1", "prompt": "ok?"}}}}
THREAD = {"id": "t1", "entryId": "support", "name": "Ada", "metadata": {}, "status": "idle", "runs": [], "runCount": 0,
          "lastRunId": None, "lastRunStatus": None, "createdAt": "2026-01-01T00:00:00.000Z", "updatedAt": "2026-01-02T00:00:00.000Z"}
LG_KEYS = {"checkpoint", "parent_checkpoint", "created_at", "metadata", "tasks", "interrupts"}


class ThreadsLangGraphParity(_helpers.RemoteClientTests):
    def threads(self, server):
        return self.client(server).threads

    # G1: pins the current behaviour so a later change is deliberate.
    def test_interrupted_status_search_covers_paused_and_waiting_while_count_and_list_send_it_as_given(self):
        server = self.fixture(responder=lambda call: json_reply({"count": 3} if call["method"] == "POST" else {"threads": [], "total": 0, "nextOffset": None}))
        threads = self.threads(server)
        threads.search(status="interrupted")
        self.assertEqual(parse_qs(urlsplit(server.calls[0]["path"]).query)["status"], ["interrupted,paused,waiting"])
        self.assertEqual(server.calls[0]["method"], "GET")
        threads.list(status="interrupted")
        self.assertEqual(parse_qs(urlsplit(server.calls[1]["path"]).query)["status"], ["interrupted"])
        threads.search(status="idle")
        self.assertEqual(parse_qs(urlsplit(server.calls[2]["path"]).query)["status"], ["idle"])
        self.assertEqual(threads.count(status="interrupted"), 3)
        self.assertEqual(server.calls[3]["body"], {"status": "interrupted"})
        threads.count(status="error")
        self.assertEqual(server.calls[4]["body"], {"status": "error"})

    # G2
    def test_get_state_keeps_every_omega_key_and_adds_langgraph_keys(self):
        server = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        state = self.threads(server).get_state("t1")
        for key, value in OMEGA_STATE.items():
            self.assertEqual(state[key], value)
        self.assertEqual(state["checkpoint"], {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "c9", "checkpoint_map": {}})
        self.assertIsNone(state["parent_checkpoint"])
        self.assertIsNone(state["created_at"])
        self.assertEqual(state["metadata"], {})
        self.assertEqual(state["tasks"], [])
        self.assertEqual(state["interrupts"], [])

    def test_interrupts_come_from_the_waiting_output(self):
        server = self.fixture(responder=lambda call: json_reply(WAITING))
        state = self.threads(server).get_state("t1")
        self.assertEqual(state["interrupts"], [{"value": {"kind": "wait", "resumeKey": "k1", "prompt": "ok?"}, "id": "r1:wait:k1"}])

    def test_a_thread_without_a_run_has_a_null_checkpoint_id_and_never_overwrites_a_key(self):
        empty = {"threadId": "t1", "runId": None, "state": None, "metadata": {"own": 1}}
        server = self.fixture(responder=lambda call: json_reply(empty))
        state = self.threads(server).get_state("t1")
        self.assertEqual(state["metadata"], {"own": 1})
        self.assertIsNone(state["checkpoint"])
        self.assertEqual(state["values"], {})
        self.assertEqual(state["next"], [])

    def test_get_state_adds_top_level_values_and_next_and_select_values_returns_them(self):
        server = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        threads = self.threads(server)
        state = threads.get_state("t1")
        self.assertEqual(state["values"], {"count": 1})
        self.assertEqual(state["next"], ["answer"])
        self.assertEqual(threads.get_state("t1", select=["values"]), {"values": {"count": 1}})

    def test_interrupt_ids_are_the_interrupts_list_row_ids(self):
        wait = {"kind": "wait", "resumeKey": "k1", "prompt": "ok?"}
        children = [{"kind": "wait", "resumeKey": "a"}, {"kind": "wait", "resumeKey": "b"}]
        def reply(call, waiting, rows):
            if call["path"].startswith(BASE + "/t1/state"):
                return json_reply({**OMEGA_STATE, "state": {**OMEGA_STATE["state"], "output": {"waiting": waiting}}})
            return json_reply({"interrupts": rows})
        one = self.fixture(responder=lambda call: reply(call, wait, [{"id": "r1:wait:k1#2", "runId": "r1", "kind": "wait", "key": "k1"}]))
        self.assertEqual(self.threads(one).get_state("t1")["interrupts"], [{"value": wait, "id": "r1:wait:k1#2"}])
        self.assertEqual(urlsplit(one.calls[1]["path"]).path, _helpers.BASE_PATH + "/studio/v1/interrupts")
        self.assertEqual(parse_qs(urlsplit(one.calls[1]["path"]).query), {"status": ["pending"], "threadId": ["t1"]})
        many = self.fixture(responder=lambda call: reply(call, {"kind": "wait", "pending": children}, [
            {"id": "r1:wait:a", "runId": "r1", "kind": "wait", "key": "a"}, {"id": "r1:wait:b", "runId": "r1", "kind": "wait", "key": "b"}]))
        self.assertEqual(self.threads(many).get_state("t1")["interrupts"],
                         [{"value": children[0], "id": "r1:wait:a"}, {"value": children[1], "id": "r1:wait:b"}])
        bare = self.fixture(responder=lambda call: reply(call, wait, []))
        self.assertEqual(self.threads(bare).get_state("t1")["interrupts"], [{"value": wait, "id": "r1:wait:k1"}])
        quiet = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        self.threads(quiet).get_state("t1")
        self.assertEqual(len(quiet.calls), 1)

    def test_select_takes_values_dot_key_and_get_state_takes_the_checkpoint_positionally(self):
        rich = {**OMEGA_STATE, "state": {**OMEGA_STATE["state"], "values": {"count": 1, "other": [1, 2]}}}
        server = self.fixture(responder=lambda call: json_reply(rich))
        threads = self.threads(server)
        self.assertEqual(threads.get_state("t1", select=["values.count"]), {"values": {"count": 1}})
        self.assertEqual(threads.get_state("t1", select=["values.count", "values.other", "next"]), {"values": {"count": 1, "other": [1, 2]}, "next": ["answer"]})
        self.assertEqual(threads.get_state("t1", select=["values.count", "values"]), {"values": {"count": 1, "other": [1, 2]}})
        self.assertEqual(threads.get_state("t1", select=["values.absent"]), {"values": {}})
        before = len(server.calls)
        for select in (["values."], ["valuesx"]):
            with self.assertRaises(ValueError):
                threads.get_state("t1", select=select)
        self.assertEqual(len(server.calls), before)
        threads.get_state("t1", {"checkpoint_id": "c9", "checkpoint_ns": "", "thread_id": "t1"})
        self.assertEqual(parse_qs(urlsplit(server.calls[-1]["path"]).query), {"checkpointId": ["c9"]})
        threads.get_state("t1", None, "c8")
        self.assertEqual(parse_qs(urlsplit(server.calls[-1]["path"]).query), {"checkpointId": ["c8"]})
        history = self.fixture(responder=lambda call: json_reply({"order": "newest_first", "before": None, "items": [{"runId": "r1", "checkpoint": {"id": "cp2"}}]}))
        self.assertEqual(self.threads(history).get_history("t1", select=["values.count", "checkpoint"]),
                         [{"values": {}, "checkpoint": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "cp2", "checkpoint_map": {}}}])

    def test_get_state_prefers_the_native_view_and_update_state_checkpoint_has_a_map(self):
        native = {"values": {"count": 1}, "next": ["answer"], "checkpoint": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "n2", "checkpoint_map": None},
                  "metadata": {"source": "loop", "step": 2}, "created_at": "2026-03-01T00:00:00.000Z",
                  "parent_checkpoint": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "n1", "checkpoint_map": None},
                  "tasks": [{"id": "task-1", "name": "answer"}], "interrupts": []}
        for key in ("native", "langgraph"):
            server = self.fixture(responder=lambda call: json_reply({**OMEGA_STATE, key: native}))
            state = self.threads(server).get_state("t1")
            for name in ("checkpoint", "parent_checkpoint", "created_at", "metadata", "tasks"):
                self.assertEqual(state[name], native[name], name)
        plain = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        self.assertEqual(self.threads(plain).get_state("t1")["checkpoint"]["checkpoint_id"], "c9")
        part = self.fixture(responder=lambda call: json_reply({**OMEGA_STATE, "native": {"metadata": {"step": 3}}}))
        got = self.threads(part).get_state("t1")
        self.assertEqual((got["metadata"], got["checkpoint"]["checkpoint_id"]), ({"step": 3}, "c9"))
        written = {"run": {"id": "r2"}, "plan": {}, "state": {"checkpointId": "c10"}}
        wrote = self.fixture(responder=lambda call: json_reply(written, 201))
        self.assertEqual(self.threads(wrote).update_state("t1", {"a": 1})["checkpoint"], {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "c10", "checkpoint_map": {}})

    def test_get_state_takes_the_checkpoint_dict_langgraph_returns(self):
        server = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        threads = self.threads(server)
        state = threads.get_state("t1")
        threads.get_state("t1", checkpoint=state["checkpoint"])
        self.assertEqual(parse_qs(urlsplit(server.calls[1]["path"]).query), {"checkpointId": ["c9"]})

    # G3
    def test_update_state_adds_a_checkpoint_that_get_state_accepts(self):
        written = {"run": {"id": "r2", "lastCheckpointId": "c-run"}, "plan": {}, "state": {"checkpointId": "c10"}}
        server = self.fixture(responder=lambda call: json_reply(written, 201) if call["method"] == "POST" else json_reply(OMEGA_STATE))
        threads = self.threads(server)
        answer = threads.update_state("t1", {"a": 1})
        for key, value in written.items():
            self.assertEqual(answer[key], value)
        self.assertEqual(answer["checkpoint"], {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "c10", "checkpoint_map": {}})
        threads.get_state("t1", checkpoint=answer["checkpoint"])
        self.assertEqual(parse_qs(urlsplit(server.calls[1]["path"]).query), {"checkpointId": ["c10"]})

    def test_checkpoint_falls_back_to_the_run_last_checkpoint(self):
        written = {"run": {"id": "r2", "lastCheckpointId": "c-run"}, "plan": {}, "state": {}}
        server = self.fixture(responder=lambda call: json_reply(written, 201))
        self.assertEqual(self.threads(server).update_state("t1", {"a": 1})["checkpoint"]["checkpoint_id"], "c-run")

    # G6
    def test_get_accepts_include_and_ignores_it(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD))
        threads = self.threads(server)
        self.assertEqual(threads.get("t1", include=["ttl"]), THREAD)
        self.assertEqual(threads.get("t1", include=None), THREAD)
        self.assertEqual([call["path"] for call in server.calls], [BASE + "/t1"] * 2)

    def test_get_refuses_a_malformed_include_by_name(self):
        server = self.fixture()
        threads = self.threads(server)
        for include in ("ttl", 3, {"ttl": True}, [1], [None]):
            with self.subTest(include=include), self.assertRaises((ValueError, self.error_type)) as caught:
                threads.get("t1", include=include)
            self.assertIn("include", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_get_state_select_filters_the_returned_keys(self):
        server = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        threads = self.threads(server)
        state = threads.get_state("t1", select=["checkpoint", "interrupts", "threadId"])
        self.assertEqual(set(state), {"checkpoint", "interrupts", "threadId"})
        self.assertEqual(set(threads.get_state("t1", select=["state"])), {"state"})
        self.assertEqual(server.calls[0]["path"], BASE + "/t1/state")

    def test_get_state_select_refuses_an_unknown_name_before_any_request(self):
        server = self.fixture()
        threads = self.threads(server)
        for select in (["bogus"], ["values", "nope"], "values", [1], []):
            with self.subTest(select=select), self.assertRaises((ValueError, self.error_type)):
                threads.get_state("t1", select=select)
        with self.assertRaises((ValueError, self.error_type)) as caught:
            threads.get_state("t1", select=["bogus"])
        self.assertIn("bogus", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_get_history_select_filters_each_item(self):
        page = {"order": "newest_first", "before": None, "items": [
            {"runId": "r1", "threadId": "t1", "checkpoint": {"id": "c1"}, "metadata": {"step": 1}}]}
        server = self.fixture(responder=lambda call: json_reply(page))
        threads = self.threads(server)
        out = threads.get_history("t1", select=["metadata"])
        self.assertEqual(out, [{"metadata": {"step": 1}}])
        self.assertEqual(threads.get_history("t1")[0]["checkpoint"], {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "c1", "checkpoint_map": {}})
        self.assertEqual(threads.history("t1"), page)
        with self.assertRaises((ValueError, self.error_type)) as caught:
            threads.get_history("t1", select=["bogus"])
        self.assertIn("bogus", str(caught.exception))
        self.assertEqual(len(server.calls), 3)

    # G7
    def test_update_state_unwraps_a_one_element_list_and_refuses_the_rest(self):
        written = {"run": {"id": "r2"}, "plan": {}, "state": {}}
        server = self.fixture(responder=lambda call: json_reply(written, 201))
        threads = self.threads(server)
        threads.update_state("t1", [{"a": 1}])
        self.assertEqual(server.calls[0]["body"], {"values": {"a": 1}})
        for values in (None, [{"a": 1}, {"b": 2}], [], [1], "x"):
            with self.subTest(values=values), self.assertRaises((ValueError, self.error_type)) as caught:
                threads.update_state("t1", values)
            self.assertIn("values", str(caught.exception))
        self.assertEqual(len(server.calls), 1)

    # G8
    def test_search_select_aliases_are_requested_by_omega_name_and_added_to_the_result(self):
        reply = {"threads": [{"id": "t1", "createdAt": "c", "updatedAt": "u"}], "total": 1, "nextOffset": None}
        server = self.fixture(responder=lambda call: json_reply(reply))
        out = self.threads(server).search(select=["thread_id", "created_at", "updated_at"])
        self.assertEqual(parse_qs(urlsplit(server.calls[0]["path"]).query)["select"], ["id,createdAt,updatedAt"])
        self.assertEqual(out, [{"id": "t1", "createdAt": "c", "updatedAt": "u",
                                           "thread_id": "t1", "created_at": "c", "updated_at": "u"}])

    def test_only_the_asked_aliases_are_added(self):
        reply = {"threads": [{"id": "t1", "createdAt": "c"}], "total": 1, "nextOffset": None}
        server = self.fixture(responder=lambda call: json_reply(reply))
        out = self.threads(server).search(select=["created_at", "id"])
        self.assertEqual(out, [{"id": "t1", "createdAt": "c", "created_at": "c"}])

    # langgraph-sdk 0.4.14 ThreadSortBy (langgraph_sdk/schema.py) names thread_id, status, created_at, updated_at and state_updated_at.
    def test_search_sort_by_takes_langgraphs_created_at_and_updated_at(self):
        reply = {"threads": [], "total": 0, "nextOffset": None}
        server = self.fixture(responder=lambda call: json_reply(reply))
        threads = self.threads(server)
        for given, sent in (("created_at", "createdAt"), ("updated_at", "updatedAt"), ("createdAt", "createdAt"), ("name", "name"), ("thread_id", "id"), ("id", "id"), ("status", "status")):
            threads.search(sort_by=given, sort_order="desc")
            self.assertEqual(parse_qs(urlsplit(server.calls[-1]["path"]).query)["sort"], [sent])

    def test_a_sort_this_server_does_not_have_is_refused_before_any_request_without_echoing_it(self):
        server = self.fixture()
        threads = self.threads(server)
        for given in ("state_updated_at",):
            with self.subTest(sort_by=given):
                error = self.error(lambda: threads.search(sort_by=given), "invalid_request")
                self.assertNotIn(given, str(error))
                self.assertIn("created_at", str(error))
        self.assertEqual(server.calls, [])

    # G9
    def test_before_reduces_a_checkpoint_object_to_its_id(self):
        page = {"order": "newest_first", "items": [], "before": None}
        server = self.fixture(responder=lambda call: json_reply(page))
        threads = self.threads(server)
        for before in ({"configurable": {"checkpoint_id": "c5"}}, {"checkpoint_id": "c5"}, {"checkpointId": "c5"}, "c5"):
            threads.get_history("t1", before=before)
        self.assertEqual([parse_qs(urlsplit(call["path"]).query) for call in server.calls], [{"before": ["c5"]}] * 4)

    def test_a_malformed_before_object_is_refused_by_name_before_any_request(self):
        server = self.fixture()
        threads = self.threads(server)
        for before in ({}, {"configurable": {}}, {"checkpoint_id": ""}, {"checkpoint_id": 3}, {"configurable": "c5"}, [], 5):
            with self.subTest(before=before), self.assertRaises((ValueError, TypeError, self.error_type)) as caught:
                threads.get_history("t1", before=before)
            self.assertIn("before", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_async_facade_has_the_same_behaviour(self):
        aio = importlib.import_module("omega_client.aio")
        server = self.fixture(responder=lambda call: json_reply(OMEGA_STATE))
        threads = aio.AsyncClient(self.client(server)).threads

        async def run():
            state = await threads.get_state("t1", select=["checkpoint"])
            self.assertEqual(state, {"checkpoint": {"thread_id": "t1", "checkpoint_ns": "", "checkpoint_id": "c9", "checkpoint_map": {}}})
            with self.assertRaises((ValueError, self.error_type)):
                await threads.get_state("t1", select=["bogus"])

        asyncio.run(run())


def load_tests(_loader, _tests, _pattern):
    return unittest.TestSuite(ThreadsLangGraphParity(name) for name in sorted(ThreadsLangGraphParity.__dict__)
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
            "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
            "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
