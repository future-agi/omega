// Options of recursivelySelfImprove: keyless, model-free; asserts each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./recursive.ts";

export const EXPECTED = [
  "maxGenerations 3, budget 5  max_generations  final 3, 4 evaluations, 2 budget left",
  "maxGenerations 5, budget 2  budget_exhausted final 2, 3 evaluations, 0 budget left",
  "stopWhenInitialPasses       already_passing  final 6, 1 evaluations, 5 budget left",
  "minFitnessDelta 0.15        no_improvement   final 0, 2 evaluations, 4 budget left",
  "priorEvaluation given       max_generations  final 3, 3 evaluations, 2 budget left"
];

test("the smaller of maxGenerations and budget caps the attempts; the other options stop early", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});
