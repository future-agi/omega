// Tests "Evaluate retrieval-augmented answers": each metric's score from scripted judge replies, and a
// recall scorer inside runModelGradedEval.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./rag-eval.ts";
import { main as scored } from "./rag-eval-scorer.ts";

test("the four metrics score the scripted verdicts", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { faithfulness, precision, recall, relevancy } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "faithfulness 0.67 (2 of 3 claims supported)",
    "context precision 0.83",
    "context recall 1.00",
    "answer relevancy 0.85 (embedding)"
  ]);
  assert.equal(faithfulness.calls, 2);
  assert.equal(precision.calls, 1);
  assert.equal(recall.calls, 2);
  assert.equal(relevancy.calls, 1);
  assert.deepEqual(faithfulness.details.claims.map((claim) => claim.contextIndex), [0, 2, null]);
});

test("a recall scorer runs inside runModelGradedEval", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await scored();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["recall 0.5, pass rate 0"]);
  assert.equal(result.passCount, 0);
});
