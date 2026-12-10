// A plain team run fails the check; with a society's records in the trace it passes, and
// a quorum of 4 is more than took part.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./quorum.ts";

test("quorum: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "judge": "changelog.society_quorum workflow.agent.society_quorum {\"min\":1,\"max\":2,\"status\":\"approved\",\"quorum\":2,\"quorumPercent\":0.5,\"requireEvidenceRefs\":true,\"requireRationale\":true}",
    "onTeam": [
      "changelog.society_quorum: FAIL (0.00)"
    ],
    "onSociety": [
      "changelog.society_quorum: pass (1.00)"
    ],
    "changed": [
      "changelog.society_quorum: FAIL (0.00)"
    ]
  });
});
