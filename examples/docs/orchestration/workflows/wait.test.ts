// The wait step parks the run with its resume key and reason; the resumed run exposes the value as
// `nodes.<id>.value`, and the step before the wait does not run again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./wait.ts";

test("a wait step parks the run until a resume carries its value", async () => {
  const { parked, answered } = await main();

  assert.equal(parked.status, "waiting");
  const waiting = (parked.output as { waiting: Record<string, unknown> }).waiting;
  assert.equal(waiting.kind, "wait");
  assert.equal(waiting.resumeKey, "customer-reply");
  assert.equal(waiting.reason, "Waiting for the customer to answer the email.");

  assert.equal(answered.status, "succeeded");
  assert.deepEqual(answered.output, { ticket: "T-77", answer: "Order A-1042." });
  const reply = answered.steps.find((step) => step.nodeId === "reply" && step.status === "succeeded")!;
  assert.deepEqual((reply.output as { resumed: boolean; value: string }).resumed, true);
  // `ask` ran once, in the first run; the resumed run carries its step over and does not repeat it.
  assert.equal(answered.steps.filter((step) => step.nodeId === "ask").length, 1);
});
