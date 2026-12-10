// The two gates every change to the analyst passes. The adaptation gate compares held-out results
// before and after: it refuses a change that breaks a question the agent used to answer, or that
// fixes nothing. The promotion rules then read the held-out grader's receipt and refuse evidence
// that failed, is missing, or was graded by the change's own producer. Both decisions are recorded.
import {
  applyAgentSpecModification,
  createGroundTruthContract,
  createGroundTruthReceipt,
  decidePromotion,
  type AgentSpec,
  type AgentSpecModificationProposal,
  type PromotionLedger
} from "@omega/core";

type HeldOut = Record<string, { passed: boolean }>;

export const CONTRACT = createGroundTruthContract({
  id: "analyst-change",
  subjectKind: "agent",
  requiredTrustTier: "strong", // (1)
  allowedOracleKinds: ["execution"]
});

export function gateChange(input: {
  readonly spec: AgentSpec;
  readonly proposal: AgentSpecModificationProposal;
  readonly baseline: HeldOut;
  readonly candidate: HeldOut;
  readonly ledger: PromotionLedger;
  readonly at: string;
}) {
  const { spec, proposal, baseline, candidate, ledger, at } = input;
  const applied = applyAgentSpecModification(spec, proposal, { baseline, candidate, at }); // (2)

  const subject = { kind: "agent" as const, id: spec.id ?? "agent", ref: proposal.fingerprint };
  const receipt = createGroundTruthReceipt({ // (3)
    generatedAt: at,
    subject,
    contract: CONTRACT,
    verifier: { id: "held-out-grader", kind: "execution", trustTier: "strong", independent: true },
    checks: Object.entries(candidate).map(([task, result]) => ({
      id: task,
      status: result.passed ? ("passed" as const) : ("failed" as const),
      assertions: [`${task}: the measured p95 within four model calls`]
    }))
  });
  const decision = decidePromotion({ // (4)
    subject,
    producer: { id: "learning-loop" },
    receipts: [receipt],
    contract: CONTRACT,
    now: () => at
  });
  ledger.record(decision); // (5)

  const promoted = applied.decision === "promote" && decision.decision === "promote";
  return { applied, decision, spec: promoted ? applied.spec : spec };
}
