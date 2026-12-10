// Promote a claim with a decision the governed runtime's ledger made about that claim, after a check
// passed. Only a "promote" decision about the same event can be appended.
import { createMemoryScopeRef, type HarnessHandle } from "@omega/core";

const ACME = createMemoryScopeRef({
  id: "workspace:acme",
  scope: "workspace",
  workspaceId: "acme"
});

export async function main(harness: HarnessHandle) {
  const { os } = harness;
  const producer = { id: "billing-agent", source: "tool" } as const;
  const text = "Charges retry 3 times.";
  const claim = os.memory.append({ kind: "claim", scope: ACME, producer, content: { text } });
  const contract = os.contracts.createGroundTruthContract({
    subjectKind: "memory",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });
  const receipt = await os.reality.verify({
    subject: { kind: "memory", id: claim.id, metadata: { command: ["node", "-e", "0"] } }, // (1)
    contract
  });
  const decision = os.promotion.decide({ // (2)
    subject: { kind: "memory", id: claim.id },
    producer: { id: producer.id },
    receipts: [receipt],
    contract
  });
  if (decision.decision !== "promote") return decision.decision;
  os.memory.append({
    kind: "promote",
    scope: ACME,
    producer: { id: "verifier", source: "runtime" },
    targetEventId: claim.id,
    promotionDecision: decision
  });
  return os.memory.effectiveTier(claim.id);
}
