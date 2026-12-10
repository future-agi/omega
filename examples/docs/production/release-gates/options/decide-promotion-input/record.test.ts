// What the record fields store, a custom rule adding a check, hygiene flags, and the add-only rule.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./record.ts";

const codes = (decision: { metadata?: Record<string, unknown> }) =>
  (decision.metadata?.promotionPolicy as { reasonCodes: string[] }).reasonCodes;

test("the recorded fields, a custom rule, hygiene and a clashing rule id", () => {
  const { recorded, smokeOnly, tunedOnGold, duplicate } = main();
  assert.equal(recorded.decision, "promote");
  assert.equal(recorded.decidedBy, "release-bot");
  assert.equal(recorded.reason, "2.1.0 passed the release suite on CI.");
  assert.deepEqual(recorded.proofReceiptRefs, ["proof-2-1-0"]);
  assert.equal(recorded.rollbackRef, "support-bot@2.0.3");
  assert.deepEqual(recorded.obligations, { monitor: { windowMs: 3_600_000, signal: "error_rate" } });
  assert.equal(recorded.metadata?.pipeline, "release-2104");
  assert.ok("promotionPolicy" in (recorded.metadata ?? {}), "the policy report sits next to your metadata");
  const rules = (recorded.metadata?.promotionPolicy as { rules: { ruleId: string }[] }).rules.map((r) => r.ruleId);
  assert.equal(rules.at(-1), "release-suite-ran", "custom rules run after the 15 built-ins");
  assert.equal(rules.length, 16);

  // A strong pass of the smoke check only: the custom rule refuses it, the built-ins would not.
  assert.equal(smokeOnly.decision, "reject");
  assert.deepEqual(codes(smokeOnly), ["release_suite_missing"]);

  assert.equal(tunedOnGold.decision, "reject");
  assert.deepEqual(codes(tunedOnGold), ["benchmark_gold_used"]);

  assert.equal(duplicate, "Custom rule id 'receipts-present' collides with a built-in or another custom rule; custom rules may only add constraints.");
});
