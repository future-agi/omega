// A plain team run fails the check; with a society's records in the trace it passes, and
// counting only blocks as dissent finds none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./dissent.ts";

test("dissent: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "judge": "changelog.dissent_capture workflow.agent.dissent_capture {\"min\":1,\"max\":3,\"stances\":[\"concern\",\"block\"],\"requireDecisionRefs\":true}",
    "onTeam": [
      "changelog.dissent_capture: FAIL (0.00)"
    ],
    "onSociety": [
      "changelog.dissent_capture: pass (1.00)"
    ],
    "changed": [
      "changelog.dissent_capture: FAIL (0.00)"
    ]
  });
});
