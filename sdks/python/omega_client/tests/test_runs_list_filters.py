"""runs.list takes typed project, feedback and error_only filters; runs.iterate walks the pages and applies entry_id, since and before to each."""

import argparse
import json
import sys
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers
from omega_client import RemoteAgentError

PAGE = {"runs": [], "total": 0, "nextOffset": None}
RUNS_PATH = helpers.BASE_PATH + "/studio/v1/runs"


def item(run_id):
    return {"id": run_id, "workflowId": "w", "status": "failed", "createdAt": "2026-01-01T00:00:00Z", "updatedAt": "2026-01-01T00:00:00Z",
            "lastCheckpointId": None, "threadId": None, "entryId": "a"}


class RunsListFilterTests(helpers.RemoteClientTests):
    def params(self, call):
        return parse_qs(urlsplit(call["path"]).query, keep_blank_values=True)

    def test_project_and_feedback_use_the_servers_query_names(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        self.client(server).runs.list(project="proj-1", feedback={"key": "thumbs", "value": "up"}, status="failed", limit=5)
        params = self.params(server.calls[0])
        self.assertEqual((params["project"], params["feedbackKey"], params["feedbackValue"], params["status"]), (["proj-1"], ["thumbs"], ["up"], ["failed"]))

    def test_a_feedback_key_alone(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        self.client(server).runs.list(feedback={"key": "thumbs"})
        params = self.params(server.calls[0])
        self.assertEqual(params["feedbackKey"], ["thumbs"])
        self.assertNotIn("feedbackValue", params)

    def test_page_wide_filters_are_refused_by_name_and_point_to_iterate(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        for name in ("entry_id", "since", "before"):
            with self.assertRaises(RemoteAgentError, msg=name) as caught:
                client.runs.list(**{name: "x" if name == "entry_id" else "2026-01-01T00:00:00Z"})
            self.assertEqual(caught.exception.code, "invalid_request")
            for text in (name, "runs.iterate", "omega runs search"):
                self.assertIn(text, str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_tags_and_metadata_are_refused_by_name(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        for name in ("tags", "metadata"):
            with self.assertRaises(RemoteAgentError, msg=name) as caught:
                client.runs.list(**{name: {"team": "a"}})
            self.assertEqual(caught.exception.code, "invalid_request")
            self.assertIn(name, str(caught.exception))
            self.assertIn("omega runs search", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_error_only_is_status_failed_and_is_refused_beside_a_status(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        client.runs.list(error_only=True)
        self.assertEqual(self.params(server.calls[0])["status"], ["failed"])
        for kwargs in ({"error_only": True, "status": "succeeded"}, {"error_only": "yes"}):
            with self.assertRaises(RemoteAgentError, msg=repr(kwargs)):
                client.runs.list(**kwargs)
        self.assertEqual(len(server.calls), 1)

    def test_project_and_feedback_are_refused_on_a_threads_run_list(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        for kwargs in ({"project": "p"}, {"feedback": {"key": "k"}}):
            with self.assertRaises(RemoteAgentError) as caught:
                client.runs.list(thread_id="t1", **kwargs)
            self.assertIn("thread_id", str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_malformed_project_or_feedback_is_refused_before_any_request(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        client = self.client(server)
        for kwargs in ({"project": ""}, {"project": 3}, {"feedback": {}}, {"feedback": {"key": ""}}, {"feedback": {"value": "up"}}, {"feedback": "thumbs"}):
            with self.assertRaises(RemoteAgentError, msg=repr(kwargs)):
                client.runs.list(**kwargs)
        self.assertEqual(server.calls, [])

    def test_iterate_walks_every_page_by_next_offset(self):
        pages = [{"runs": [item("r1"), item("r2")], "total": 3, "nextOffset": 2}, {"runs": [item("r3")], "total": 3, "nextOffset": None}]
        server = self.fixture(responder=lambda call: helpers.json_reply(pages[min(len(server.calls) - 1, 1)]))
        seen = [run["id"] for run in self.client(server).runs.iterate(status="failed", limit=2)]
        self.assertEqual(seen, ["r1", "r2", "r3"])
        self.assertEqual([self.params(call)["offset"] for call in server.calls], [["0"], ["2"]])
        self.assertTrue(all(self.params(call)["status"] == ["failed"] for call in server.calls))

    def test_iterate_yields_each_run_once_when_a_run_created_during_the_walk_shifts_the_offsets(self):
        pages = [{"runs": [item("r5"), item("r4")], "total": 5, "nextOffset": 2}, {"runs": [item("r4"), item("r3")], "total": 6, "nextOffset": 4},
                 {"runs": [item("r2"), item("r1")], "total": 6, "nextOffset": None}]
        server = self.fixture(responder=lambda call: helpers.json_reply(pages[min(len(server.calls) - 1, 2)]))
        seen = [run["id"] for run in self.client(server).runs.iterate(limit=2)]
        self.assertEqual(seen, ["r5", "r4", "r3", "r2", "r1"])

    def test_status_refusal_names_the_langgraph_aliases(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        with self.assertRaises(RemoteAgentError) as caught:
            self.client(server).runs.list(status="bogus")
        for text in ("success", "error", "pending", "succeeded", "failed", "queued"):
            self.assertIn(text, str(caught.exception))

    def test_a_401_names_the_next_step(self):
        server = self.fixture(responder=lambda call: helpers.json_reply({"error": {"code": "unauthorized", "message": "no"}}, status=401))
        with self.assertRaises(RemoteAgentError) as caught:
            self.client(server).runs.list()
        self.assertIn("connect(url, token=", str(caught.exception))

    def test_a_401_names_the_method_and_route_as_the_typescript_client_does(self):
        calls = (("runs.list", lambda client: client.runs.list(project="p", status="failed", limit=5)),
                 ("threads.get", lambda client: client.threads.get("t1")),
                 ("assistants.search", lambda client: client.assistants.search()))
        for name, call in calls:
            with self.subTest(resource=name):
                server = self.fixture(responder=lambda call: helpers.json_reply({"error": {"code": "unauthorized", "message": "no"}}, status=401))
                error = self.error(lambda: call(self.client(server)), "unauthorized", 401)
                sent = server.calls[0]
                # The TypeScript client says: "The agent server refused the token for GET /studio/v1/runs?... (401 unauthorized). ..."
                self.assertTrue(str(error).startswith(f"The agent server refused the token for {sent['method']} /studio/v1/"), str(error))
                self.assertEqual(str(error), helpers.refused_token(sent))
                self.masked(error)

    def test_a_digest_in_place_of_the_token_is_refused_with_the_typescript_sentence(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        for digest in ("sha256:" + "ab" * 32, "sha256:" + "AB" * 32):
            with self.subTest(digest=digest[:12]):
                error = self.error(lambda: self.connect(server.url, digest), "invalid_token")
                text = str(error)
                for part in ("digest", "not the bearer token", "omega serve token", "omega deploy"):
                    self.assertIn(part, text)
                self.assertNotIn(digest[len("sha256:"):], text)
                # SDK-MAPS-CANONICAL-CODE: the sentence ends with the fix the server's invalid_token message states.
                self.assertTrue(text.endswith("Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed."), text)
                self.masked(error)
        self.assertEqual(server.calls, [])

    def test_a_401_unauthorized_reads_as_an_auth_failure_with_the_next_step(self):
        # No credential, or any 401 of a project-auth deployment: "unauthorized" is still the auth failure, with the same advice.
        server = self.fixture(responder=lambda call: helpers.json_reply({"error": {"code": "unauthorized", "message": "no"}}, status=401))
        error = self.error(lambda: self.client(server).runs.list(), "unauthorized", 401)
        self.assertIn("(401 unauthorized)", str(error))
        self.assertEqual(str(error), helpers.refused_token(server.calls[0], "unauthorized"))

    def test_a_401_invalid_token_keeps_the_wire_code_and_names_the_next_step(self):
        # SDK-SERVER-401-INVALID-TOKEN: a presented token the server does not accept (unknown, expired, or its sha256 digest sent as the bearer).
        fix = "Pass the bearer token itself, not its sha256 digest: the contents of the token file that omega serve token wrote or omega deploy printed."
        server = self.fixture(responder=lambda call: helpers.json_reply(
            {"error": {"code": "invalid_token", "message": "This request's bearer token is not accepted by this agent server. " + fix}}, status=401))
        error = self.error(lambda: self.client(server).runs.list(), "invalid_token", 401)
        self.assertEqual(type(error).__name__, "AuthenticationError")
        self.assertEqual(str(error), helpers.refused_token(server.calls[0], "invalid_token"))
        # The server's own words stay in error.response.text.
        self.assertIn(fix, error.response.text)
        self.masked(error)

    def test_a_401_with_a_wire_code_other_than_unauthorized_names_that_code(self):
        server = self.fixture(responder=lambda call: helpers.json_reply({"error": {"code": "token_expired", "message": "no"}}, status=401))
        error = self.error(lambda: self.client(server).runs.list(), "token_expired", 401)
        self.assertEqual(str(error), helpers.refused_token(server.calls[0], "token_expired"))

    def test_a_401_from_other_resources_names_the_same_next_step_and_echoes_no_token(self):
        calls = (("threads.get", lambda client: client.threads.get("t1")),
                 ("assistants.search", lambda client: client.assistants.search()),
                 ("runs.list", lambda client: client.runs.list()))
        for name, call in calls:
            with self.subTest(resource=name):
                server = self.fixture(responder=lambda call: helpers.json_reply({"error": {"code": "unauthorized", "message": "no"}}, status=401))
                error = self.error(lambda: call(self.client(server)), "unauthorized", 401)
                # The same sentence as the TypeScript client's 401: the method and route, the code and the next step.
                self.assertEqual(str(error), helpers.refused_token(server.calls[0]))
                self.masked(error)
                self.assertEqual(len(server.calls), 1)

    def test_iterate_stops_fetching_when_the_loop_stops(self):
        pages = [{"runs": [item("r1"), item("r2")], "total": 4, "nextOffset": 2}, {"runs": [item("r3"), item("r4")], "total": 4, "nextOffset": None}]
        server = self.fixture(responder=lambda call: helpers.json_reply(pages[min(len(server.calls) - 1, 1)]))
        for run in self.client(server).runs.iterate(limit=2):
            break
        self.assertEqual(len(server.calls), 1)

    def test_iterate_applies_entry_glob_and_created_at_range_to_every_page(self):
        def run(run_id, entry, created):
            return {**item(run_id), "entryId": entry, "createdAt": created}
        pages = [{"runs": [run("r1", "support-bot", "2026-01-03T00:00:00Z"), run("r2", "billing", "2026-01-02T12:00:00Z")], "total": 4, "nextOffset": 2},
                 {"runs": [run("r3", "support-faq", "2026-01-02T00:00:00Z"), run("r4", None, "2026-01-02T06:00:00Z")], "total": 4, "nextOffset": None}]
        server = self.fixture(responder=lambda call: helpers.json_reply(pages[min(len(server.calls) - 1, 1)]))
        import datetime
        seen = [r["id"] for r in self.client(server).runs.iterate(entry_id="support-*", since="2026-01-02T00:00:00Z",
                                                                  before=datetime.datetime(2026, 1, 3, tzinfo=datetime.timezone.utc), limit=2)]
        self.assertEqual(seen, ["r3"])
        self.assertEqual(len(server.calls), 2)
        for call in server.calls:
            for name in ("entryId", "entry_id", "since", "before"):
                self.assertNotIn(name, self.params(call))

    def test_iterate_refuses_tags_metadata_and_a_malformed_time_naming_it(self):
        server = self.fixture(responder=lambda call: helpers.json_reply(PAGE))
        for kwargs, name in (({"tags": ["a"]}, "tags"), ({"metadata": {"a": 1}}, "metadata"), ({"since": "yesterday"}, "since"), ({"entry_id": ""}, "entry_id")):
            with self.assertRaises(RemoteAgentError) as caught:
                next(iter(self.client(server).runs.iterate(**kwargs)))
            self.assertIn(name, str(caught.exception))
        self.assertEqual(server.calls, [])

    def test_async_client_iterates_with_async_for(self):
        import asyncio
        from omega_client.aio import AsyncClient
        pages = [{"runs": [item("r1")], "total": 2, "nextOffset": 1}, {"runs": [item("r2")], "total": 2, "nextOffset": None}]
        server = self.fixture(responder=lambda call: helpers.json_reply(pages[min(len(server.calls) - 1, 1)]))
        client = AsyncClient(self.client(server))

        async def walk():
            return [run["id"] async for run in client.runs.iterate(limit=1, error_only=True)]
        self.assertEqual(asyncio.run(walk()), ["r1", "r2"])
        self.assertTrue(all(self.params(call)["status"] == ["failed"] for call in server.calls))

    def test_entry_glob_matches_the_cli_entry_term(self):
        cases = [("support-*", "support-bot", True), ("support-*", "billing", False), ("a?c", "abc", True), ("a?c", "ac", False),
                 ("*", "", True), ("*bot", "support-bot", True), ("abc", "abd", False), ("a*b*c", "aXbYc", True)]
        for pattern, entry, expected in cases:
            page = {"runs": [{**item("r"), "entryId": entry}], "total": 1, "nextOffset": None}
            server = self.fixture(responder=lambda call: helpers.json_reply(page))
            self.assertEqual(len(list(self.client(server).runs.iterate(entry_id=pattern))) == 1, expected, (pattern, entry))


def load_tests(loader, tests, pattern):
    return unittest.TestSuite(RunsListFilterTests(name) for name in RunsListFilterTests.__dict__ if name.startswith("test_"))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path)
    args = parser.parse_args()
    if args.report is not None and not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(load_tests(None, None, None))
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps({"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
            "tests_run": result.testsRun, "successful": result.wasSuccessful(),
            "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
            "cases": result.cases}, indent=2) + "\n", encoding="utf-8")
    raise SystemExit(0 if result.wasSuccessful() else 1)
