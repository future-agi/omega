// The runtime recalls with the agent's policy, packs with topK and contextBudget, and appends the
// rendered pack to the system prompt of the model request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main } from "./agent-context.ts";
import { ANSWER, REFUND_DESK } from "./replies.ts";

test("the model's system prompt carries the instructions, then the budgeted pack", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: REFUND_DESK }, main);

  assert.equal(result.content, ANSWER);
  const system = requests[0]!.view.system;
  assert.ok(system.startsWith("Answer in one sentence, from memory.\n\nMemory context (ctxv_"), system);
  assert.match(system, /\[mem:mem_[0-9a-f-]+\] \[workspace\] score=8\.00 .*Refund approval: a manager signs/);
  assert.match(system, /A refund goes back to the original card\.\nOmitted memories due to budget: 1$/);
  assert.equal(system.includes("The office closes"), false, "a record with no matching term is not recalled");
  assert.deepEqual(result.memoriesRecalled?.map((record) => record.content), [
    "Refund approval: a manager signs any refund over 500 USD.",
    "A refund goes back to the original card."
  ]);
});
