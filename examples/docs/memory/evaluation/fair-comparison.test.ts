// The store's sweep ties the baseline in-sample and loses held-out: its optimism is the gap. The
// held-out difference carries its discordant counts and the exact p. Unequal draws are refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildFairComparison } from "@omega/memory/eval";
import { main } from "./fair-comparison.ts";

test("fair comparison: selection held out, difference paired", async () => {
  const comparison = await main();
  assert.equal(comparison.n, 12);
  assert.equal(comparison.groups, 3);
  assert.equal(comparison.ours.inSampleConfigurationId, "k10");
  assert.deepEqual(comparison.ours.folds.map((fold) => fold.selectedConfigurationId), ["k20", "k10", "k10"]);
  assert.equal(comparison.ours.optimism.toFixed(4), "0.3333");
  assert.equal(comparison.theirs.optimism, 0);
  assert.equal(comparison.inSample.difference, 0);
  assert.deepEqual(
    { onlyA: comparison.heldOut.paired.onlyA, onlyB: comparison.heldOut.paired.onlyB, p: comparison.heldOut.paired.pValue },
    { onlyA: 0, onlyB: 4, p: 0.125 }
  );
  assert.equal(comparison.heldOut.paired.favours, "b");
});

test("a side with more draws is refused", () => {
  const results = [
    { questionId: "a", groupId: "g1", score: 1 },
    { questionId: "b", groupId: "g2", score: 0 }
  ];
  const side = (name: string, n: number) => ({
    side: name,
    pool: "test",
    draws: Array.from({ length: n }, (_, i) => ({ configurationId: `c${i}`, results }))
  });
  assert.throws(
    () => buildFairComparison({ metricName: "m", ours: side("ours", 3), theirs: side("theirs", 1) }),
    /Unequal configuration budget/
  );
});
