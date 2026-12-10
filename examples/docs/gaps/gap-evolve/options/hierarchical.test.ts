// Options of runHierarchicalGoalRsi: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./hierarchical.ts";

export const EXPECTED = [
  "defaults, trigger 1          epochs_exhausted, sub-goals sub-a@4 sub-b@5",
  "triggerAfterStalledEpochs 3  epochs_exhausted, sub-goals sub-a@6 sub-b@7",
  "stallEpsilon 0.15            epochs_exhausted, sub-goals sub-a@1 sub-b@2",
  "maxSubGoals 1                epochs_exhausted, sub-goals sub-a@4",
  "maxSubGoals 0                epochs_exhausted, sub-goals none",
];

test("the stall rule, the trigger and the cap decide when sub-goals join", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
