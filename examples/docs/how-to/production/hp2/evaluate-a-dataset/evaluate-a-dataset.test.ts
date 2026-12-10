// Tests "Evaluate a dataset": three examples through a stand-in target, one code evaluator, a scripted LLM judge
// and a summary evaluator.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./evaluate-a-dataset.ts";

test("the evaluators and the summary score the three examples", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "refund-window: contains 1, helpful true (states the window)",
    "refund-method: contains 1, helpful true (states the method)",
    "shipping: contains 0, helpful false (gives no date)",
    "accuracy 0.67, helpful rate 0.67"
  ]);
  assert.deepEqual(result.rows.map((row) => row.exampleId), ["refund-window", "refund-method", "shipping"]);
  assert.deepEqual(result.stats, { examples: 3, runs: 3, targetErrors: 0, evaluatorErrors: 0 });
  assert.equal(result.aggregates.contains!.meanScore, 2 / 3);
  assert.deepEqual(result.summaryErrors, []);
});
