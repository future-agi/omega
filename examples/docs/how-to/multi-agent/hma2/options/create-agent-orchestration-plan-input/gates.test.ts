// mergeStrategy decides which items need review; phases decide only which gates are reported, and
// only `integrate` removes a check; plan-level expectedEvidenceRefs are counted but never block.
import assert from "node:assert/strict";
import { test } from "node:test";
import { blockers, main } from "./gates.ts";

test("the defaults: every phase, reviewer_gate, so an item with no reviewer still needs review", async () => {
  const { defaults } = await main();
  assert.equal(defaults.status, "blocked");
  assert.deepEqual(defaults.issues, ["review_missing", "merge_missing"]);
  assert.deepEqual(defaults.receipt.gates.map((gate) => gate.phase), [
    "orient", "divide", "lease", "delegate", "synchronize", "review", "integrate", "consolidate"
  ]);
});

test("owner_integrates: an item with no reviewer needs no review, and still needs integrating", async () => {
  const { ownerIntegrates, ownerNoMerge } = await main();
  assert.deepEqual(ownerIntegrates.issues, ["merge_missing"]);
  // Without the integrate phase, nothing asks for a merge: the completed item is enough.
  assert.equal(ownerNoMerge.status, "ready");
  assert.deepEqual(ownerNoMerge.issues, []);
});

test("quorum_gate adds quorum_not_met alongside reviewer_gate, and operator_gate adds operator_approval_missing", () => {
  assert.deepEqual(blockers({ mergeStrategy: "quorum_gate" }).issues, ["review_missing", "quorum_not_met", "merge_missing"]);
  assert.deepEqual(
    blockers({ mergeStrategy: "operator_gate" }).issues,
    ["operator_approval_missing", "merge_missing"]
  );
});

test("dropping the review phase hides its gate, but review_missing still blocks the receipt", async () => {
  const { reviewPhaseDropped } = await main();
  assert.ok(!reviewPhaseDropped.receipt.gates.some((gate) => gate.phase === "review"));
  assert.deepEqual(reviewPhaseDropped.issues, ["review_missing"]);
  assert.equal(reviewPhaseDropped.status, "blocked");
});

test("phases are de-duplicated in order, and an empty list means every phase", () => {
  const twice = blockers({ phases: ["orient", "orient", "divide"] }).receipt;
  assert.deepEqual(twice.gates.map((gate) => gate.phase), ["orient", "divide"]);
  assert.equal(blockers({ phases: [] }).receipt.gates.length, 8);
});

test("a plan-level expectedEvidenceRefs entry is counted, and never observed, but does not block", async () => {
  const { planLevelRef } = await main();
  assert.equal(planLevelRef.status, "ready");
  assert.equal(planLevelRef.receipt.metrics.expectedEvidenceRefs, 1);
  assert.ok(!planLevelRef.receipt.evidenceRefs.includes("ci/run-42"));
});
