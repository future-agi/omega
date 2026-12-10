// A batch shorter than its input is thrown away and every text is embedded one at a time, so no
// vector is attached to the wrong text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./batching-contract.ts";

test("embedTextsBatched rejects a short batch and falls back to embed", async () => {
  assert.deepEqual(await main(), { calls: { embed: 3, embedMany: 1 }, lengths: [5, 4, 5] });
});
