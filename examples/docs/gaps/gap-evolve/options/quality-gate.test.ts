// Options of createQualityGatedEvaluator: keyless, model-free; asserts each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./quality-gate.ts";

export const EXPECTED = [
  "defaults             robust-not-right passes false fitness 0.3333 spec 2/3 probes 5/5",
  "defaults             right-not-robust passes true  fitness 0.8003 spec 3/3 probes 3/5",
  "correctnessGate 0.6  robust-not-right passes true  fitness 1.0000 spec 2/3 probes 5/5",
  "correctnessGate 0.6  right-not-robust passes true  fitness 0.8003 spec 3/3 probes 3/5",
  "robustnessFloor 0.8  robust-not-right passes false fitness 0.3333 spec 2/3 probes 5/5",
  "robustnessFloor 0.8  right-not-robust passes false fitness 0.8003 spec 3/3 probes 3/5",
  "complexityEpsilon 0  robust-not-right passes false fitness 0.3333 spec 2/3 probes 5/5",
  "complexityEpsilon 0  right-not-robust passes true  fitness 0.8000 spec 3/3 probes 3/5",
  "referenceChars 50    robust-not-right passes false fitness 0.3333 spec 2/3 probes 5/5",
  "referenceChars 50    right-not-robust passes true  fitness 0.8000 spec 3/3 probes 3/5",
  "fuzzSeed 3           robust-not-right passes false fitness 0.3333 spec 2/3 probes 3/3",
  "fuzzSeed 3           right-not-robust passes true  fitness 0.8336 spec 3/3 probes 2/3",
];

test("the correctness gate, the robustness floor, the tie-break and the seed each change the score", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), EXPECTED);
});
