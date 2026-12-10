// Options of runRsiGoal and runRsiPortfolio: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rsi-goal.ts";

export const EXPECTED = [
  "no heldOut             verified true  nodes 4  held-out not run",
  "heldOut                verified true  nodes 4  held-out true",
  "entropyThreshold 0.9   verified false nodes 1  held-out not run",
  "entropyOf always 0     verified false nodes 1  held-out not run",
  "maxDepthBound 0        verified false nodes 1  held-out not run",
  "portfolio limit 1, concurrency 4: order abc, peak 3",
  "portfolio limit 3, concurrency 4: order abc, peak 9",
  "portfolio limit 3, concurrency 1: order abc, peak 3",
];

test("splitting, held-out grading and parallel width", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
