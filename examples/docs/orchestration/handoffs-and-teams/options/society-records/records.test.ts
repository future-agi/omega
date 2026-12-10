// The council's records resolve cleanly; a silent required member, a policy quorum above the votes,
// an unreferenced concern, a missing rationale and missing consolidation refs each show up.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./records.ts";

test("what each record field does to the resolution", async () => {
  assert.deepEqual(await main(), {
    asRecorded: "pass ready []",
    requiredMemberSilent: "FAIL blocked [required_member_absent]",
    policyQuorumOfFour: "FAIL blocked [quorum_not_met]",
    concernNotReferenced: "FAIL blocked [dissent_not_captured]",
    noRationale: "FAIL ready [missing_reconciliation_evidence]",
    noConsolidation: "FAIL ready [missing_consolidation_plan]"
  });
});
