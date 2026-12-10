// The profile's parts: consolidation by pressure on the injected clock (consolidated episodes stay in
// memory, so pressure holds); the stall threshold; each bias-guard threshold turning its flag off; and the learning source label.
// Cluster size and tag similarity decide what consolidation merges.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbodimentProfile, InMemoryEmbodiedLearningSink } from "@omega/core";
import { main } from "./organs.ts";

test("each part's options have their documented effect", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "memory:    pressure, then pressure after 30 s, pressure after 61 s",
    "curiosity: stalled at 0.2 new information, threshold 0.1 false, threshold 0.3 true",
    "biasGuard: defaults                     CONFIRMATION, ANCHORING, SUNK_COST",
    "biasGuard: confirmationRatioThreshold 5 ANCHORING, SUNK_COST",
    "biasGuard: anchorDriftThreshold 0.05    CONFIRMATION, SUNK_COST",
    "biasGuard: sunkCostMinInvestment 5      CONFIRMATION, ANCHORING",
    "biasGuard: sunkCostMinNoProgress 3      CONFIRMATION, ANCHORING",
    "learning:  captured true, source support-evals"
  ]);
});

test("cluster size and tag similarity decide what consolidation merges", async () => {
  const turn = { query: "q", signal: { novelty: 0.4, confidence: 0.8, risk: "low" as const } };
  const promoted = async (memory: Record<string, number>) => {
    const profile = createEmbodimentProfile({ enabled: true, memory: { consolidationPressureThreshold: 1, ...memory } })!;
    for (const [content, tag] of [["status timed out", "status"], ["status timed out again", "status"], ["billing export worked", "billing"]]) {
      await profile.afterTurn(turn, { episode: { content: content!, importance: 0.8, tags: [tag!] } });
    }
    return (await profile.consolidateIfDue()).promotedSemanticCount;
  };
  assert.equal(await promoted({}), 1, "the two status episodes merge");
  assert.equal(await promoted({ consolidationMinClusterSize: 3 }), 0);
  assert.equal(await promoted({ consolidationTagSimilarityThreshold: 1 }), 0);
});
