// A plain team run fails the check; with a society's records in the trace it passes, and
// two receipts are more than one decision gives.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./resolution.ts";

test("resolution: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "judge": "changelog.society_resolution workflow.agent.society_resolution {\"min\":1,\"max\":1,\"requireReady\":true,\"requireNoWarnings\":true}",
    "onTeam": [
      "changelog.society_resolution: FAIL (0.00)"
    ],
    "onSociety": [
      "changelog.society_resolution: pass (1.00)"
    ],
    "changed": [
      "changelog.society_resolution: FAIL (0.50)"
    ]
  });
});
