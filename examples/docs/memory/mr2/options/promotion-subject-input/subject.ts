// PromotionSubjectInput: what a promotion decision is about. `riskTier` and `blastRadius` raise
// the verifier tier decidePromotion requires; the reference fields are stored as given.
import {
  createAgentProcessRef,
  createArtifactRef,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  createRealtimeSessionRef,
  decidePromotion,
  type PromotionDecision,
  type PromotionSubjectInput
} from "@omega/core";

const memory = { kind: "memory", id: "mev_terms" };
const receipt = createGroundTruthReceipt({
  subject: memory,
  verifier: { id: "dana", kind: "human_review", trustTier: "medium", independent: true },
  checks: [{ id: "review", status: "passed", assertions: ["The terms page says 30 days."] }]
});

export async function main() {
  const codes = (decision: PromotionDecision) =>
    (decision.metadata?.promotionPolicy as { reasonCodes: string[] }).reasonCodes;
  const decide = (subject: PromotionSubjectInput) => {
    const producer = { id: "billing-agent" };
    const decision = decidePromotion({ subject, producer, receipts: [receipt] });
    return `${decision.decision} ${JSON.stringify(codes(decision))}`;
  };
  const outcomes = {
    "nothing declared": decide(memory), // (1)
    "riskTier strong": decide({ ...memory, riskTier: "strong" }), // (2)
    "blastRadius org": decide({ ...memory, blastRadius: { scope: "org" } }),
    "blastRadius process": decide({ ...memory, blastRadius: { scope: "process" } }) // (3)
  };
  for (const [label, outcome] of Object.entries(outcomes)) console.log(`${label}: ${outcome}`);

  const acme = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const { subject } = createPromotionDecision({
    decision: "promote",
    reason: "Matches the published payment terms.",
    groundTruthReceipts: [receipt],
    subject: {
      kind: " memory ", // (4)
      id: "mev_terms",
      ref: "  ",
      processRef: createAgentProcessRef({ id: "proc-7", agentId: "billing-agent" }), // (5)
      artifactRefs: [createArtifactRef({ id: "terms-2026.pdf", kind: "file" })],
      memoryScopeRefs: [acme],
      realtimeSessionRef: createRealtimeSessionRef({ id: "call-3" }),
      riskTier: "medium",
      blastRadius: { scope: "tenant", description: " Acme's invoices " },
      metadata: { ticket: "4417" }
    }
  });
  console.log(`stored: ${subject.kind}:${subject.id}, ref ${subject.ref ?? "(dropped)"}, ` +
    `blast radius ${JSON.stringify(subject.blastRadius)}`);

  const refusals: Record<string, string> = {};
  for (const [label, bad] of [
    ["riskTier high", { ...memory, riskTier: "high" }],
    ["blastRadius planet", { ...memory, blastRadius: { scope: "planet" } }],
    ["blank kind", { ...memory, kind: " " }]
  ] as const) {
    try {
      const subject = bad as PromotionSubjectInput;
      createPromotionDecision({ decision: "reject", reason: "Checked.", subject });
    } catch (error) {
      refusals[label] = (error as Error).message; // (6)
    }
  }
  for (const [label, message] of Object.entries(refusals)) console.log(`${label}: ${message}`);
  return { outcomes, subject, refusals };
}

if (process.argv[1] === import.meta.filename) await main();
