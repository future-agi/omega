// repeats runs each case three times; a case passes only when every run passed, and its score is the mean.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./repeats.ts";

test("repeats and concurrency: three runs per case, a pass rate and a score spread for each", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, lines } = await main();
  assert.deepEqual(lines, [
    "case-1: passed, 3/3 runs passed, mean 1.000, stddev 0.000",
    "case-2: failed, 2/3 runs passed, mean 0.667, stddev 0.471"
  ]);
  assert.deepEqual(result.caseResults[1]!.samples!.map((sample) => [sample.repeat, sample.passed]), [[1, true], [2, false], [3, true]]);
  assert.equal(result.caseResults[1]!.output.content, "an order has shipped.", "the case shows its failing run");
  assert.deepEqual([result.passedCases, result.failedCases], [1, 1]);
});
