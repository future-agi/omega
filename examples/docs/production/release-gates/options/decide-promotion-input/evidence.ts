// DecidePromotionInput, the evidence half: what is promoted, who produced it, the verifier
// receipts, the contract that says what counts, and the clock freshness is measured against.
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  decidePromotion,
  type GroundTruthTrustTier
} from "@omega/core";

const subject = { kind: "release", id: "support-bot@2.1.0" };
const receipt = (verifierId: string, trustTier: GroundTruthTrustTier = "strong") =>
  createGroundTruthReceipt({
    subject,
    generatedAt: "2026-09-24T10:00:00.000Z",
    verifier: { id: verifierId, kind: "execution", trustTier, independent: true },
    checks: [{ id: "release-suite", status: "passed", assertions: ["the release suite exits 0"] }]
  });

export function main() {
  const contract = createGroundTruthContract({
    subjectKind: "release",
    requiredTrustTier: "strong", // (1)
    allowedOracleKinds: ["execution"],
    freshnessMs: 3_600_000 // (2)
  });
  const producer = { id: "dev-alice" }; // (3)
  const now = () => "2026-09-24T10:30:00.000Z"; // (4)

  const ci = [receipt("ci-runner")];
  const later = () => "2026-09-24T12:00:00.000Z";
  const decisions = {
    "strong CI verifier": decidePromotion({ subject, producer, receipts: ci, contract, now }),
    "no receipts": decidePromotion({ subject, producer, receipts: [], contract, now }),
    "no producer named": decidePromotion({ subject, receipts: ci, contract, now }),
    "graded by its producer": decidePromotion({
      subject, producer, receipts: [receipt("dev-alice")], contract, now
    }),
    "weak verifier": decidePromotion({
      subject, producer, receipts: [receipt("judge", "weak")], contract, now
    }),
    "two hours later": decidePromotion({ subject, producer, receipts: ci, contract, now: later })
  };
  for (const [label, decision] of Object.entries(decisions)) {
    const policy = decision.metadata?.promotionPolicy as { reasonCodes: string[] }; // (5)
    const codes = policy.reasonCodes.length > 0 ? ` [${policy.reasonCodes.join(", ")}]` : "";
    console.log(`${label}: ${decision.decision}${codes}`);
  }
  return decisions;
}

if (process.argv[1] === import.meta.filename) main();
