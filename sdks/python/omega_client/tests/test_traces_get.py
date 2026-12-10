"""traces.get reads one trace as a tree of runs, with its refusals typed and its errors free of the token."""

import argparse
import asyncio
import json
import sys
import unittest
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_client as helpers


def run(run_id, started_at, parent=None, **extra):
    record = {"id": run_id, "workflowId": "support", "traceId": "trace-1", "status": "succeeded", "createdAt": started_at,
              "updatedAt": started_at, "startedAt": started_at, "endedAt": started_at, "output": {"answer": run_id},
              "supersteps": 1, "steps": [], "checkpoints": [], "threadId": None, "entryId": "support", **extra}
    if parent is not None:
        record["lineage"] = {"relation": "fork", "parentRunId": parent, "rootRunId": "run-a"}
    return record


def item(full):
    keys = ("id", "workflowId", "status", "createdAt", "updatedAt", "threadId", "entryId")
    return {**{key: full[key] for key in keys}, "lastCheckpointId": None}


FAMILY = [run("run-a", "2026-01-01T00:00:00.000Z"), run("run-c", "2026-01-01T00:00:03.000Z", "run-a"),
          run("run-b", "2026-01-01T00:00:01.000Z", "run-a"), run("run-d", "2026-01-01T00:00:04.000Z", "run-b")]


def responder_for(runs, page_size=100):
    def respond(call):
        url = urlsplit(call["path"])
        if url.path == helpers.BASE_PATH + "/studio/v1/runs":
            query = parse_qs(url.query)
            offset, limit = int(query.get("offset", ["0"])[0]), int(query.get("limit", ["10"])[0])
            matching = sorted((r for r in runs if r["traceId"] == query["traceId"][0]), key=lambda r: r["createdAt"], reverse=True)
            page = matching[offset:offset + min(limit, page_size)]
            nxt = offset + len(page)
            return helpers.json_reply({"runs": [item(r) for r in page], "total": len(matching), "nextOffset": nxt if nxt < len(matching) else None})
        for found in runs:
            if url.path == f"{helpers.BASE_PATH}/studio/v1/runs/{found['id']}":
                return helpers.json_reply(found)
        return helpers.json_reply({"error": {"code": "run_not_found", "message": "No such run."}}, 404)
    return respond


def ids(nodes):
    return [node.run["id"] for node in nodes]


