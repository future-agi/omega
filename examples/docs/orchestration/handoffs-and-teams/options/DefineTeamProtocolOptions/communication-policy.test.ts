// Pins what each variant of communication-policy.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./communication-policy.ts";

test("communication-policy: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "bounded": [
      "changelog.communication_policy: pass (1.00)"
    ],
    "denied": [
      "changelog.communication_policy: FAIL (0.00)"
    ],
    "reviewed": [
      "changelog.communication_policy: FAIL (0.00)"
    ],
    "tolerated": [
      "changelog.communication_policy: pass (1.00)"
    ]
  });
});
