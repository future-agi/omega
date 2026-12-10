// Pins what each variant of coordination-quality.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./coordination-quality.ts";

test("coordination-quality: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "met": [
      "changelog.messages: pass (1.00)",
      "changelog.context_leases: pass (1.00)",
      "changelog.coordination_quality: pass (1.00)"
    ],
    "missed": [
      "changelog.commitments: FAIL (0.00)",
      "changelog.coordination_quality: FAIL (0.86)"
    ]
  });
});
