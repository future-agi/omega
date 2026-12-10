// Pins what each variant of latency.ts does to its judge on a plain two-agent team run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./latency.ts";

test("latency: each variant's verdict", async () => {
  assert.deepEqual(await main(), {
    "prompt": [
      "changelog.interaction_latency: pass (1.00)"
    ],
    "tooFewEvents": [
      "changelog.interaction_latency: FAIL (0.20)"
    ]
  });
});
