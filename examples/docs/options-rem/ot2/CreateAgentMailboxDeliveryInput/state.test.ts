// A delivery appended with a claim keeps it until claimExpiresAt; threadId groups a delivery and its
// replies; parentDeliveryId is recorded; an appended acknowledgement adds none of its evidence to the
// delivery's own evidenceRefs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./state.ts";

test("a delivery appended with a claim and one appended already acknowledged", async () => {
  const result = await main();
  assert.deepEqual(result.imported, {
    status: "claimed",
    attempts: 1,
    claimedBy: { id: "agent:worker", kind: "agent" }
  });
  assert.equal(result.backupBeforeExpiry, "nothing to claim");
  assert.deepEqual(result.thread, ["fix-upload", "progress"]);
  assert.equal(result.replyParent, true);
  assert.deepEqual(result.closed, { status: "acknowledged", acknowledgedBy: "agent:worker", evidenceRefs: [] });
});
