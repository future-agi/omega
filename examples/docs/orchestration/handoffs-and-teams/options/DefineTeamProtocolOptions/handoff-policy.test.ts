// Pins what each variant of handoff-policy.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./handoff-policy.ts";

test("handoff-policy: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "noPolicy": [
      "changelog.handoff_policy: FAIL (0.00)"
    ],
    "declared": [
      "changelog.handoff_policy: pass (1.00)"
    ],
    "approved": [
      "changelog.handoff_policy: pass (1.00)"
    ],
    "bare": [
      "changelog.handoff_policy: pass (1.00)"
    ]
  });
});
