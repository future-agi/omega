// An expired lease does not let another agent acknowledge; a blank takeover reason is refused; a
// takeover moves the claim to the acknowledger and records who it was taken from and why; re-claiming
// after expiry needs no takeover.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./takeover.ts";

test("who may acknowledge a claimed delivery", async () => {
  const result = await main();
  assert.equal(result.afterExpiry, "agent_mailbox_acknowledgement_not_claimant");
  assert.equal(result.blankReason, "agent_mailbox_acknowledgement_not_claimant");
  assert.deepEqual(result.taken, {
    status: "acknowledged",
    claimedBy: "agent:backup",
    claimedAt: "2026-09-25T09:06:00.000Z",
    takeover: {
      from: "agent:worker",
      to: "agent:backup",
      reason: "agent:worker lost its VM",
      at: "2026-09-25T09:06:00.000Z"
    }
  });
  assert.equal(result.reclaimedThenAcknowledged, "agent:backup acknowledged");
});
