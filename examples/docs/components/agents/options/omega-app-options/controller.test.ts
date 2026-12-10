// OmegaAppOptions `controller`: the receipt labels, their defaults, and the two refusals.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, statedRuntime } from "./controller.ts";

test("controller labels land in the receipt; defaults follow the runtime; bad labels are refused", () => {
  const { unlabelled, labelled, refusals } = main();

  assert.equal(unlabelled.organProfileId, "omega-organ-profile/default/v1");
  assert.equal(unlabelled.budgetMode, "unbounded");
  assert.equal(unlabelled.resolvedRuntime.approval.mode, "deny");

  assert.equal(labelled.organProfileId, "support-desk/v3");
  assert.equal(labelled.budgetMode, "per-run-cap");
  assert.equal(labelled.resolvedRuntime.approval.mode, "human-review");

  assert.deepEqual(refusals, [
    "canonical agent controller organProfileId must be a non-empty normalized string",
    "canonical agent controller non-deny approval posture requires an approval handler"
  ]);
});

test("a stated resolvedRuntime that matches is kept; one that no longer matches the runtime throws a TypeError", () => {
  const { stated, kept, drifted } = statedRuntime();
  assert.deepEqual(kept, stated);
  assert.equal(stated.approval.riskThreshold, "high");
  assert.ok(drifted instanceof TypeError);
  assert.equal(drifted.message, "canonical agent controller resolvedRuntime.approval must match runtime approval posture");
});
