// received and handled make the delivery acknowledged, declined makes it cancelled, blocked and
// failed carry over; at becomes updatedAt; evidence and artifact refs join
// the delivery's own; an acknowledged delivery is never claimed again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./ack.ts";

test("what an acknowledgement does to its delivery", async () => {
  const result = await main();
  assert.deepEqual(result.outcome, {
    received: "acknowledged",
    handled: "acknowledged",
    declined: "cancelled",
    blocked: "blocked",
    failed: "failed"
  });
  assert.deepEqual(result.handled, {
    updatedAt: "2026-09-25T09:30:00.000Z",
    acknowledgement: {
      status: "handled",
      by: { id: "agent:worker" },
      at: "2026-09-25T09:30:00.000Z",
      summary: "Added a retry",
      evidenceRefs: ["ci:run/5120"],
      artifactRefs: ["patch:upload-retry.diff"],
      metadata: { minutes: 27 }
    },
    evidenceRefs: ["issue:89", "ci:run/5120", "patch:upload-retry.diff"]
  });
  assert.equal(result.claimableAgain, "no");
});
