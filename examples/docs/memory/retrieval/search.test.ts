// The two records that share a word with the query come back, best first; the third is not returned.
// 5.8 = 2 keywords x 1.6 + the exact phrase 1.5 + importance 0.5 x 1 + recency 1 x 0.5 + usage decay 0.1.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./search.ts";

test("search returns only matching records, scored, explained and stamped with the law", async (t) => {
  t.mock.method(console, "log", () => {});
  const results = await main();
  assert.deepEqual(
    results.map((result) => [result.record.content, Number(result.score.toFixed(2))]),
    [["Refund approval needs a manager.", 5.8], ["The refund queue is reviewed on Mondays.", 2.7]]
  );
  assert.equal(results[0]?.reason, "Hybrid retrieval matched 2 keyword tokens, exact phrase with importance and recency reranking.");
  assert.equal(results[0]?.strategy?.strategy, "focused");
  assert.equal(results[0]?.strategy?.selection, "auto");
});
