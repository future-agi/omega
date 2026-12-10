// The harness ingests through the store's own put, scores three rankers through one code path, skips
// the abstention question with its reason, and builds a report whose denominator reconciles.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-harness.ts";

test("store, chance and ceiling through one harness", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { outcomes, report } = await main();

  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "store: recall_all@1 0.6667, @3 0.6667 (n=3)",
    "seeded-shuffle(12345): recall_all@1 0.0000, @3 0.3333 (n=3)",
    "oracle: recall_all@1 0.6667, @3 1.0000 (n=3)",
    "report docs-toy/v1: scored 3 of 4"
  ]);
  const [store, , oracle] = outcomes;
  assert.deepEqual(store!.skipped, [
    { questionId: "q4", reason: "abstention question has no retrievable evidence (upstream drops it too)" }
  ]);
  // The multi-hop question needs both evidence items in the top k; the store finds one of them.
  const multiHop = store!.results.find((result) => result.questionId === "q2")!;
  assert.equal(multiHop.metrics.find((m) => m.k === 3)!.recallAll, 0);
  assert.equal(multiHop.metrics.find((m) => m.k === 3)!.recallAny, 1);
  assert.equal(oracle!.results.find((result) => result.questionId === "q2")!.metrics[0]!.recallAll, 0, "k=1 cannot hold two items");
  assert.deepEqual(report.denominator, {
    scored: 3,
    available: 4,
    exclusions: [{ reason: "abstention question has no retrievable evidence (upstream drops it too)", count: 1 }]
  });
  assert.equal(report.grader.kind, "labelled-substitute");
});
