// errorClassThreshold + instructionGuards: a recurring error class appends its sentence to
// `instructions`; a sentence already there, or a missing half, proposes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./instruction-guard.ts";
import { promoted } from "./promote.ts";
import { propose, SPEC } from "./propose.ts";

const SENTENCE = "Ask for the order id before you promise a refund.";

test("each class over the threshold appends its own sentence", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    `threshold 2               append_instruction on instructions: append "${SENTENCE}"`,
    `threshold 1               append_instruction on instructions: append "${SENTENCE}"`,
    `                          append_instruction on instructions: append "Quote prices in the customer's currency."`,
    "no instructionGuards      no change",
    "sentence already there    no change"
  ]);
});

test("the promoted spec's instructions gain the sentence on a new line", () => {
  const signals = { errorClasses: { "refund-without-order-id": 2 } };
  const guards = { "refund-without-order-id": SENTENCE };
  const { proposal } = propose("", signals, { errorClassThreshold: 2, instructionGuards: guards });
  assert.equal(proposal.changes[0]?.kind, "append_instruction");
  assert.equal(proposal.changes[0]?.field, "instructions");
  assert.equal(promoted(SPEC, proposal).instructions, `${SPEC.instructions}\n${SENTENCE}`);
  assert.equal(propose("", signals, {}).proposal.changes.length, 0);
  assert.equal(propose("", signals, { instructionGuards: guards }).proposal.changes.length, 0);
});
