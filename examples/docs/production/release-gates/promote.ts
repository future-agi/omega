// Promote and roll back in code: a ready release is promoted in its own environment, then to
// production through a promotion gate that decides from a verifier receipt, then rolled back. A
// failed canary, a release that is not ready, and a rolled-back release are all refused.
import {
  AgentReleasePromotionRefusedError,
  createAgentReleaseRecord,
  createGroundTruthReceipt,
  createPromotedAgentReleaseRecord,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  createRolledBackAgentReleaseRecord,
  decidePromotion,
  type AgentReleasePromotionGate
} from "@omega/core";
import { summarizer, summarizerContract } from "./summarizer.ts";

const canaryGate = (status: "passed" | "failed"): AgentReleasePromotionGate => ({
  decide: ({ release, environment }) => { // (1)
    const subject = { kind: "release", id: release.id };
    const receipt = createGroundTruthReceipt({
      subject,
      verifier: { id: "canary-check", kind: "execution", trustTier: "strong", independent: true },
      checks: [{ id: `canary-${environment}`, status, assertions: ["error rate under 1%"] }]
    });
    return decidePromotion({ subject, producer: { id: "ci" }, receipts: [receipt] });
  }
});

export function main() {
  const ready = createAgentReleaseRecord({
    agent: summarizer.spec,
    contract: summarizerContract(),
    promptVersions: [createPromptVersion(createPromptVersionFromAgentSpec(summarizer.spec))]
  });
  const staged = createPromotedAgentReleaseRecord(ready, { promotedBy: "ci" }); // (2)
  const promoted = createPromotedAgentReleaseRecord(staged, { // (3)
    environment: "production",
    promotedBy: "release-lead",
    promotedAt: "2026-09-25T09:00:00.000Z",
    reason: "canary green for 24 hours",
    metadata: { changeTicket: "4521" },
    promotionGate: canaryGate("passed")
  });
  const rolledBack = createRolledBackAgentReleaseRecord(promoted, { // (4)
    rolledBackBy: "on-call",
    reason: "error rate above the SLO",
    metadata: { incident: "pager-2291" }
  });
  const noContract = createAgentReleaseRecord({ agent: summarizer.spec });
  const refusals = {
    "canary failed": () =>
      createPromotedAgentReleaseRecord(ready, { promotionGate: canaryGate("failed") }),
    "not ready": () => createPromotedAgentReleaseRecord(noContract), // (5)
    "rolled back": () => createPromotedAgentReleaseRecord(rolledBack)
  };
  const refused: Record<string, string> = {};
  for (const [label, attempt] of Object.entries(refusals)) {
    try {
      attempt();
    } catch (error) {
      refused[label] = error instanceof AgentReleasePromotionRefusedError
        ? `${error.code} (${error.decision.decision})`
        : (error as Error).message.split("\n")[0]!.replace(/rel_[0-9a-f]{16}/, "<release id>");
    }
  }
  return { ready, staged, promoted, rolledBack, refused };
}

if (process.argv[1] === import.meta.filename) {
  const { staged, promoted, rolledBack, refused } = main();
  console.log(`staged: ${staged.status} in ${staged.environment}`);
  console.log(`promoted: ${promoted.status} in ${promoted.environment} at ${promoted.createdAt}`);
  const { promotionDecision, reason } = promoted.metadata ?? {};
  console.log(`  gate decision: ${String(promotionDecision)}; reason: ${String(reason)}`);
  const ofPromoted = rolledBack.rollbackOf === promoted.id;
  console.log(`rolled back: ${rolledBack.status}, rollbackOf the promoted record: ${ofPromoted}`);
  for (const [label, message] of Object.entries(refused)) console.log(`${label}: ${message}`);
}
