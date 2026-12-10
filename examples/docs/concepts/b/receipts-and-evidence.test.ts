// Receipts and evidence page: a failed receipt outvotes a pass (rule 3), and a pass graded by the
// producer is refused (rule 12). The second test pins the built-in rule table the page prints.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decidePromotion, listBuiltInPromotionRules } from "@omega/core";
import { main } from "./receipts-and-evidence.ts";

test("the promotion rules decide from receipts, not from what the producer says", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const [independent, conflicting, selfGraded] = await main();

  assert.equal(independent?.decision, "promote");
  assert.equal(conflicting?.decision, "reject");
  assert.equal(selfGraded?.decision, "reject");
  // Each decision carries the receipts it was made from, so it can be checked later.
  assert.equal(conflicting?.groundTruthReceipts?.length, 2);
  assert.deepEqual(conflicting?.groundTruthReceipts?.map((r) => r.status), ["passed", "failed"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "a pass from ci-runner: promote []",
    "a pass from ci-runner and a fail from fuzzer: reject [failed_receipt]",
    "a pass graded by coding-agent: reject [self_authored_grader]"
  ]);
});

test("no receipt at all asks for a person rather than promoting", () => {
  const decision = decidePromotion({ subject: { kind: "code", id: "x" }, producer: { id: "a" }, receipts: [] });
  assert.equal(decision.decision, "needs_human");
});

test("a custom rule can add a check but cannot replace a built-in one", () => {
  const replace = () =>
    decidePromotion({
      subject: { kind: "code", id: "x" },
      producer: { id: "a" },
      receipts: [],
      customRules: [{ id: "no-failed-receipt", code: "looser", description: "", evaluate: () => ({ status: "pass", message: "always passes" }) }]
    });
  assert.throws(replace, (error: unknown) => (error as { code?: string }).code === "duplicate_rule_id");
});

test("the built-in rules run in the order the page lists them", () => {
  assert.deepEqual(
    listBuiltInPromotionRules().map((rule) => `${rule.id}:${rule.code}`),
    [
      "receipts-present:no_receipt",
      "receipt-integrity:malformed_receipt",
      "no-failed-receipt:failed_receipt",
      "no-insufficient-oracle:oracle_insufficient",
      "receipt-freshness:stale_receipt",
      "subject-contract-kind-match:subject_kind_mismatch",
      "receipt-subject-match:receipt_subject_mismatch",
      "trust-tier-floor:weak_only_verification",
      "risk-tier-floor:risk_tier_floor_unmet",
      "quorum-demanded:quorum_not_satisfied",
      "producer-declared:missing_producer_identity",
      "verifier-identity-present:missing_verifier_identity",
      "verifier-independent-of-producer:self_authored_grader",
      "no-benchmark-gold:benchmark_gold_used",
      "no-private-data:private_data_used"
    ]
  );
});
