// Pins what each variant of delegation.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./delegation.ts";

test("delegation: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "acyclic": [
      "changelog.no_circular_delegation: pass (1.00)"
    ],
    "tooFewEdges": [
      "changelog.no_circular_delegation: FAIL (0.80)"
    ]
  });
});
