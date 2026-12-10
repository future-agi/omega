// Options of createEvolutionaryModelPool: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./model-pool.ts";

export const EXPECTED = [
  "defaults              fitness A 0.83 B 0.35, odds A 0.67 B 0.33, picks A",
  "learningRate 0.8      fitness A 1.00 B 0.10, odds A 0.85 B 0.15, picks A",
  "explorationFloor 0.6  fitness A 0.83 B 0.35, odds A 0.58 B 0.42, picks A",
  "initialFitness 0.9    fitness A 0.97 B 0.63, odds A 0.59 B 0.41, picks A",
  "rng always 0.99       fitness A 0.83 B 0.35, odds A 0.67 B 0.33, picks B",
  "restored: 3 + 2 trials; one win moves B to 0.37",
];

test("rate, floor, start and random source; fromJSON keeps counts but not the rate", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
