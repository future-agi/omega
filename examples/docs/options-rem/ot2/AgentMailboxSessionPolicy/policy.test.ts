// Every policy field changes what the store does: a second queued delivery past maxPendingDeliveries
// and an intent outside allowedIntentKinds are refused, a claim holds for defaultClaimLeaseMs, close
// waits for the acknowledgement requireAcknowledgement asks for, and after maxDeliveryAttempts the
// delivery is dead-lettered instead of claimed again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./policy.ts";

test("the session policy is recorded and enforced", async () => {
  const result = await main();
  assert.deepEqual(result.stored, {
    maxPendingDeliveries: 1,
    requireAcknowledgement: true,
    defaultClaimLeaseMs: 60000,
    maxDeliveryAttempts: 1,
    allowedIntentKinds: ["delegation"],
    metadata: { owner: "platform" }
  });
  assert.deepEqual(result.refused, {
    secondTask: "agent_mailbox_pending_limit",
    statusNote: "agent_mailbox_intent_not_allowed"
  });
  assert.equal(result.firstLeaseEnds, "2026-09-25T09:02:00.000Z", "defaultClaimLeaseMs, not the 5-minute default");
  assert.equal(result.closeWhileOwed, "agent_mailbox_acknowledgements_owed");
  assert.equal(result.claimedAgain, false);
  assert.deepEqual(result.deadLetter, {
    reason: "max_delivery_attempts",
    attempts: 1,
    maxDeliveryAttempts: 1,
    at: "2026-09-25T09:07:00.000Z",
    lastClaimedBy: "agent:worker"
  });
  assert.equal(result.closed, "closed", "a dead-lettered delivery owes no acknowledgement");
  assert.equal(result.policyChangesTheId, true);
});
