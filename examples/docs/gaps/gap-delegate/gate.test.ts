// The patch release gate, keyless. The second test pins the limit the page states: the gate
// checks its required stages only at consolidation, so a merge can be recorded with no review.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  openCodeWorkerPatchReleaseGate,
  recordCodeWorkerPatchConsolidation,
  recordCodeWorkerPatchMerge
} from "@omega/core";
import { main } from "./gate.ts";

export const EXPECTED = [
  "opened: captured; required: reviewed, merged, consolidated",
  "consolidate while merge is pending: refused record_consolidation from merge_pending",
  "path: review_pending -> reviewed -> merge_pending -> merged -> consolidated",
  "receipts: code-review-1, merge-1, rest-1",
  "rejected: rejected (no test covers the discount)",
  "merge after rejection: refused record_merge from rejected"
];

test("the gate moves one legal step at a time and a rejection is final", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { gate } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(gate.status, gate.stage);
});

test("limit: a merge is recorded without a review; only consolidation checks the required stages", () => {
  const gate = openCodeWorkerPatchReleaseGate({
    patchRef: "patch-unreviewed",
    policy: { reviewRequired: true, mergeRequired: true, restCycleRequired: true }
  });
  const merged = recordCodeWorkerPatchMerge(gate, { receiptRef: "any text is accepted" });
  assert.equal(merged.stage, "merged");
  assert.throws(() => recordCodeWorkerPatchConsolidation(merged),
    /required stage\(s\) not satisfied: reviewed/);
});
