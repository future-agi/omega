// Promotion through a promotion gate, a rollback record, and the three refusals.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPromotedAgentReleaseRecord } from "@omega/core";
import { main } from "./promote.ts";
import { summarizerContract } from "./summarizer.ts";

test("the released agent's contract is ready: it has a tool and a sandbox root", () => {
  const contract = summarizerContract("2026-09-24T10:00:00.000Z");
  assert.equal(contract.status, "ready");
  assert.deepEqual(contract.issues, []);
});

test("promote through a gate, roll back, and refuse what is not promotable", () => {
  const { ready, staged, promoted, rolledBack, refused } = main();
  // Promotion makes a new record; the ready one is unchanged. With no environment, the release's own.
  assert.equal(ready.status, "ready");
  assert.deepEqual([staged.status, staged.environment, ready.environment], ["promoted", "development", "development"]);
  // A promoted record may be promoted again.
  assert.notEqual(promoted.id, staged.id);
  assert.deepEqual([promoted.status, promoted.environment], ["promoted", "production"]);
  assert.equal(promoted.metadata?.promotedFromReleaseId, staged.id);
  assert.equal(promoted.metadata?.promotedBy, "release-lead");
  // promotedAt is the record's createdAt and the time the gates were evaluated again.
  assert.equal(promoted.createdAt, "2026-09-25T09:00:00.000Z");
  assert.equal(promoted.metadata?.promotionReadinessEvaluatedAt, "2026-09-25T09:00:00.000Z");
  // reason and metadata go into the record's metadata.
  assert.equal(promoted.metadata?.reason, "canary green for 24 hours");
  assert.equal(promoted.metadata?.changeTicket, "4521");
  // The gate's decision is recorded on the promoted record.
  assert.equal(promoted.metadata?.promotionDecision, "promote");
  assert.equal(promoted.metadata?.promotionReceiptCount, 1);
  assert.equal(promoted.metadata?.promotionDecidedBy, "omega-promotion-policy");
  // A rollback is a new record that names the one it rolls back; it checks no gates.
  assert.deepEqual([rolledBack.status, rolledBack.rollbackOf], ["rolled_back", promoted.id]);
  assert.equal(rolledBack.metadata?.rolledBackBy, "on-call");
  assert.equal(rolledBack.metadata?.reason, "error rate above the SLO");
  assert.equal(rolledBack.metadata?.incident, "pager-2291");
  assert.equal(rolledBack.environment, "production");
  assert.deepEqual(refused, {
    "canary failed": "release_promotion_refused (reject)",
    "not ready": "Agent release '<release id>' is not ready (review_required).",
    "rolled back": "Agent release '<release id>' is rolled_back and cannot be promoted."
  });
});

test("the promoted id comes from the source, environment, promoter and reason, not the time", () => {
  const { staged, promoted } = main();
  const again = createPromotedAgentReleaseRecord(staged, {
    environment: "production",
    promotedBy: "release-lead",
    promotedAt: "2026-09-26T09:00:00.000Z",
    reason: "canary green for 24 hours"
  });
  assert.equal(again.id, promoted.id);
  const otherReason = createPromotedAgentReleaseRecord(staged, { environment: "production", promotedBy: "release-lead" });
  assert.notEqual(otherReason.id, promoted.id);
  // metadata is merged last, so it can overwrite the lineage the promotion writes.
  const overwritten = createPromotedAgentReleaseRecord(staged, { metadata: { promotedFromReleaseId: "elsewhere" } });
  assert.equal(overwritten.metadata?.promotedFromReleaseId, "elsewhere");
});
