// PromotionDecisionInput: the decision a promote event carries, and what createPromotionDecision
// fills in or refuses.
import {
  createGroundTruthReceipt,
  createPromotionDecision,
  promotionDecisionAllowsPromotion,
  type GroundTruthReceiptStatus,
  type PromotionDecisionInput
} from "@omega/memory";

const subject = { kind: "memory", id: "mev_terms" };
const receipt = (status: GroundTruthReceiptStatus) => createGroundTruthReceipt({
  subject, status,
  verifier: { id: "dana", kind: "human_review", trustTier: "strong", independent: true },
  checks: [{ id: "review", status: "passed", assertions: ["30 days"] }]
});

export async function main() {
  const full: PromotionDecisionInput = {
    id: "promo-terms-1", // (1)
    decision: "promote", // (2)
    subject: { ...subject, riskTier: "medium", blastRadius: { scope: "tenant" } }, // (3)
    decidedAt: "2026-09-25T10:00:00.000Z",
    decidedBy: "dana@acme.example",
    reason: "Matches the published payment terms.", // (4)
    groundTruthReceipts: [receipt("passed")], // (5)
    proofReceiptRefs: ["proof:terms-review", "proof:terms-review"],
    rollbackRef: "promo-terms-0",
    obligations: { // (6)
      monitor: { windowMs: 7 * 24 * 60 * 60 * 1000, signal: "billing.disputes" }
    },
    metadata: { ticket: "4417" }
  };
  const decision = createPromotionDecision(full);
  console.log(`${decision.id}: ${decision.decision} by ${decision.decidedBy}, ` +
    `allows promotion ${promotionDecisionAllowsPromotion(decision)}`);
  console.log(`proofReceiptRefs: ${JSON.stringify(decision.proofReceiptRefs)}`);

  const reject = createPromotionDecision({ decision: "reject", subject, reason: "Wrong terms." });
  const rejectAllows = promotionDecisionAllowsPromotion(reject);
  console.log(`reject with no receipts: allows promotion ${rejectAllows}`);

  const refusals: Record<string, string> = {};
  for (const [label, input] of [
    ["promote on a failed receipt", { ...full, groundTruthReceipts: [receipt("failed")] }],
    ["promote with no receipt", { ...full, groundTruthReceipts: [] }],
    ["blank reason", { ...full, reason: " " }],
    ["zero monitor window", { ...full, obligations: { monitor: { windowMs: 0, signal: "x" } } }]
  ] as const) {
    try {
      createPromotionDecision(input);
    } catch (error) {
      refusals[label] = (error as Error).message; // (7)
    }
  }
  for (const [label, message] of Object.entries(refusals)) console.log(`${label}: ${message}`);
  return { decision, reject, refusals };
}

if (process.argv[1] === import.meta.filename) await main();
