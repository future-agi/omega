// DecidePromotionInput, the record half: what the decision carries besides its verdict, a custom
// rule that adds a check the built-in rules do not make, and declared evidence hygiene.
import { createGroundTruthReceipt, decidePromotion, type PromotionRule } from "@omega/core";

const subject = { kind: "release", id: "support-bot@2.1.0" };
const ciReceipt = (checkId: string) =>
  createGroundTruthReceipt({
    subject,
    verifier: { id: "ci-runner", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: checkId, status: "passed", assertions: [`${checkId} exits 0`] }]
  });
const receipts = [ciReceipt("release-suite")];

const releaseSuiteRan: PromotionRule = { // (1)
  id: "release-suite-ran",
  code: "release_suite_missing",
  description: "A passing receipt must include the release-suite check.",
  evaluate: (ctx) => {
    const ran = ctx.passingReceipts.some((r) => r.checks.some((c) => c.id === "release-suite"));
    return ran
      ? { status: "pass", message: "the release suite ran" }
      : { status: "fail", severity: "reject", message: "No receipt shows the release suite." };
  }
};

export function main() {
  const recorded = decidePromotion({
    subject,
    producer: { id: "dev-alice" },
    receipts,
    customRules: [releaseSuiteRan],
    proofReceiptRefs: ["proof-2-1-0"], // (2)
    rollbackRef: "support-bot@2.0.3", // (3)
    obligations: { monitor: { windowMs: 3_600_000, signal: "error_rate" } }, // (4)
    decidedBy: "release-bot", // (5)
    reason: "2.1.0 passed the release suite on CI.",
    metadata: { pipeline: "release-2104" }
  });
  const smokeOnly = decidePromotion({
    subject,
    producer: { id: "dev-alice" },
    receipts: [ciReceipt("smoke")],
    customRules: [releaseSuiteRan]
  });
  const tunedOnGold = decidePromotion({
    subject,
    producer: { id: "dev-alice" },
    receipts,
    evidenceHygiene: { benchmarkGoldUsed: true } // (6)
  });
  let duplicate = "";
  try {
    const clash = { ...releaseSuiteRan, id: "receipts-present" };
    decidePromotion({ subject, receipts, customRules: [clash] }); // (7)
  } catch (error) {
    duplicate = (error as Error).message;
  }
  return { recorded, smokeOnly, tunedOnGold, duplicate };
}

if (process.argv[1] === import.meta.filename) main();
