// The renewal moves the deadline to 18,000, so worker-b gets nothing at 17,000 and the job at 19,000
// (one expiry counts as an attempt). worker-a's late complete is stale; worker-b's complete after
// its own deadline is expired; the sweep then requeues the job.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./leases.ts";

test("lease visibility, renewal, stale and expired leases", async () => {
  const { renewed, stillHeld, taken, refused, swept } = await main();
  assert.equal(renewed.leaseExpiresAt, 18_000);
  assert.equal(stillHeld, undefined);
  assert.equal(taken.item.attempts, 1);
  assert.equal(taken.item.lastError, "lease expired at 18000 (visibility timeout)");
  assert.deepEqual(refused, ["WorkQueueStaleLeaseError", "WorkQueueLeaseExpiredError"]);
  assert.deepEqual(swept.map((item) => [item.state, item.attempts]), [["queued", 2]]);
});
