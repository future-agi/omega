// Entropy of outcomes, the depth policy it drives, and the policy's thresholds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { entropyFromOutcomes, entropyShouldDecompose } from "@omega/core";
import { main } from "./entropy.ts";

export const EXPECTED = [
  "Estimate the Q3 cloud bill  verified   output 1200, entropy 0.92, may split true",
  "Compute spend for Q3        verified   output 900, entropy 0.00, may split false",
  "Storage spend for Q3        verified   output 300, entropy 0.00, may split false"
];

test("the uncertain root splits; its agreeing parts are solved in place", async (t) => {
  t.mock.method(console, "log", () => {});
  const { tree, lines } = await main();
  assert.deepEqual(lines, EXPECTED);
  assert.equal(tree.root.status, "verified", "the composed total (1200) passed its check");
});

test("entropy and the depth policy's options", () => {
  assert.equal(entropyFromOutcomes(["a", "a", "a"]), 0);
  assert.equal(entropyFromOutcomes(["a", "b", "c"]), 1);
  assert.equal(entropyFromOutcomes([1]), 0, "one outcome is never uncertain");
  assert.equal(entropyFromOutcomes([{ v: 1 }, { v: 2 }], (o) => String(o.v % 1)), 0, "keyOf buckets");
  assert.equal(entropyShouldDecompose({ depth: 2, entropy: 0.25 }), false, "below the default 0.3");
  assert.equal(entropyShouldDecompose({ depth: 2, entropy: 0.25 }, { entropyThreshold: 0.2 }), true);
  assert.equal(entropyShouldDecompose({ depth: 0, entropy: 0 }, { minDepth: 1 }), true);
  assert.equal(entropyShouldDecompose({ depth: 16, entropy: 1 }), false, "the default bound is 16");
  assert.equal(entropyShouldDecompose({ depth: 3, entropy: 1 }, { maxDepthBound: 3 }), false);
});
