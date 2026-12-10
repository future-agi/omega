// Repeats inside one call are computed once; batchSize caps each compute call; a second call with the
// same namespace and cache computes nothing; a new namespace recomputes; onProgress sees each batch;
// a compute that returns the wrong number of values is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cache.ts";

test("computeCached namespaces, batches and cache hits", async () => {
  const { first, second, renamed, batches, progress, mismatch } = await main();
  assert.deepEqual(first.values, [5, 4, 5, 5]);
  assert.deepEqual(first.stats, { requested: 4, distinct: 3, hits: 0, computed: 3, batches: 2 });
  assert.deepEqual(second.stats, { requested: 4, distinct: 3, hits: 3, computed: 0, batches: 0 });
  assert.equal(renamed.stats.computed, 3, "a new namespace is a new key");
  assert.deepEqual(batches.slice(0, 2), [["alpha", "beta"], ["gamma"]]);
  assert.equal(progress.length, 4, "one progress call per batch across the two computing calls");
  assert.match(mismatch, /^computeCached: compute returned 0 values for 1 inputs/);
});
