// Each field feeds one rule of the review: the budget (estTokens + promptOverheadTokens), consolidation
// (episodicPressure), stuck (repeatCount with repeatedToolKey), stall (turnsSinceCoreProgress), rot
// (rotSignals) and low confidence (recallCoverage, averaged with dualProcessAgreement).
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeContextManager } from "@omega/core";
import { main } from "./rules.ts";

test("each case gets the decision its fields call for", async () => {
  assert.deepEqual(await main(), [
    "calm turn                                      continue",
    "estTokens 500, promptOverheadTokens 300        compact",
    "episodicPressure 5                             consolidate",
    "repeatCount 3                                  continue",
    "repeatCount 3, repeatedToolKey                 freshStart",
    "turnsSinceCoreProgress 4                       freshStart",
    "rotSignals [empty result]                      freshStart",
    "recallCoverage 0                               escalate",
    "recallCoverage 0.1                             freshStart",
    "recallCoverage 0.1, dualProcessAgreement 0.9   continue"
  ]);
});

test("turn does not change the decision", async () => {
  const thresholds = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 5, stuckRepeatCount: 3, stallTurns: 4, maxFreshStarts: 1 };
  const input = {
    anchor: { systemPrompt: "S", goal: "G", constraints: [] },
    messages: [{ role: "user" as const, content: "G" }],
    estTokens: 800,
    recallCoverage: 0.5,
    rotSignals: [],
    repeatCount: 1,
    turnsSinceCoreProgress: 0,
    sandboxId: "run-1"
  };
  const first = await new RuntimeContextManager({ windowMax: 1_000, thresholds }).reviewTurn({ ...input, turn: 1 });
  const later = await new RuntimeContextManager({ windowMax: 1_000, thresholds }).reviewTurn({ ...input, turn: 99 });
  assert.equal(first.decision.action, "compact");
  assert.deepEqual(later.decision, first.decision);
});
