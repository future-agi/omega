// closeSession defaults to closed; closed and archived refuse new deliveries, paused and open accept
// them; queued work stays claimable after a close; evidence and metadata are merged, not replaced.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./close.ts";

test("what each close status does", async () => {
  const result = await main();
  assert.deepEqual(result.closed, {
    status: "closed",
    updatedAt: "2026-09-25T10:00:00.000Z",
    evidenceRefs: ["pr:512", "ci:run/5120"],
    metadata: { team: "platform", closedBy: "agent:lead" }
  });
  assert.equal(result.whileClosed, "agent_mailbox_session_closed");
  assert.equal(result.leftoverStillClaimable, true, "closing does not touch deliveries already queued");
  assert.equal(result.paused, "paused");
  assert.equal(result.whilePaused, "queued");
  assert.equal(result.whileArchived, "agent_mailbox_session_archived");
  assert.equal(result.reopened, "open");
  assert.equal(result.unknown, "Agent mailbox session not found: ambs-unknown");
});
