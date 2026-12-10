// The claim wrote a lease for host-a expiring 60 s later; a worker on this host does not recover
// the run while that lease is live, so the run stays running. The trace saw the queue and the claim.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./leases.ts";

test("a live lease held by another host blocks stale recovery", async () => {
  const { lease, recovery, record, events } = await main();
  assert.equal(lease!.host, "host-a");
  const ttl = Date.parse(lease!.expiresAt) - Date.parse(lease!.acquiredAt);
  assert.ok(ttl >= 59_000 && ttl <= 61_000, `ttl ${ttl}`);
  assert.equal(recovery.dispatched, 0);
  assert.equal(record.status, "running");
  assert.deepEqual(events, ["run.queued", "run.dispatching"]);
});
