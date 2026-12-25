import { describe, expect, it, vi } from "vitest";
import {
  OMEGA_PRE_COMPLETION_GATE_PROMPT,
  claimsStateChange,
  classifyReplyAuditTrigger,
  createPolicyPreMutationVerifier,
  ensurePendingExecutionFraming,
  isEvidenceGrounded,
  parsePreReplyVerdict,
  parsePreWriteVerdict,
  type MutationInvariantRule,
} from "./policy-prewrite-verifier.js";

describe("PolicyPreMutationVerifier", () => {
  it("blocks mutations via deterministic invariant/argument falsification before calling LLM auditor", async () => {
    const auditor = vi.fn(() => "ALLOW");
    const distinctRouteRule: MutationInvariantRule = {
      id: "distinct-origin-destination",
      check: (proposal) => {
        if (
          proposal.toolName === "update_flight" &&
          proposal.args.origin &&
          proposal.args.origin === proposal.args.destination
        ) {
          return "origin and destination must be distinct";
        }
        return null;
      },
    };

    const verifier = createPolicyPreMutationVerifier({
      invariantRules: [distinctRouteRule],
      preWriteAuditor: auditor,
    });

    const blocked = await verifier.auditMutation({
      toolName: "update_flight",
      args: { origin: "SFO", destination: "SFO" },
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.source).toBe("invariant_rule");
    expect(blocked.invariantViolations).toHaveLength(1);
    expect(blocked.reason).toContain("distinct-origin-destination");
    expect(auditor).not.toHaveBeenCalled();

    const allowed = await verifier.auditMutation({
      toolName: "update_flight",
      args: { origin: "SFO", destination: "JFK" },
    });
    expect(allowed.allowed).toBe(true);
    expect(allowed.source).toBe("auditor");
    expect(auditor).toHaveBeenCalledTimes(1);
  });

  it("enforces verbatim evidence grounding on auditor BLOCK verdicts (prevents hallucinated overblocking)", async () => {
    const corpus =
      "Policy section 4.2: Basic economy tickets cannot be modified after 24 hours from booking.";

    const ungroundedVerifier = createPolicyPreMutationVerifier({
      preWriteAuditor: () =>
        [
          "Audit: looks risky.",
          'EVIDENCE: "this quote does not exist anywhere in the policy corpus"',
          "BLOCK: unsupported speculation",
        ].join("\n"),
    });
    const overridden = await ungroundedVerifier.auditMutation({
      toolName: "modify_reservation",
      args: { reservation_id: "R123" },
      evidenceCorpus: corpus,
    });
    expect(overridden.allowed).toBe(true);
    expect(overridden.source).toBe("auditor_ungrounded_override");
    expect(overridden.ungroundedBlockOverridden).toBe(true);

    const groundedVerifier = createPolicyPreMutationVerifier({
      preWriteAuditor: () =>
        [
          "Audit: violates policy section 4.2.",
          'EVIDENCE: "Basic economy tickets cannot be modified after 24 hours"',
          "BLOCK: reservation is basic economy past 24 hours",
        ].join("\n"),
    });
    const blocked = await groundedVerifier.auditMutation({
      toolName: "modify_reservation",
      args: { reservation_id: "R123" },
      evidenceCorpus: corpus,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.source).toBe("auditor");
    expect(blocked.matchedEvidenceQuotes).toHaveLength(1);
    expect(blocked.ungroundedBlockOverridden).toBe(false);
  });

  it("blocks unilateral fallback mutations under the disallowed-condition escalation guard until explicit consent", async () => {
    const verifier = createPolicyPreMutationVerifier();

    const blocked = await verifier.auditMutation({
      toolName: "return_delivered_order_items",
      args: { order_id: "#W100", refund_method: "original_payment" },
      disallowedConditionRequested: true,
      explicitAlternativeConsent: false,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.source).toBe("disallowed_condition_guard");

    const allowed = await verifier.auditMutation({
      toolName: "return_delivered_order_items",
      args: { order_id: "#W100", refund_method: "original_payment" },
      disallowedConditionRequested: true,
      explicitAlternativeConsent: true,
    });
    expect(allowed.allowed).toBe(true);
  });

  it("validates and repairs pending-execution confirmation framing", () => {
    const verifier = createPolicyPreMutationVerifier();

    const premature = verifier.evaluatePendingConfirmationFraming(
      "I have cancelled order #W999 for $42.50. Please confirm if you would like me to proceed.",
    );
    expect(premature.valid).toBe(false);
    expect(premature.hasPendingExecutionStatement).toBe(false);
    expect(premature.claimsAlreadyCompleted).toBe(true);
    expect(premature.violations).toHaveLength(2);

    const missingPending = verifier.evaluatePendingConfirmationFraming(
      "Here are the proposed changes for order #W999 ($42.50). Would you like me to proceed?",
    );
    expect(missingPending.valid).toBe(false);
    expect(missingPending.hasPendingExecutionStatement).toBe(false);
    expect(missingPending.claimsAlreadyCompleted).toBe(false);

    const fixed = ensurePendingExecutionFraming(
      "Here are the proposed changes for order #W999 ($42.50). Would you like me to proceed?",
    );
    const rechecked = verifier.evaluatePendingConfirmationFraming(fixed);
    expect(rechecked.valid).toBe(true);
    expect(rechecked.hasPendingExecutionStatement).toBe(true);
    expect(rechecked.claimsAlreadyCompleted).toBe(false);
  });

  it("holds the first completion call once via the two-phase pre-completion verification gate", () => {
    const verifier = createPolicyPreMutationVerifier({
      minRemainingStepsForCompletionGate: 2,
    });

    const firstAttempt = verifier.evaluateCompletionGate({
      containsCompletionCall: true,
      verifiedOnce: false,
      currentStep: 10,
      maxSteps: 45,
    });
    expect(firstAttempt.hold).toBe(true);
    expect(firstAttempt.prompt).toBe(OMEGA_PRE_COMPLETION_GATE_PROMPT);

    const afterVerification = verifier.evaluateCompletionGate({
      containsCompletionCall: true,
      verifiedOnce: true,
      currentStep: 11,
      maxSteps: 45,
    });
    expect(afterVerification.hold).toBe(false);

    const nearBudgetLimit = verifier.evaluateCompletionGate({
      containsCompletionCall: true,
      verifiedOnce: false,
      currentStep: 43,
      maxSteps: 45,
    });
    expect(nearBudgetLimit.hold).toBe(false);
  });

  it("gates pre-reply audits to high-risk triggers and enforces verbatim evidence on REFUTE", async () => {
    const preReplyAuditor = vi.fn(
      () =>
        'EVIDENCE: "available_variants: [blue-medium-29.99]"\nREFUTE: Blue medium is in stock at $29.99',
    );
    const verifier = createPolicyPreMutationVerifier({ preReplyAuditor });

    const benign = await verifier.auditReply({
      proposedReply: "Could you share your order ID so I can check?",
      hasMutatingCallsThisTurn: false,
      hasToolEvidence: true,
      evidenceCorpus: "available_variants: [blue-medium-29.99]",
    });
    expect(benign.accepted).toBe(true);
    expect(benign.trigger).toBeNull();
    expect(preReplyAuditor).not.toHaveBeenCalled();

    const falseRefusal = await verifier.auditReply({
      proposedReply: "Unfortunately that item is out of stock and not available.",
      hasMutatingCallsThisTurn: false,
      hasToolEvidence: true,
      evidenceCorpus: "Lookup output: available_variants: [blue-medium-29.99]",
    });
    expect(falseRefusal.accepted).toBe(false);
    expect(falseRefusal.trigger).toBe("refusal_or_impossibility");
    expect(falseRefusal.matchedEvidenceQuotes).toHaveLength(1);
    expect(preReplyAuditor).toHaveBeenCalledTimes(1);
  });

  it("parses verdict helpers and ellipsis-fragment evidence accurately", () => {
    expect(parsePreWriteVerdict("Audit: ok\nALLOW")).toEqual({ allowed: true, reason: "allowed" });
    expect(parsePreWriteVerdict("- **BLOCK: wrong payment method**")).toEqual({
      allowed: false,
      reason: "wrong payment method",
    });
    expect(parsePreReplyVerdict("Check: ok\nACCEPT")).toEqual({
      accepted: true,
      reason: "accepted",
    });
    expect(parsePreReplyVerdict("REFUTE: missed cheaper flight")).toEqual({
      accepted: false,
      reason: "missed cheaper flight",
    });
    expect(claimsStateChange("I have not yet updated your reservation.")).toBe(false);
    expect(claimsStateChange("I have updated your reservation.")).toBe(true);
    expect(
      classifyReplyAuditTrigger("Please run `reset_apn()` on your phone.", {
        hasMutatingCallsThisTurn: false,
        hasToolEvidence: false,
      }),
    ).toBe("user_tool_instruction");

    const ellipsis = isEvidenceGrounded(
      'EVIDENCE: "refunds must go to original payment...within 30 calendar days"',
      "Policy: Refunds must go to original payment method when requested within 30 calendar days.",
    );
    expect(ellipsis.grounded).toBe(true);
  });
});
