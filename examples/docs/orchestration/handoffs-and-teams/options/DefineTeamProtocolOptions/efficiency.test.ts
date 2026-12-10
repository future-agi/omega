// Pins what each variant of efficiency.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./efficiency.ts";

test("efficiency: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "lean": [
      "changelog.communication_efficiency: pass (1.00)"
    ],
    "tooChatty": [
      "changelog.communication_efficiency: FAIL (0.38)"
    ]
  });
});
