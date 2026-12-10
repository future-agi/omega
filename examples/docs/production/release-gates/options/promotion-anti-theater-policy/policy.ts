// PromotionAntiTheaterPolicy: the same memory, the same medium-tier receipt, decided under
// different policy settings. With no policy, one independent medium receipt is enough to promote.
import {
  createGroundTruthReceipt,
  decidePromotion,
  type DecidePromotionInput,
  type PromotionAntiTheaterPolicy
} from "@omega/core";

const subject = { kind: "memory", id: "mem-refund-window" };
const receipt = (verifierId: string) =>
  createGroundTruthReceipt({
    subject,
    generatedAt: "2026-09-24T10:00:00.000Z",
    verifier: { id: verifierId, kind: "execution", trustTier: "medium", independent: true },
    checks: [{ id: "policy-doc", status: "passed", assertions: ["the refund window is 30 days"] }]
  });
const selfGraded = { receipts: [receipt("support-agent")] };
const privateData = { evidenceHygiene: { privateDataUsed: true } };
const benchmarkGold = { evidenceHygiene: { benchmarkGoldUsed: true } };

function decide(policy?: PromotionAntiTheaterPolicy, extra: Partial<DecidePromotionInput> = {}) {
  return decidePromotion({
    subject,
    producer: { id: "support-agent" },
    receipts: [receipt("doc-checker")],
    now: () => "2026-09-24T10:30:00.000Z",
    ...extra,
    ...(policy !== undefined ? { policy } : {})
  });
}

export function main() {
  const monitor = { windowMs: 86_400_000, signal: "recall_errors" };
  const decisions = {
    "no policy": decide(),
    "minTrustTier strong": decide({ minTrustTier: "strong" }), // (1)
    "riskTierFloors memory strong": decide({ riskTierFloors: { memory: "strong" } }), // (2)
    "maxReceiptAgeMs 10 min": decide({ maxReceiptAgeMs: 600_000 }), // (3)
    "graded by its producer": decide(undefined, selfGraded),
    "  with allowSelfAuthoredGrader": decide({ allowSelfAuthoredGrader: true }, selfGraded), // (4)
    "private data declared": decide(undefined, privateData),
    "  with allowPrivateData": decide({ allowPrivateData: true }, privateData),
    "benchmark gold declared": decide(undefined, benchmarkGold),
    "  with allowBenchmarkGold": decide({ allowBenchmarkGold: true }, benchmarkGold),
    "policy obligations": decide({ id: "memory-policy", obligations: { monitor } }) // (5)
  };
  for (const [label, decision] of Object.entries(decisions)) {
    const policy = decision.metadata?.promotionPolicy as { reasonCodes: string[] };
    const codes = policy.reasonCodes.length > 0 ? ` [${policy.reasonCodes.join(", ")}]` : "";
    console.log(`${label}: ${decision.decision}${codes}`);
  }
  return decisions;
}

if (process.argv[1] === import.meta.filename) main();
