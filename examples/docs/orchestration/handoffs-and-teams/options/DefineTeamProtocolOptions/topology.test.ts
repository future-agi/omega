// Pins what each variant of topology.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./topology.ts";

test("topology: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "shaped": [
      "changelog.communication_topology: pass (1.00)"
    ],
    "tooShallow": [
      "changelog.communication_topology: FAIL (0.33)"
    ],
    "tooDense": [
      "changelog.communication_topology: FAIL (0.40)"
    ]
  });
});
