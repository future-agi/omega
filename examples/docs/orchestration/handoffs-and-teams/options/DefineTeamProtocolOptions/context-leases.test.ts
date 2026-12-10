// Pins what each variant of context-leases.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./context-leases.ts";

test("context-leases: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "scoped": [
      "changelog.context_leases: pass (1.00)"
    ],
    "capped": [
      "changelog.context_leases: FAIL (0.33)"
    ],
    "needsWrite": [
      "changelog.context_leases: FAIL (0.00)"
    ]
  });
});
