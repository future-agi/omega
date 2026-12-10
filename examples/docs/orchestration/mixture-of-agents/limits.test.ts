// The task cap rejects an oversized task, and the layer quorum stops aggregation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./limits.ts";

test("the task cap and a layer below quorum", async () => {
  assert.deepEqual(await main(), {
    oversized: "RangeError",
    stage: "layer",
    layer: 1,
    answered: [["analyst"]],
    failed: ["critic"],
    calls: ["analyst", "critic"]
  });
});
