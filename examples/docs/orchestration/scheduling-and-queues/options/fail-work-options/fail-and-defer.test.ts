// The retried job is queued again with one attempt and a notBefore 30 s out; the permanent failure is
// `failed` and releases its key, so the same key can be submitted again; the deferred job keeps its
// attempt count at zero.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fail-and-defer.ts";

test("fail with retryInMs, fail as not retryable, and defer", async () => {
  const { retried, permanent, deferred, reopened } = await main();
  assert.deepEqual([retried.state, retried.attempts, retried.notBefore], ["queued", 1, 30_000]);
  assert.deepEqual([permanent.state, permanent.lastError], ["failed", "account closed"]);
  assert.deepEqual([deferred.state, deferred.attempts, deferred.notBefore], ["queued", 0, 3_600_000]);
  assert.equal(reopened.deduped, false);
});
