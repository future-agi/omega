// Pins what each variant of commitments.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./commitments.ts";

test("commitments: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "required": [
      "changelog.commitments: FAIL (0.00)"
    ],
    "optional": [
      "changelog.commitments: pass (1.00)"
    ]
  });
});
