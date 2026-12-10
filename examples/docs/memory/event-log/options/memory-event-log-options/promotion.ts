// MemoryEventLogOptions: `isPromotionDecisionEffective`, the check that a promotion still stands.
// The log asks it on every promote and every tier read, so revoking a decision demotes the memory.
import {
  createGroundTruthReceipt,
  createMemoryEventLog,
  createMemoryScopeRef,
  createPromotionDecision,
  MemoryEventLogError,
  type PromotionDecision
} from "@omega/memory";

const scope = createMemoryScopeRef({ id: "team:acme", scope: "workspace", workspaceId: "acme" });
const reviewer = { id: "reviewer", source: "user" } as const;

export async function main() {
  const revoked = new Set<string>(); // (1)
  const log = createMemoryEventLog({
    isPromotionDecisionEffective: (decision) => !revoked.has(decision.id) // (2)
  });
  const claim = log.append({
    kind: "claim",
    scope,
    producer: { id: "billing-agent", source: "runtime" },
    content: { text: "Invoices are due in 30 days." }
  });

  const decision = approve(claim.id); // a reviewer checked the claim, see approve() below
  const promote = { kind: "promote", scope, producer: reviewer, targetEventId: claim.id } as const;
  log.append({ ...promote, promotionDecision: decision });
  const promoted = log.effectiveTier(claim.id); // (3)

  revoked.add(decision.id);
  const afterRevoke = log.effectiveTier(claim.id); // (4)

  let again = "";
  try {
    log.append({ ...promote, promotionDecision: decision });
  } catch (error) {
    again = (error as MemoryEventLogError).code; // (5)
  }
  return { promoted, afterRevoke, again };
}

/** A promotion decision backed by one passed human review. */
export function approve(eventId: string): PromotionDecision {
  const receipt = createGroundTruthReceipt({
    subject: { kind: "memory", id: eventId },
    verifier: { id: "reviewer", kind: "human_review", trustTier: "strong", independent: true },
    checks: [{ id: "invoice-terms", status: "passed", assertions: ["Terms page says 30 days"] }]
  });
  return createPromotionDecision({
    decision: "promote",
    subject: { kind: "memory", id: eventId },
    reason: "Checked against the published terms.",
    groundTruthReceipts: [receipt]
  });
}

if (process.argv[1] === import.meta.filename) console.log(await main());
