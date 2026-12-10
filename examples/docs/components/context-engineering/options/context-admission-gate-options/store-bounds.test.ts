// The store group's effect: evicted bodies cannot be expanded, and the reference counts that earn
// full admission age (halveEvery) and are bounded (sketchMaxKeys).
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./store-bounds.ts";

test("store bounds evict, and aged or dropped counts stop a re-read from being whole", async () => {
  const result = await main();
  const miss = { ok: false, error: 'no stored output "x1" (unknown id, or evicted from the bounded store)' };

  assert.deepEqual(result.evicted, miss, "maxEntries 1: the first body was evicted by the second");
  assert.deepEqual(result.overBudget, miss, "maxStoredChars 10,000: two 9,616-character bodies do not fit");
  assert.equal(result.byDefault, true);
  assert.equal(result.halvedEachTwo, false, "halveEvery 2: the count is halved before the re-read counts");
  assert.equal(result.sixteenBetweenByDefault, true);
  assert.equal(result.sixteenKeys, false, "sketchMaxKeys 16: the first key's count was dropped");
});
