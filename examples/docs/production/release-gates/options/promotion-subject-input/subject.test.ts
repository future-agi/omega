// The subject's references are recorded; processRef stands in for the producer; riskTier and
// blastRadius raise the verifier tier required; metadata.evidenceHygiene is read when the input has none.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decidePromotion } from "@omega/core";
import { main } from "./subject.ts";

const codes = (decision: { metadata?: Record<string, unknown> }) =>
  (decision.metadata?.promotionPolicy as { reasonCodes: string[] }).reasonCodes;

test("references, producer fallback, risk floors and hygiene", () => {
  const { recorded, selfGraded, risky, wide, wideStrong, hygiene } = main();
  assert.equal(recorded.decision, "promote");
  assert.equal(recorded.subject.ref, "git:4f2c9e1");
  assert.deepEqual(recorded.subject.artifactRefs?.map((a) => a.id), ["csv-export.ts"]);
  assert.equal(recorded.subject.processRef?.agentId, "builder-agent");

  // No producer passed: processRef.agentId is the producer, so its own verdict is refused.
  assert.deepEqual([selfGraded.decision, codes(selfGraded)], ["reject", ["self_authored_grader"]]);

  assert.deepEqual([risky.decision, codes(risky)], ["reject", ["risk_tier_floor_unmet"]]);
  assert.deepEqual([wide.decision, codes(wide)], ["reject", ["risk_tier_floor_unmet"]]);
  assert.equal(wideStrong.decision, "promote", "an org-wide blast radius needs a strong verifier");
  assert.deepEqual([hygiene.decision, codes(hygiene)], ["reject", ["benchmark_gold_used"]]);
});

test("a blank kind or id throws before any rule runs", () => {
  assert.throws(() => decidePromotion({ subject: { kind: " ", id: "x" }, receipts: [] }), /subject\.kind is required and must be a non-empty string\./);
});
