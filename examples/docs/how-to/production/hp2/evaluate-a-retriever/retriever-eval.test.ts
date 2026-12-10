// Tests "Evaluate a retriever": the per-query rows and the mean of each metric for a BM25 retriever over labelled queries.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./retriever-eval.ts";

test("the retriever's rows and metric means match the labelled queries", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const report = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "refund-time: doc-1, doc-2, doc-3 -> recall 1.00",
    "free-shipping: doc-2, doc-1, doc-3 -> recall 0.50",
    "start-refund: doc-3, doc-1, doc-2 -> recall 1.00",
    "hit rate 1.00, MRR 1.00, precision@3 0.44, recall@3 0.83, nDCG@3 0.87"
  ]);
  assert.equal(report.queries, 3);
  assert.equal(report.k, 3);
  assert.equal(report.metrics.hit_rate, 1);
  assert.equal(report.metrics.mrr, 1);
  assert.ok(Math.abs(report.metrics.precision! - 4 / 9) < 1e-9);
  assert.ok(Math.abs(report.metrics.recall! - 5 / 6) < 1e-9);
  assert.ok(Math.abs(report.rows[1]!.scores.ndcg! - 1 / (1 + 1 / Math.log2(3))) < 1e-9);
  assert.deepEqual(report.rows.map((row) => row.missingIds), [0, 0, 0]);
});
