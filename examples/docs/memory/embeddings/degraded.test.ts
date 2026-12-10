// Two records, one degraded vector: the index keeps one. Vectors of different lengths have cosine 0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./degraded.ts";

test("degraded vectors stay out of the index; mismatched lengths score 0", async () => {
  assert.deepEqual(await main(), { indexed: 1, mismatched: 0 });
});
