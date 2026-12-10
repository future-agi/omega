// leaseMs sets the claim's expiry, now is the claim time, metadata lands on the delivery; a held
// claim blocks other claimers until it expires, and a claim with no leaseMs holds for 5 minutes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lease.ts";

test("the lease decides who may claim, and for how long", async () => {
  const result = await main();
  assert.deepEqual(result.claimed, {
    claimedBy: "agent:worker",
    claimExpiresAt: "2026-09-25T09:02:00.000Z",
    attempts: 1,
    metadata: { host: "ci-7" }
  });
  assert.equal(result.whileHeld, "nothing to claim", "an unexpired claim is not claimable");
  assert.deepEqual(result.afterExpiry, {
    claimedBy: "agent:backup",
    claimExpiresAt: "2026-09-25T09:07:00.000Z",
    attempts: 2
  }, "an expired claim goes to the next claimer, and the default lease is 300,000 ms");
});
