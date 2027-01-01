// The solutions to the challenges of "Build a supervisor with specialist agents", run keyless
// against the same recorded replies as the steps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withRoutedReplay } from "@future-agi/omega-core/testing";
import { delegationResponder, goalOf, laneOf, LEAD_ANSWER, LEAD_UNFINISHED, MODEL, PLAN } from "../replies.ts";
import { GOAL } from "../02-delegate-to-a-society.ts";
import { main as approved } from "./01-approve-each-delegation.ts";
import { main as objectives } from "./02-print-each-objective.ts";

test("challenge 1: a delegation waits for the person; a refusal means nothing runs", async () => {
  const asked: string[] = [];
  const yes = await withRoutedReplay(MODEL, delegationResponder(), () =>
    approved(async (task) => {
      asked.push(task);
      return true;
    })
  );
  assert.deepEqual(asked, [GOAL], "the person was asked once, with the task");
  assert.equal(yes.requests.length, 7, "approved: the team ran (the lead twice, the role proposal, the planner, three members)");
  assert.equal(yes.result.content, LEAD_ANSWER);

  const no = await withRoutedReplay(MODEL, delegationResponder(), () => approved(async () => false));
  assert.equal(no.requests.filter((request) => laneOf(request.view) !== undefined || goalOf(request.view) !== undefined).length, 0, "no planner or member ran");
  assert.equal(no.requests.length, 2, "only the lead's two calls");
  assert.deepEqual(no.result.toolResults[0]!.content, { approval: "rejected", reason: "The buyer did not approve this split." });
  assert.match(no.requests[1]!.view.toolResults[0]!.output, /"approval":"rejected"/, "the lead is told why");
  assert.ok(String(no.result.content).endsWith(LEAD_UNFINISHED));
});

test("challenge 2: each member's objective is what the planner wrote for it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await withRoutedReplay(MODEL, delegationResponder(), () => objectives());
  assert.deepEqual(
    log.mock.calls.map((call) => String(call.arguments[0])),
    PLAN.subtasks.map((subtask) => `${subtask.id}: ${subtask.objective}`)
  );
});
