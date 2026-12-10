// The CrewAI port: the tasks run in order, each agent gets its role, goal and backstory as its system
// prompt, and the reporting task's input carries the research task's output.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "./crew-output.ts";
import { crew, main } from "./crew.ts";

test("research then reporting, with the research output in the second task's input", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.equal(run.status, "succeeded");
  assert.deepEqual(run.steps.map((step) => step.nodeId), ["input", "research_task", "reporting_task", "final"]);
  assert.match(requests[0]!.view.system, /^Role: Senior Data Researcher\./);
  assert.match(requests[1]!.view.system, /^Role: Reporting Analyst\./);
  assert.deepEqual(requests.map((request) => request.view.tools), [[], []]);
  assert.equal(run.output, "# AI agents\n## Tools\n## Memory\n## Handoffs");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["succeeded: input -> research_task -> reporting_task -> final"],
    ["# AI agents\n## Tools\n## Memory\n## Handoffs"]
  ]);
  assert.deepEqual(crew.workflow.nodes.map((node) => node.kind), ["input", "agent", "agent", "output"]);
});
