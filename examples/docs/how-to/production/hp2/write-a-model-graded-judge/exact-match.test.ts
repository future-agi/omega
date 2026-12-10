import assert from "node:assert/strict";
import test from "node:test";
import { exactMatchOptions, normalizedEqualityScorer } from "./exact-match.ts";

for (const [expected, actual, score] of [
  ["Alice follows Bob", "Bob follows Alice", 0],
  ["go now", "go go now", 0],
  ["  GO\n now ", "go now", 1],
  ["", " \t", 1],
  ["go", "", 0]
] as const) {
  test(`normalized equality: ${JSON.stringify(expected)} / ${JSON.stringify(actual)}`, async () => {
    assert.equal(await normalizedEqualityScorer(expected, actual), score);
    assert.equal(exactMatchOptions.scorer, normalizedEqualityScorer);
    assert.equal(exactMatchOptions.passThreshold, 1);
    assert.equal((await exactMatchOptions.scorer(expected, actual)) >= exactMatchOptions.passThreshold, score === 1);
  });
}
