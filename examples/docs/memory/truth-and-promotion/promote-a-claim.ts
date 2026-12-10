import {
  createGroundTruthReceipt,
  createMemoryEventLog,
  createMemoryScopeRef,
  createPromotionDecision
} from "@omega/memory";

export async function main() {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "acme", scope: "workspace", workspaceId: "acme" });
  const claim = log.append({
    kind: "claim",
    scope,
    producer: { id: "billing-agent", source: "runtime" },
    content: { text: "Invoices are due in 30 days." }
  });
  const before = log.effectiveTier(claim.id); // (1)

  const receipt = createGroundTruthReceipt({ // (2)
    subject: { kind: "memory", id: claim.id },
    verifier: {
      id: "dana@acme.example", kind: "human_review", trustTier: "strong", independent: true
    },
    checks: [{ id: "terms", status: "passed", assertions: ["The published terms say 30 days."] }]
  });
  const decision = createPromotionDecision({ // (3)
    decision: "promote",
    subject: { kind: "memory", id: claim.id },
    reason: "Matches the published payment terms.",
    groundTruthReceipts: [receipt]
  });
  log.append({ // (4)
    kind: "promote",
    scope,
    producer: { id: "dana@acme.example", source: "user" },
    targetEventId: claim.id,
    promotionDecision: decision
  });
  const after = log.effectiveTier(claim.id);

  console.log(`before: ${before}`);
  console.log(`receipt: ${receipt.status}; decision: ${decision.decision}`);
  console.log(`after: ${after}`);
  return { before, after, receipt, decision, log };
}

if (process.argv[1] === import.meta.filename) await main();
