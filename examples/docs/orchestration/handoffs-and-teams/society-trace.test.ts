// With the society's records in the run's trace, every society check of a full protocol passes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreOnSociety, societyRecords } from "./society-trace.ts";

test("the society records satisfy all five society checks", async () => {
  assert.deepEqual(societyRecords().map(([kind]) => kind), [
    "agent.society.formed",
    "agent.society.deliberation",
    "agent.society.deliberation",
    "agent.society.decision"
  ]);
  const verdicts = await scoreOnSociety({
    id: "council",
    minSocietyMembers: 3,
    minDeliberationContributions: 2,
    minDissent: 1,
    quorum: 2,
    minSocietyResolutionReceipts: 1
  });
  assert.deepEqual(verdicts, [
    "council.society_membership: pass (1.00)",
    "council.deliberation: pass (1.00)",
    "council.dissent_capture: pass (1.00)",
    "council.society_quorum: pass (1.00)",
    "council.society_resolution: pass (1.00)"
  ]);
});
