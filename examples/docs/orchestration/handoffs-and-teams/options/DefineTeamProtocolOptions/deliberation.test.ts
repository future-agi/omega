// A plain team run fails the check; with a society's records in the trace it passes, and
// a stance nobody took fails it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./deliberation.ts";

test("deliberation: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "judge": "changelog.deliberation workflow.agent.deliberation {\"min\":2,\"max\":8,\"minParticipants\":2,\"stances\":[\"support\",\"concern\"],\"requireEvidenceRefs\":true}",
    "onTeam": [
      "changelog.deliberation: FAIL (0.00)"
    ],
    "onSociety": [
      "changelog.deliberation: pass (1.00)"
    ],
    "changed": [
      "changelog.deliberation: FAIL (0.67)"
    ]
  });
});
