// With a society, a ready plan also needs the society's session to be ready: formed, deliberated and
// decided. The critic's id is carried on the decision as dissent. With no societyTrace, the session
// is checked against an empty trace and the cycle is gated.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, societySessionPlan } from "./society.ts";

test("a society that formed, deliberated and decided lets the cycle dispatch, carrying dissent", async () => {
  const { agreed } = await main();
  assert.equal(agreed.societyReceipt?.status, "ready");
  assert.equal(agreed.status, "dispatched");
  assert.deepEqual(agreed.decision?.dissentMemberIds, ["agent:critic"]);
  assert.equal(agreed.decision?.societyReceiptId, agreed.societyReceipt?.receiptId);
  assert.equal(agreed.decision?.rationale, `Society session ${agreed.societyReceipt?.receiptId} status: ready`);
});

test("the session plan names the topic the trace must use; critics are dissent members", () => {
  assert.equal(societySessionPlan.topicId, "ship-2.4.0");
  assert.deepEqual(societySessionPlan.dissentMemberIds, ["agent:critic"]);
  assert.deepEqual(societySessionPlan.requiredMemberIds, ["agent:lead"]);
});

test("without a societyTrace the session has no events: the cycle is gated with its blockers", async () => {
  const { noDeliberation } = await main();
  assert.equal(noDeliberation.orchestrationReceipt.status, "ready");
  assert.equal(noDeliberation.societyReceipt?.status, "blocked");
  assert.equal(noDeliberation.status, "gated");
  assert.deepEqual(noDeliberation.gateBlockers.slice(0, 4), [
    "society_not_formed", "missing_deliberation", "required_member_absent", "missing_decision"
  ]);
  // Without a societySessionPlan, the topic is `<planId>:session`.
  assert.equal(noDeliberation.societyReceipt?.topicId, "notes:session");
});
