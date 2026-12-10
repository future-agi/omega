// The precomputed BM25 leg adds weight x (score / maxScore): the net45 record, the best BM25 hit,
// gains the full weight of 4, and the record that says "terms" twice overtakes rank 2. Weight 0
// restores the order without the leg.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lexical-leg.ts";

test("searchMemoryRecords adds the precomputed BM25 leg normalised by maxScore", async (t) => {
  t.mock.method(console, "log", () => {});
  const { leg, runs } = await main();
  assert.equal(leg.hits, 4);
  assert.equal(leg.corpusSize, 4);
  assert.ok(leg.maxScore < leg.ceiling);
  assert.deepEqual(runs["no BM25 leg"], [
    "5.90  Payment terms for goods start the net45 clock.",
    "4.30  Payment terms appear in every contract's terms annex."
  ]);
  assert.deepEqual(runs["BM25 leg"], [
    "9.90  Payment terms for goods start the net45 clock.",
    "5.01  Payment terms for services follow the terms schedule."
  ]);
  assert.deepEqual(runs["BM25 leg, weight 0"], runs["no BM25 leg"]);
});
