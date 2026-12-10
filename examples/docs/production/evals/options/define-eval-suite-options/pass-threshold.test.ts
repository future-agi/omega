// passThreshold decides a case whose required judges passed; it cannot rescue a failed required judge.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./pass-threshold.ts";

const verdicts = (result: Awaited<ReturnType<typeof main>>["strict"]) =>
  result.caseResults.map((c) => [c.id, c.score, c.passed]);

test("the default threshold of 1 fails a case on its non-required judge", async () => {
  const { strict } = await main();
  // "Echo: Refund order A-100." names the order but does not say "refunded": 1 of 2 judges, score 0.5.
  assert.deepEqual(verdicts(strict), [["refund", 0.5, false], ["wrong-order", 0, false]]);
  assert.equal(strict.passed, false);
});

test("passThreshold 0.5 passes that case; the failed required judge still fails the other", async () => {
  const { lenient } = await main();
  assert.deepEqual(verdicts(lenient), [["refund", 0.5, true], ["wrong-order", 0, false]]);
  assert.equal(lenient.passedCases, 1);
  assert.equal(lenient.score, 0.25, "the suite score is the mean of the case scores");
});
