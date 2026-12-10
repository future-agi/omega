// The label names the outcome; limit caps what the store returns (the rest of the ranking is padded
// in corpus order); a query for another tenant returns nothing from this one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./query-and-limit.ts";

test("ranker label, query and limit", async () => {
  const { full, capped, wrongTenant } = await main();
  assert.equal(full.ranker, "full");
  assert.equal(capped.ranker, "top-1");
  assert.equal(full.rankings[0]!.returnedCount, 3);
  assert.equal(capped.rankings[0]!.returnedCount, 1);
  assert.equal(capped.rankings[0]!.rankedIds.length, 3, "completed with the corpus order");
  assert.equal(capped.results[0]!.metrics[0]!.recallAll, 1, "the one returned record is the evidence");
  assert.equal(wrongTenant.rankings[0]!.returnedCount, 0);
});
