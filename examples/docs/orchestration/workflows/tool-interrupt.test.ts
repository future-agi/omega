// workflowInterrupt() parks the run at the tool step; the resume runs the tool again, and the call returns the answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tool-interrupt.ts";

test("a tool step pauses on workflowInterrupt() and finishes with the answer", async () => {
  const { parked, answered, refunds } = await main();

  assert.equal(parked.status, "waiting");
  const waiting = (parked.output as { waiting: Record<string, unknown> }).waiting;
  assert.equal(waiting.kind, "wait");
  assert.equal(waiting.interrupt, true);
  assert.equal(waiting.resumeKey, "refund:interrupt:0");
  assert.deepEqual(waiting.input, { ask: "Refund 40 USD for A-1042?" });

  assert.equal(answered.status, "succeeded");
  assert.deepEqual(answered.output, { refunded: true, order: "A-1042", amount: 40 });
  // The effect sits after the call, so it ran once: in the resumed run.
  assert.deepEqual(refunds, ["A-1042"]);
});
