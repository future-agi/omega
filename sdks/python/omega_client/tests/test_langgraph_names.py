"""The names a LangGraph SDK user already knows, over deterministic loopback HTTP.

threads.search, assistants.get_versions, assistants.set_latest, threads.copy and
runs.join_stream resuming from a last event id. This is protocol simulation
against the deployment routes, not a native-agent acceptance test. No model or
external API is used.
"""

import argparse
import importlib
import importlib.util
import inspect
import json
from pathlib import Path
import sys
import typing
import unittest
from urllib.parse import parse_qs, urlsplit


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
frame = _helpers.frame
run_record = _helpers.run_record
JsonResult = _helpers.JsonResult
BASE_PATH, END = _helpers.BASE_PATH, _helpers.END

THREADS = BASE_PATH + "/studio/v1/threads"
PRESET = BASE_PATH + "/studio/v1/presets/a%2F1"
SORTS = ("updatedAt", "createdAt", "name")
ORDERS = ("asc", "desc")


def version(number):
    return {"version": number, "config": {"model": f"model-{number}"},
            "createdAt": f"2026-11-0{number}T00:00:00.000Z", "note": None}


def assistant(numbers=(1, 2, 3), active=2):
    return {"id": "a/1", "entryId": "echo", "name": "Support", "description": None, "activeVersion": active,
            "latestVersion": max(numbers), "default": False, "createdAt": "2026-11-01T00:00:00.000Z",
            "updatedAt": "2026-11-03T00:00:00.000Z", "versions": [version(number) for number in numbers]}


def thread(thread_id="t1"):
    return {"id": thread_id, "entryId": "echo", "name": "Ticket", "metadata": {"team": "ops"}, "status": "idle",
            "runs": [], "runCount": 0}


THREAD_LIST = {"threads": [thread()], "total": 1, "nextOffset": None}


def decoded(call):
    """The call's path and its query, one value per name."""
    parts = urlsplit(call["path"])
    query = parse_qs(parts.query, keep_blank_values=True)
    for values in query.values():
        assert len(values) == 1, query
    return parts.path, {name: values[0] for name, values in query.items()}


