// Each policy setting's effect on one medium-tier receipt for a memory.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./policy.ts";

test("floors, freshness, the allow switches and obligations", (t) => {
  const log = t.mock.method(console, "log", () => {});
  const decisions = main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["no policy: promote"],
    ["minTrustTier strong: reject [weak_only_verification]"],
    ["riskTierFloors memory strong: reject [risk_tier_floor_unmet]"],
    ["maxReceiptAgeMs 10 min: reject [stale_receipt]"],
    ["graded by its producer: reject [self_authored_grader]"],
    ["  with allowSelfAuthoredGrader: promote"],
    ["private data declared: reject [private_data_used]"],
    ["  with allowPrivateData: promote"],
    ["benchmark gold declared: reject [benchmark_gold_used]"],
    ["  with allowBenchmarkGold: promote"],
    ["policy obligations: promote"]
  ]);
  // The policy's obligations are recorded when the input names none; nothing enforces them.
  assert.deepEqual(decisions["policy obligations"].obligations, { monitor: { windowMs: 86_400_000, signal: "recall_errors" } });
  // The policy id is for your records: the decision does not carry it.
  assert.ok(!JSON.stringify(decisions["policy obligations"]).includes("memory-policy"));
  // Each allow switch turns its rule off: self-authored grading reports not_applicable, the
  // gold-answer and private-data rules report pass.
  const outcome = (label: keyof typeof decisions, rule: string) =>
    (decisions[label].metadata?.promotionPolicy as { rules: { ruleId: string; status: string }[] })
      .rules.find((item) => item.ruleId === rule)?.status;
  assert.equal(outcome("  with allowBenchmarkGold", "no-benchmark-gold"), "pass");
  assert.equal(outcome("  with allowPrivateData", "no-private-data"), "pass");
  assert.equal(outcome("  with allowSelfAuthoredGrader", "verifier-independent-of-producer"), "not_applicable");
  // With no policy or contract, the required tier is weak.
  const policy = decisions["no policy"].metadata?.promotionPolicy as { requiredTrustTier: string };
  assert.equal(policy.requiredTrustTier, "weak");
});
