// The needs_review decision becomes a request_review action: one paused durable run carrying the
// action key. Re-planning the unchanged journal gives the same plan id, so the second apply is a
// no-op and still one run exists.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./review-run.ts";

test("a recovery plan's action is applied once as a paused review run", async () => {
  const { plan, replanned, first, second, runs } = await main();
  assert.equal(plan.decision, "needs_review");
  assert.equal(replanned.planId, plan.planId);
  assert.match(plan.planId, /^dtrp-/);
  assert.equal(first.action, "request_review");
  assert.equal(first.applied, true);
  assert.equal(first.actionKey, `${plan.planId}::order-A-1042::e1::request_review`);
  assert.equal(second.applied, false);
  assert.equal(second.counts.alreadyApplied, 1);
  assert.equal(runs.length, 1);
  assert.equal(runs[0]!.status, "paused");
  assert.equal(runs[0]!.input.input, "Did order order-A-1042 ship? Pending: ship");
  assert.equal(runs[0]!.metadata!.durableTaskRecoveryActionKey, first.actionKey);
  assert.deepEqual(runs[0]!.metadata!.durableTaskRecoveryMetadata, { pager: "ops" });
});
