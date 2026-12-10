import assert from "node:assert/strict";
import { test } from "node:test";
import { standInJudge } from "./stand-in-judge.ts";
import { main } from "./refusals.ts";

test("buildJScoreReport refuses every input that would publish a misleading number", async (t) => {
  t.mock.method(console, "log", () => {});
  const refusals = await main(standInJudge);
  assert.deepEqual(refusals, {
    "judgeCallFailures 2": "The judge transport reported 2 failed call(s)",
    "an empty verdict": "1 of 4 judged questions have EMPTY grader output (first: q1)",
    "an answer missing": "1 judged questions have no recorded answer (first: q1)",
    "a cut-off answer":
      "1 of 4 answers stop mid-clause (25.00%), above the 0.50% floor, at maxOutputTokens=1024",
    "an unprefixed extra metric": 'Extra metric "J-score with no memory" has no bracketed prefix',
    "available 6": "Denominator does not reconcile"
  });
});
