// Six texts with a repeat and an empty one: four distinct texts in batches of two. The second call
// sends only the text it has not seen.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./batching.ts";

test("maxBatch splits the misses; the cache and the empty-text rule skip the rest", async () => {
  assert.deepEqual(await main(), [["a", "b"], ["c", "d"], ["e"]]);
});
