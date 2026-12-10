// A promotion uses only receipts about its own subject (known issue "decidePromotion does not check
// a receipt's subject"): a passing receipt about another change must not promote this one.

import { describe, expect, it } from "vitest";

import { createGroundTruthReceipt } from "./harness-os-contracts.js";
import { decidePromotion, evaluatePromotionPolicy, listBuiltInPromotionRules } from "./harness-os-promotion-kernel.js";

function receiptAbout(kind: string, id: string) {
  return createGroundTruthReceipt({
    subject: { kind, id },
    verifier: { id: "ci-runner", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "tests", status: "passed", assertions: ["the suite exits 0"] }]
  });
}

describe("receipt-subject-match rule", () => {
  it("rejects a passing receipt about another subject id", () => {
    const decision = decidePromotion({
      subject: { kind: "code", id: "drop-audit-log" },
      producer: { id: "coding-agent" },
      receipts: [receiptAbout("code", "fix-login-timeout")]
    });
    expect(decision.decision).toBe("reject");
    expect(decision.reason).toContain("receipt_subject_mismatch");
  });

  it("rejects a receipt about the same id but another kind", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "code", id: "fix-login-timeout" },
      producer: { id: "coding-agent" },
      receipts: [receiptAbout("tool", "fix-login-timeout")]
    });
    expect(evaluation.reasonCodes).toContain("receipt_subject_mismatch");
  });

  it("promotes a receipt about the decision's own subject", () => {
    const decision = decidePromotion({
      subject: { kind: "code", id: "fix-login-timeout" },
      producer: { id: "coding-agent" },
      receipts: [receiptAbout("code", "fix-login-timeout")]
    });
    expect(decision.decision).toBe("promote");
  });

  it("is listed among the built-in rules", () => {
    expect(listBuiltInPromotionRules().map((rule) => `${rule.id}:${rule.code}`)).toContain(
      "receipt-subject-match:receipt_subject_mismatch"
    );
  });
});
