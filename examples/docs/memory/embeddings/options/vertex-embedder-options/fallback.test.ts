// A 429 degrades the call to an 8-number fallback vector flagged degraded and reports the reason;
// the fallback is not cached, so the next call reaches the endpoint and gets the real vector.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fallback.ts";

test("a failed call falls back, reports, and is retried on the next call", async () => {
  const { reasons, during, after } = await main();
  assert.deepEqual(reasons, ["vertex embed failed: 429 quota exceeded"]);
  assert.equal(during?.degraded, true);
  assert.equal(during?.vector.length, 8);
  assert.deepEqual(after, { vector: [1, 0, 0, 0, 0, 0, 0, 0] });
});
