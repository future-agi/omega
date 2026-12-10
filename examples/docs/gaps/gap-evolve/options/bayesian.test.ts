// Options of runBayesianPopulationImprovement: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./bayesian.ts";

export const EXPECTED = [
  "as written              budget_exhausted kept 0.9, 60 checks, promoted per round: yes, no",
  "1 candidate, 0.8        budget_exhausted kept 0.9, 60 checks, promoted per round: yes, no",
  "posteriorDraws 64       budget_exhausted kept 0.9, 60 checks, promoted per round: yes, no",
  "budget 8                budget_exhausted kept 0.9, 8 checks, promoted per round: yes, no",
  "evaluationsPerRound 10  no_robust_winner kept 0.9, 17 checks, promoted per round: yes, no",
  "promotionThreshold 0.8  max_generations  kept 0.95, 41 checks, promoted per round: yes, yes",
  "maxGenerations 1        max_generations  kept 0.9, 7 checks, promoted per round: yes",
];

test("candidates, budget, per-round evaluations, threshold, draws and generations", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