class TracesGetTests(helpers.RemoteClientTests):
    def traces(self, runs, page_size=100):
        server = self.fixture(responder=responder_for(runs, page_size))
        return server, self.client(server).traces

    def test_the_root_run_has_its_children_in_start_order_with_parent_links(self):
        _server, traces = self.traces(FAMILY)
        trace = traces.get("trace-1")
        self.assertEqual(trace.trace_id, "trace-1")
        self.assertEqual(ids(trace.roots), ["run-a"])
        root = trace.roots[0]
        self.assertIsNone(root.parent_id)
        self.assertEqual(ids(root.children), ["run-b", "run-c"])
        self.assertEqual([node.parent_id for node in root.children], ["run-a", "run-a"])
        self.assertEqual(ids(root.children[0].children), ["run-d"])
        self.assertEqual(root.run["status"], "succeeded")
        self.assertEqual(root.run["startedAt"], "2026-01-01T00:00:00.000Z")
        self.assertEqual(root.run["output"], {"answer": "run-a"})

    def test_walk_goes_parent_first_and_nodes_lists_every_run_in_start_order(self):
        _server, traces = self.traces(FAMILY)
        trace = traces.get("trace-1")
        self.assertEqual(ids(trace.walk()), ["run-a", "run-b", "run-d", "run-c"])
        self.assertEqual(ids(trace.nodes), ["run-a", "run-b", "run-c", "run-d"])

    def test_it_reads_the_list_by_trace_id_with_the_token_then_each_run(self):
        server, traces = self.traces(FAMILY)
        traces.get("trace-1")
        first = server.calls[0]
        self.assertEqual(first["path"], helpers.BASE_PATH + "/studio/v1/runs?traceId=trace-1&limit=100&offset=0")
        self.assertEqual(sorted(call["path"] for call in server.calls[1:]),
                         [f"{helpers.BASE_PATH}/studio/v1/runs/{name}" for name in ("run-a", "run-b", "run-c", "run-d")])
        for call in server.calls:
            self.assertEqual((call["method"], call["has_body"], call["headers"].get("authorization")), ("GET", False, "Bearer " + helpers.TOKEN))

    def test_it_pages_through_every_page(self):
        server, traces = self.traces(FAMILY, page_size=2)
        self.assertEqual(len(traces.get("trace-1").nodes), 4)
        lists = [parse_qs(urlsplit(call["path"]).query)["offset"] for call in server.calls if "/runs?" in call["path"]]
        self.assertEqual(lists, [["0"], ["2"]])

    def test_a_run_whose_parent_is_not_in_the_trace_is_a_root(self):
        _server, traces = self.traces([run("run-z", "2026-01-01T00:00:09.000Z"), run("run-y", "2026-01-01T00:00:02.000Z", "run-elsewhere")])
        trace = traces.get("trace-1")
        self.assertEqual(ids(trace.roots), ["run-y", "run-z"])
        self.assertEqual(trace.roots[0].parent_id, "run-elsewhere")

    def test_a_trace_of_one_run_has_that_run_alone(self):
        _server, traces = self.traces([run("run-a", "2026-01-01T00:00:00.000Z")])
        trace = traces.get("trace-1")
        self.assertEqual(ids(trace.walk()), ["run-a"])
        self.assertEqual(trace.roots[0].children, [])

    def test_a_cycle_in_the_parent_links_keeps_every_run_and_ends_the_walk(self):
        _server, traces = self.traces([run("run-a", "2026-01-01T00:00:00.000Z", "run-b"), run("run-b", "2026-01-01T00:00:01.000Z", "run-a")])
        self.assertEqual(sorted(ids(traces.get("trace-1").walk())), ["run-a", "run-b"])

    def test_no_run_with_the_trace_id_is_a_typed_404_with_a_next_step(self):
        server, traces = self.traces(FAMILY)
        error = self.error(lambda: traces.get("no-such-trace"), "trace_not_found", 404)
        self.assertIn("no-such-trace", str(error))
        self.assertRegex(str(error), r"runs\.list|trace id|trace_id")
        self.assertEqual(len(server.calls), 1)

    def test_a_bad_trace_id_fails_before_any_request(self):
        server, traces = self.traces(FAMILY)
        for bad in ("", "x" * 257, 1, None, b"t", ["a"]):
            self.error(lambda: traces.get(bad), "invalid_request")
        self.assertEqual(server.calls, [])

    def test_refusals_of_the_list_are_typed_and_carry_no_token(self):
        for status, code in ((401, "unauthorized"), (403, "forbidden"), (404, "not_found")):
            server = self.fixture(responder=lambda call, status=status, code=code: helpers.json_reply(
                {"error": {"code": code, "message": "refused " + helpers.TOKEN}}, status))
            error = self.error(lambda: self.client(server).traces.get("trace-1"), code, status)
            self.masked(error)

    def test_a_refusal_of_one_run_read_is_typed_and_carries_no_token(self):
        base = responder_for(FAMILY)
        server = self.fixture(responder=lambda call: helpers.json_reply({"error": {"code": "forbidden", "message": "no access for " + helpers.TOKEN}}, 403)
                              if call["path"].endswith("/run-b") else base(call))
        error = self.error(lambda: self.client(server).traces.get("trace-1"), "forbidden", 403)
        self.masked(error)

    def test_a_list_answer_without_runs_is_an_invalid_response(self):
        server = self.fixture(responder=lambda call: helpers.json_reply({"nope": True}))
        self.error(lambda: self.client(server).traces.get("trace-1"), "invalid_response")

    def test_the_asyncio_client_reads_the_same_tree(self):
        from omega_client.aio import AsyncClient

        async def read():
            server = self.fixture(responder=responder_for(FAMILY))
            async with AsyncClient(self.client(server)) as client:
                return await client.traces.get("trace-1")
        trace = asyncio.run(read())
        self.assertEqual(ids(trace.walk()), ["run-a", "run-b", "run-d", "run-c"])


def new_suite():
    return unittest.TestSuite(TracesGetTests(name) for name in sorted(TracesGetTests.__dict__) if name.startswith("test_"))


def load_tests(_loader, _tests, _pattern):
    return new_suite()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--report", type=Path, required=True, help="Absolute JSON report path")
    args = parser.parse_args()
    if not args.report.is_absolute():
        parser.error("--report must be an absolute path")
    result = unittest.TextTestRunner(verbosity=2, resultclass=helpers.JsonResult).run(new_suite())
    report = {"evidence": "deterministic-loopback-simulation", "native_acceptance": False,
              "tests_run": result.testsRun, "successful": result.wasSuccessful(),
              "counts": {status: sum(case["status"] == status for case in result.cases) for status in ("PASS", "FAIL", "ERROR", "SKIP")},
              "cases": result.cases}
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return 0 if result.wasSuccessful() else 1


if __name__ == "__main__":
    raise SystemExit(main())
