// Pins what each variant of handoff-integrity.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./handoff-integrity.ts";

test("handoff-integrity: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "intact": [
      "changelog.handoff_integrity: pass (1.00)"
    ],
    "missingKey": [
      "changelog.handoff_integrity: FAIL (0.00)"
    ],
    "noneAllowed": [
      "changelog.handoff_integrity: FAIL (0.00)"
    ],
    "relaxed": [
      "changelog.handoff_integrity: pass (1.00)"
    ]
  });
});