class LangGraphNameContracts(_helpers.RemoteClientTests):
    def threads(self, server):
        return self.client(server).threads

    def assistants(self, server):
        return self.client(server).assistants

    def test_the_names_have_the_langgraph_signatures(self):
        server = self.fixture()
        client = self.client(server)
        search = inspect.signature(client.threads.search).parameters
        self.assertEqual(list(search), ["metadata", "values", "ids", "status", "limit", "offset", "sort_by", "sort_order",
                                        "select", "extract"])
        self.assertEqual({name: parameter.default for name, parameter in search.items()},
                         {"metadata": None, "values": None, "ids": None, "status": None, "limit": 10, "offset": 0, "sort_by": None,
                          "sort_order": None, "select": None, "extract": None})
        self.assertTrue(all(parameter.kind is inspect.Parameter.KEYWORD_ONLY for parameter in search.values()))
        versions = inspect.signature(client.assistants.get_versions).parameters
        self.assertEqual([(name, parameter.default) for name, parameter in versions.items()],
                         [("assistant_id", inspect.Parameter.empty), ("metadata", None), ("limit", 10), ("offset", 0)])
        self.assertEqual(list(inspect.signature(client.assistants.set_latest).parameters), ["assistant_id", "version"])
        resume = inspect.signature(client.runs.join_stream).parameters["last_event_id"]
        self.assertIs(resume.kind, inspect.Parameter.KEYWORD_ONLY)
        self.assertIsNone(resume.default)
        self.assertEqual(server.calls, [])

    def test_the_names_have_typed_results(self):
        types = importlib.import_module("omega_client.types")
        server = self.fixture()
        client = self.client(server)
        hints = typing.get_type_hints
        self.assertEqual(hints(type(client.threads).search)["return"], typing.Union[typing.List[types.Thread], typing.List[types.ThreadSelected]])
        self.assertEqual(hints(type(client.assistants).get_versions)["return"], typing.List[types.AssistantVersion])
        self.assertEqual(hints(type(client.assistants).set_latest)["return"], types.Assistant)
        self.assertEqual(hints(type(client.threads).copy)["return"], types.Thread)

    # threads.search

    def test_search_sends_what_list_sends_with_sort_by_as_sort_and_sort_order_as_order(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
        threads = self.threads(server)
        metadata = {"team": "ops", "tier": 2, "urgent": True, "tags": ["a", "b"], "note": "Hello café, again"}
        given = json.loads(json.dumps(metadata))
        result = threads.search(metadata=metadata, status="busy", limit=5, offset=10, sort_by="createdAt",
                                sort_order="asc")
        self.assertEqual(result, THREAD_LIST["threads"])
        threads.list(metadata=metadata, status="busy", limit=5, offset=10, sort="createdAt", order="asc")
        self.assertEqual([(call["method"], call["has_body"]) for call in server.calls], [("GET", False)] * 2)
        self.assertEqual(server.calls[0]["path"], server.calls[1]["path"])
        path, query = decoded(server.calls[0])
        self.assertEqual(path, THREADS)
        # metadata travels as JSON text, as the JavaScript client sends it.
        self.assertEqual(json.loads(query.pop("metadata")), metadata)
        self.assertEqual(query, {"status": "busy", "limit": "5", "offset": "10", "sort": "createdAt",
                                 "order": "asc"})
        self.assertEqual(metadata, given)

    def test_search_widens_interrupted_and_list_sends_it_as_given(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
        threads = self.threads(server)
        threads.search(status="interrupted")
        threads.list(status="interrupted")
        threads.search(status="busy")
        sent = [decoded(call)[1]["status"] for call in server.calls]
        self.assertEqual(sent, ["interrupted,paused,waiting", "interrupted", "busy"])

    def test_search_defaults_send_the_langgraph_page(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
        self.threads(server).search()
        self.assertEqual(server.calls[0]["path"], THREADS + "?limit=10&offset=0")

    def test_search_sends_metadata_as_compact_json(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
        self.threads(server).search(metadata={"team": "ops", "tier": 2})
        self.assertEqual(decoded(server.calls[0]), (THREADS, {"metadata": '{"team":"ops","tier":2}', "limit": "10",
                                                              "offset": "0"}))

    def test_search_leaves_none_out_and_the_server_judges_status_limit_and_offset(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
        threads = self.threads(server)
        threads.search(metadata=None, status=None, limit=None, offset=None, sort_by=None, sort_order=None)
        threads.search(status="busy", limit=200, offset=400)
        threads.search(status="marker-status", limit=0)
        self.assertEqual([decoded(call) for call in server.calls], [
            (THREADS, {}),
            (THREADS, {"status": "busy", "limit": "200", "offset": "400"}),
            (THREADS, {"status": "marker-status", "limit": "0", "offset": "0"})])

    def test_search_sends_every_supported_sort_and_order(self):
        server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
        threads = self.threads(server)
        cases = [(sort, order) for sort in SORTS for order in ORDERS]
        for sort, order in cases:
            threads.search(sort_by=sort, sort_order=order)
        threads.search(sort_by="name")
        threads.search(sort_order="desc")
        sent = [decoded(call)[1] for call in server.calls]
        self.assertEqual([(query.get("sort"), query.get("order")) for query in sent],
                         cases + [("name", None), (None, "desc")])
        self.assertTrue(all("sort_by" not in query and "sort_order" not in query for query in sent))

    def test_search_refuses_an_unsupported_sort_before_any_request(self):
        # LangGraph's created_at, updated_at, thread_id and status are accepted; its state_updated_at is not this server's.
        sorts = ["state_updated_at", "UPDATEDAT", "updatedat", "Name", " name", "",
                 "marker-sort", 1, True, ["name"], {"name": 1}, b"name"]
        orders = ["ASC", "Desc", "ascending", "descending", "", "marker-order", 1, True, ["asc"], b"asc"]
        cases = [("sort_by", value) for value in sorts] + [("sort_order", value) for value in orders]
        for field, value in cases:
            with self.subTest(field=field, value=value):
                server = self.fixture(responder=lambda call: json_reply(THREAD_LIST))
                threads = self.threads(server)
                error = self.error(lambda: threads.search(metadata={"team": "ops"}, **{field: value}),
                                   "invalid_request")
                self.masked(error)
                self.assertIn(field, str(error))
                self.assertNotIn("marker", str(error))
                self.assertEqual(server.calls, [])

    # assistants.get_versions and assistants.set_latest

    def test_get_versions_reads_the_assistant_once_and_returns_its_versions_newest_first(self):
        server = self.fixture(responder=lambda call: json_reply(assistant((1, 2, 3, 4, 5))))
        assistants = self.assistants(server)
        newest = [version(number) for number in (5, 4, 3, 2, 1)]
        self.assertEqual(assistants.get_versions("a/1"), newest)
        self.assertEqual(assistants.get_versions("a/1", limit=2), newest[:2])
        self.assertEqual(assistants.get_versions("a/1", None, 2, 1), newest[1:3])
        self.assertEqual(assistants.get_versions("a/1", limit=2, offset=1), newest[1:3])
        self.assertEqual(assistants.get_versions("a/1", offset=4), newest[4:])
        self.assertEqual(assistants.get_versions("a/1", offset=5), [])
        self.assertEqual(assistants.get_versions("a/1", limit=1000, offset=0), newest)
        self.assertEqual(assistants.get_versions("a/1", limit=1), newest[:1])
        self.assertEqual([(call["method"], call["path"], call["has_body"]) for call in server.calls],
                         [("GET", PRESET, False)] * 8)

    def test_get_versions_filters_on_each_versions_own_metadata_then_pages(self):
        def tagged(number, metadata=None):
            item = version(number)
            if metadata is not None:
                item["config"]["metadata"] = metadata
            return item
        body = assistant((1, 2, 3, 4, 5))
        body["versions"] = [tagged(1, {"team": "a", "tier": 1}), tagged(2, {"team": "b"}),
                            tagged(3, {"team": "a", "flags": {"x": [1, 2], "y": True}}), tagged(4),
                            tagged(5, {"team": "a", "tier": "1"})]
        server = self.fixture(responder=lambda call: json_reply(body))
        assistants = self.assistants(server)
        numbers = lambda *args, **kwargs: [item["version"] for item in assistants.get_versions("a/1", *args, **kwargs)]
        self.assertEqual(numbers({"team": "a"}), [5, 3, 1])
        self.assertEqual(numbers(metadata={"team": "a", "tier": 1}), [1])
        self.assertEqual(numbers({"tier": True}), [])
        self.assertEqual(numbers({"flags": {"y": True, "x": [1, 2]}}), [3])
        self.assertEqual(numbers({"flags": {"x": [2, 1]}}), [])
        self.assertEqual(numbers({"team": "a"}, 1, 1), [3])
        self.assertEqual(numbers({}), [5, 4, 3, 2, 1])
        self.assertEqual([(call["method"], call["path"], call["has_body"]) for call in server.calls],
                         [("GET", PRESET, False)] * 7)

    def test_get_versions_filter_skips_a_version_whose_config_is_not_an_object(self):
        body = assistant((1, 2, 3))
        body["versions"][0]["config"] = None
        body["versions"][1]["config"] = []
        body["versions"][2]["config"]["metadata"] = {"team": "a"}
        server = self.fixture(responder=lambda call: json_reply(body))
        found = self.assistants(server).get_versions("a/1", {"team": "a"})
        self.assertEqual([item["version"] for item in found], [3])
        self.assertEqual(len(server.calls), 1)

    def test_get_versions_refuses_metadata_that_is_not_an_object_before_any_request(self):
        for value in ([], ["team"], "team", 1, True):
            with self.subTest(metadata=value):
                server = self.fixture(responder=lambda call: json_reply(assistant()))
                error = self.error(lambda: self.assistants(server).get_versions("a/1", value), "invalid_request")
                self.masked(error)
                self.assertIn("metadata", str(error))
                self.assertEqual(server.calls, [])

    def test_get_versions_orders_by_version_number_not_by_the_order_received(self):
        server = self.fixture([json_reply(assistant((2, 5, 1, 3), active=3))])
        self.assertEqual([item["version"] for item in self.assistants(server).get_versions("a/1")], [5, 3, 2, 1])

    def test_get_versions_of_an_assistant_with_one_version(self):
        server = self.fixture([json_reply(assistant((1,), active=1))])
        self.assertEqual(self.assistants(server).get_versions("a/1", limit=10, offset=0), [version(1)])

    def test_get_versions_refuses_invalid_options_before_any_request(self):
        cases = ([{"limit": value} for value in (0, -1, 1001, True, False, 1.0, 10.5, "10", None, [10])] +
                 [{"offset": value} for value in (-1, True, False, 1.5, "0", None, [0])])
        for options in cases:
            with self.subTest(options=options):
                server = self.fixture(responder=lambda call: json_reply(assistant()))
                assistants = self.assistants(server)
                error = self.error(lambda: assistants.get_versions("a/1", **options), "invalid_request")
                self.masked(error)
                self.assertIn("limit", str(error))
                self.assertIn("offset", str(error))
                self.assertEqual(server.calls, [])

    def test_get_versions_raises_the_servers_refusal(self):
        server = self.fixture([json_reply({"error": {"code": "preset_not_found",
                                                     "message": "No assistant has that id."}}, 404)])
        error = self.error(lambda: self.assistants(server).get_versions("a/1"), "preset_not_found", 404)
        self.masked(error)
        self.assertEqual(str(error), "No assistant has that id.")
        self.assertEqual(len(server.calls), 1)

    def test_set_latest_sends_what_activate_sends(self):
        activated = assistant(active=2)
        server = self.fixture(responder=lambda call: json_reply(activated))
        assistants = self.assistants(server)
        self.assertEqual(assistants.set_latest("a/1", 2), activated)
        self.assertEqual(assistants.activate("a/1", 2), activated)
        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls],
                         [("POST", PRESET + "/activate", {"version": 2})] * 2)
        self.assertEqual(server.calls[0]["headers"].get("content-type"), "application/json")
        self.assertIs(type(server.calls[0]["body"]["version"]), int)

    # threads.copy

    def test_copy_posts_to_the_threads_copy_route(self):
        copied = thread("t2")
        server = self.fixture(responder=lambda call: json_reply(copied, 201))
        threads = self.threads(server)
        self.assertEqual(threads.copy("t/1"), copied)
        self.assertEqual(threads.copy("t/1", {"metadata": {"team": "ops"}}), copied)
        self.assertEqual([(call["method"], call["path"], call["body"]) for call in server.calls], [
            ("POST", THREADS + "/t%2F1/copy", {}),
            ("POST", THREADS + "/t%2F1/copy", {"metadata": {"team": "ops"}})])

    # runs.join and runs.join_stream

    def test_join_waits_on_the_run_in_progress(self):
        server = self.fixture([json_reply(run_record("r/1"))])
        self.assertEqual(self.client(server).runs.join("r/1"), run_record("r/1"))
        self.assertEqual([(call["method"], call["path"]) for call in server.calls],
                         [("GET", BASE_PATH + "/studio/v1/runs/r%2F1/join")])

    def test_join_stream_resumes_after_the_last_event_id(self):
        events = frame("values", {"mode": "values", "runId": "r/1", "seq": 8, "ns": [], "data": {"n": 8}}, "8") + END
        server = self.fixture([sse_reply(events), sse_reply(events)])
        runs = self.client(server).runs
        resumed = runs.join_stream("r/1", last_event_id="7", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(resumed.close)
        parts = list(resumed)
        self.assertEqual([part["id"] for part in parts], ["8", None])
        self.assertEqual(resumed.last_event_id, "8")
        modes = runs.join_stream("r/1", stream_mode="values", last_event_id="7", reconnect_delay=0, idle_timeout=0.5)
        self.addCleanup(modes.close)
        list(modes)
        self.assertEqual([(call["method"], call["path"]) for call in server.calls], [
            ("GET", BASE_PATH + "/studio/v1/runs/r%2F1/stream"),
            ("GET", BASE_PATH + "/studio/v1/runs/r%2F1/stream?streamMode=values")])
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], ["7", "7"])
        self.assertEqual([call["headers"].get("accept") for call in server.calls], ["text/event-stream"] * 2)

    def test_join_stream_without_a_last_event_id_starts_from_the_beginning(self):
        server = self.fixture([sse_reply(END), sse_reply(END)])
        runs = self.client(server).runs
        for stream in (runs.join_stream("r1", reconnect_delay=0, idle_timeout=0.5),
                       runs.join_stream("r1", last_event_id=None, reconnect_delay=0, idle_timeout=0.5)):
            self.addCleanup(stream.close)
            list(stream)
            self.assertIsNone(stream.last_event_id)
        self.assertEqual([call["headers"].get("last-event-id") for call in server.calls], [None, None])

    # No retries

    def test_the_names_are_never_automatically_retried(self):
        operations = {
            "threads.search": lambda client: client.threads.search(metadata={"team": "ops"}, sort_by="name"),
            "threads.copy": lambda client: client.threads.copy("t/1"),
            "assistants.get_versions": lambda client: client.assistants.get_versions("a/1"),
            "assistants.set_latest": lambda client: client.assistants.set_latest("a/1", 2),
            "runs.join": lambda client: client.runs.join("r1"),
        }
        for name, operation in operations.items():
            for failure in ("http", "disconnect", "truncated_body"):
                with self.subTest(operation=name, failure=failure):
                    reply = {"http": json_reply({}, 503), "disconnect": Reply(disconnect=True),
                             "truncated_body": Reply(200, b'{"id":', declared_length=100)}[failure]
                    server = self.fixture([reply, json_reply(assistant())])
                    client = self.client(server)
                    error = self.error(lambda: operation(client), "http_503" if failure == "http" else "network_error",
                                       503 if failure == "http" else None)
                    self.masked(error)
                    self.assertEqual(len(server.calls), 1)


def new_suite():
    # Never load the inherited original contracts a second time, including when
    # unittest discovers this module rather than invoking the script directly.
    return unittest.TestSuite(LangGraphNameContracts(name) for name in sorted(LangGraphNameContracts.__dict__)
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
