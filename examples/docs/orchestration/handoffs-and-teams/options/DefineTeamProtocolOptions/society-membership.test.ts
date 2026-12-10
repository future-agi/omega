// A plain team run fails the check; with a society's records in the trace it passes, and
// a role nobody holds fails it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./society-membership.ts";

test("society-membership: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "judge": "changelog.society_membership workflow.agent.society_membership {\"minSocieties\":1,\"maxSocieties\":2,\"minMembers\":2,\"roles\":[\"owner\",\"reviewer\"],\"memberIds\":[\"planner\"],\"requirePolicy\":true,\"requirePurpose\":true}",
    "onTeam": [
      "changelog.society_membership: FAIL (0.00)"
    ],
    "onSociety": [
      "changelog.society_membership: pass (1.00)"
    ],
    "changed": [
      "changelog.society_membership: FAIL (0.00)"
    ]
  });
});
