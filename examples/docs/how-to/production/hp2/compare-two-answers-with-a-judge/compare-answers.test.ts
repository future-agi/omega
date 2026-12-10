// Tests "Compare two answers with a judge": the order swap, a position-biased judge, semantic similarity and
// the pairwise scorer inside runModelGradedEval, from scripted judge replies.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./compare-answers.ts";

test("the judge's verdicts, the order swap and the similarity give the documented scores", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { consistent, biased, similarity, graded } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "consistent win: answer, score 1",
    "position bias: tie, score 0.5, consistent false",
    "similarity 0.60, passing true",
    "scorer pass rate 1"
  ]);
  assert.equal(consistent.calls, 2);
  assert.equal(biased.details.firstVerdict, "answer");
  assert.equal(biased.details.swappedVerdict, "reference");
  assert.equal(similarity.calls, 1);
  assert.equal(graded.passCount, 1);
});
