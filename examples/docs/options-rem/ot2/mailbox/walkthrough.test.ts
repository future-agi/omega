// One delegation through a file-backed mailbox: the claim hands the delivery to the worker, the
// acknowledgement closes it with its evidence, and another store instance reads what was written.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./walkthrough.ts";

test("a delegation is claimed, acknowledged and read back from the file", async () => {
  const { session, sent, claimed, done, summary } = await main();
  assert.match(session.id, /^ambs-[0-9a-f]{16}$/);
  assert.equal(session.status, "open");
  assert.match(sent.id, /^ambd-[0-9a-f]{16}$/);
  assert.equal(sent.sequence, 1);
  assert.equal(sent.status, "queued");
  assert.equal(sent.requiresAck, true);
  assert.equal(claimed?.id, sent.id);
  assert.equal(claimed?.status, "claimed");
  assert.equal(claimed?.claimedBy?.id, "agent:worker");
  assert.equal(done.status, "acknowledged");
  assert.equal(done.acknowledgement?.summary, "Added a retry with backoff");
  assert.deepEqual(done.evidenceRefs, ["ci:run/5120"]);
  assert.equal(summary.deliveryCount, 1);
  assert.equal(summary.acknowledgedCount, 1);
  assert.equal(summary.pendingCount, 0);
});
