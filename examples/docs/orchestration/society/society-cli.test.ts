// omega society form gives each role to the candidate whose content words match it; optimize proposes moving
// review from ana to cy, ignores the research record with only 2 samples, and applies nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./society-cli.ts";

test("form and optimize", async () => {
  assert.deepEqual(await main(), [
    "omega society form",
    "  researcher: ana (fitScore 32)",
    "  reviewer: cy (fitScore 32)",
    "omega society optimize",
    "  review: ana -> cy (gain 0.37)",
    "  applied: false"
  ]);
});
