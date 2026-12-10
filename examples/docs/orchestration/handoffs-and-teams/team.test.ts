// A team is a straight workflow: input, one node per agent in order, final. The writer's only input
// is the planner's answer; it never sees the original question.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./team.ts";
import { RECORDED } from "./team-output.ts";

test("the team runs planner then writer, and the writer sees only the plan", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, main);

  assert.deepEqual(result.team.nodes.map((node) => node.id), ["input", "agent_1_planner", "agent_2_writer", "final"]);
  assert.equal(result.run.status, "succeeded");
  assert.equal(result.run.output, "2.4.0: fixed the retry loop in upload().");
  assert.deepEqual(requests[1]!.view.messages, [{ role: "user", text: "version: 2.4.0\nfix: retry loop in upload()" }]);
  assert.equal(log.mock.calls.at(-1)?.arguments[0], 'output: "2.4.0: fixed the retry loop in upload()."');
});
