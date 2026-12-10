/**
 * Promotion Kernel completeness (Phase 2B.1 / 2C.3 / 2C.5): the `quarantine` decision kind
 * (isolate on active harm, never auto-retry, never promote), per-subject-kind risk-tier floors
 * (`policy.riskTierFloors` + the `risk-tier-floor` rule), and `simulatePromotion` (the dry-run
 * surface that never mints a decision and never touches a ledger). Lives beside
 * `harness-os-promotion-kernel.test.ts` (integrator-owned) and follows its fixture style.
 */

import { describe, expect, it } from "vitest";
import {
  PROMOTION_DECISION_KINDS,
  createGroundTruthContract,
  createGroundTruthReceipt,
  createPromotionDecision,
  isPromotionDecisionKind,
  promotionDecisionAllowsPromotion,
  type GroundTruthContract,
  type GroundTruthOracleKind,
  type GroundTruthReceipt,
  type GroundTruthTrustTier,
  type PromotionDecisionKind
} from "./harness-os-contracts.js";
import {
  BUILT_IN_PROMOTION_RULES,
  OMEGA_PROMOTION_POLICY_PROTOCOL,
  decidePromotion,
  evaluatePromotionPolicy,
  listBuiltInPromotionRules,
  simulatePromotion,
  type PromotionPolicyInput
} from "./harness-os-promotion-kernel.js";

// ---------------------------------------------------------------------------
// Fixtures (same style as harness-os-promotion-kernel.test.ts)
// ---------------------------------------------------------------------------

function receipt(opts: {
  verifierId?: string;
  tier?: GroundTruthTrustTier;
  status?: "passed" | "warning" | "failed" | "oracle_insufficient";
  kind?: GroundTruthOracleKind;
  contract?: GroundTruthContract;
  subjectKind?: string;
  subjectId?: string;
} = {}): GroundTruthReceipt {
  return createGroundTruthReceipt({
    subject: { kind: opts.subjectKind ?? "memory", id: opts.subjectId ?? "mem-1" },
    ...(opts.contract ? { contract: opts.contract } : {}),
    verifier: {
      id: opts.verifierId ?? "held-out-eval",
      kind: opts.kind ?? "execution",
      trustTier: opts.tier ?? "medium",
      independent: true
    },
    checks: [{ id: "check-1", status: opts.status ?? "passed", assertions: ["ran a command"] }]
  });
}

const MEDIUM_MEMORY_CONTRACT = createGroundTruthContract({
  subjectKind: "memory",
  requiredTrustTier: "medium",
  allowedOracleKinds: ["execution"]
});

function ruleReport(evaluation: { rules: readonly { ruleId: string; status: string }[] }, ruleId: string) {
  return evaluation.rules.find((rule) => rule.ruleId === ruleId);
}

/** Recursively freeze an input so ANY mutation attempt throws (modules are strict mode). */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

// ---------------------------------------------------------------------------
// (a) Quarantine: vocabulary + contract, never allows promotion (Phase 2B.1)
// ---------------------------------------------------------------------------

describe("quarantine decision kind", () => {
  it("round-trips createPromotionDecision and NEVER allows promotion, even over passing receipts", () => {
    const decision = createPromotionDecision({
      decision: "quarantine",
      subject: { kind: "tool", id: "tool-suspect" },
      reason: "sandbox run attempted to read credentials outside its mount",
      groundTruthReceipts: [receipt({ verifierId: "sandbox-runner", tier: "strong", subjectKind: "tool", subjectId: "tool-suspect" })]
    });

    expect(decision.decision).toBe("quarantine");
    expect(decision.subject.id).toBe("tool-suspect");
    // The whole point: passing evidence does not rescue a quarantined subject.
    expect(promotionDecisionAllowsPromotion(decision)).toBe(false);
  });

  it("is mintable with zero receipts (like reject; unlike promote, it needs no passing evidence)", () => {
    const decision = createPromotionDecision({
      decision: "quarantine",
      subject: { kind: "memory", id: "mem-poisoned" },
      reason: "memory write matched a known prompt-injection signature"
    });
    expect(decision.decision).toBe("quarantine");
    expect(promotionDecisionAllowsPromotion(decision)).toBe(false);
  });

  it("is enumerated by the validator surface and unknown kinds fail closed", () => {
    expect(PROMOTION_DECISION_KINDS).toContain("quarantine");
    expect(isPromotionDecisionKind("quarantine")).toBe(true);
    expect(isPromotionDecisionKind("banish")).toBe(false);
    expect(isPromotionDecisionKind(undefined)).toBe(false);

    // createPromotionDecision validates against the same list: an unknown kind throws.
    expect(() => createPromotionDecision({
      decision: "banish" as unknown as PromotionDecisionKind,
      subject: { kind: "tool", id: "t1" },
      reason: "bogus kind"
    })).toThrow(/must be one of/);
  });
});

// ---------------------------------------------------------------------------
// (b) Risk-tier floors: per-subject-kind floors override a weaker contract (Phase 2C.3)
// ---------------------------------------------------------------------------

describe("risk-tier floors", () => {
  const mediumMemoryPass: PromotionPolicyInput = {
    subject: { kind: "memory", id: "mem-1" },
    producer: { id: "author-1" },
    receipts: [receipt({ verifierId: "held-out-eval", tier: "medium" })],
    contract: MEDIUM_MEMORY_CONTRACT
  };

  it("memory floor 'strong' rejects a medium-only pass even though the contract only required medium", () => {
    // Baseline: without the floor this exact input promotes (the contract is satisfied).
    expect(evaluatePromotionPolicy(mediumMemoryPass).decision).toBe("promote");

    const evaluation = evaluatePromotionPolicy({
      ...mediumMemoryPass,
      policy: { riskTierFloors: { memory: "strong" } }
    });
    expect(evaluation.ok).toBe(false);
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("risk_tier_floor_unmet");
    // The contract's own floor was met; the RISK floor is the only thing that blocked.
    expect(evaluation.reasonCodes).not.toContain("weak_only_verification");

    // Actuation: the minted decision is blocked too.
    const decision = decidePromotion({ ...mediumMemoryPass, policy: { riskTierFloors: { memory: "strong" } } });
    expect(decision.decision).toBe("reject");
    expect(promotionDecisionAllowsPromotion(decision)).toBe(false);
  });

  it("is not_applicable when no floor exists for this subject kind", () => {
    const evaluation = evaluatePromotionPolicy({
      ...mediumMemoryPass,
      policy: { riskTierFloors: { tool: "strong" } } // floor for a DIFFERENT kind
    });
    expect(ruleReport(evaluation, "risk-tier-floor")?.status).toBe("not_applicable");
    expect(evaluation.decision).toBe("promote");
  });

  it("passes when a passing receipt satisfies the floor", () => {
    const evaluation = evaluatePromotionPolicy({
      ...mediumMemoryPass,
      receipts: [receipt({ verifierId: "held-out-eval", tier: "strong" })],
      policy: { riskTierFloors: { memory: "strong" } }
    });
    expect(ruleReport(evaluation, "risk-tier-floor")?.status).toBe("pass");
    expect(evaluation.decision).toBe("promote");
  });

  it("is not_applicable with no passing receipts (receipts-present / no-failed-receipt govern those)", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "memory", id: "mem-1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "held-out-eval", tier: "strong", status: "failed" })],
      policy: { riskTierFloors: { memory: "strong" } }
    });
    expect(ruleReport(evaluation, "risk-tier-floor")?.status).toBe("not_applicable");
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("failed_receipt");
  });

  it("fails closed on an unreadable floor value instead of silently relaxing", () => {
    const evaluation = evaluatePromotionPolicy({
      ...mediumMemoryPass,
      policy: { riskTierFloors: { memory: "stronk" as unknown as GroundTruthTrustTier } }
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("risk_tier_floor_unmet");
  });

  it("sits directly after trust-tier-floor in the built-in rule order", () => {
    const ids = listBuiltInPromotionRules().map((rule) => rule.id);
    expect(ids.indexOf("risk-tier-floor")).toBe(ids.indexOf("trust-tier-floor") + 1);
    expect(ids).toHaveLength(BUILT_IN_PROMOTION_RULES.length);
  });
});

// ---------------------------------------------------------------------------
// (c) simulatePromotion: dry-run matches decidePromotion, zero side effects (Phase 2C.5)
// ---------------------------------------------------------------------------

describe("simulatePromotion", () => {
  it("wouldPromote=true matches a decidePromotion promote on the same input", () => {
    const input: PromotionPolicyInput = {
      subject: { kind: "memory", id: "mem-1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "held-out-eval", tier: "medium" })],
      contract: MEDIUM_MEMORY_CONTRACT
    };

    const simulation = simulatePromotion(input);
    expect(simulation.wouldPromote).toBe(true);
    expect(simulation.evaluation.protocol).toBe(OMEGA_PROMOTION_POLICY_PROTOCOL);
    expect(decidePromotion(input).decision).toBe("promote");
  });

  it("wouldPromote=false matches a decidePromotion block on the same input, with the same reason codes", () => {
    const input: PromotionPolicyInput = {
      subject: { kind: "memory", id: "mem-1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "held-out-eval", tier: "medium" })],
      contract: MEDIUM_MEMORY_CONTRACT,
      policy: { riskTierFloors: { memory: "strong" } }
    };

    const simulation = simulatePromotion(input);
    expect(simulation.wouldPromote).toBe(false);
    expect(simulation.evaluation.decision).toBe("reject");

    const decision = decidePromotion(input);
    expect(decision.decision).toBe("reject");
    const mintedCodes = (decision.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined)?.reasonCodes;
    expect(mintedCodes).toEqual([...simulation.evaluation.reasonCodes]);
  });

  it("has zero side effects: a fully frozen input survives, and no decision is minted", () => {
    const input = deepFreeze<PromotionPolicyInput>({
      subject: { kind: "memory", id: "mem-1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "held-out-eval", tier: "medium" })],
      contract: MEDIUM_MEMORY_CONTRACT,
      policy: { riskTierFloors: { memory: "strong" } }
    });

    // Strict mode: any attempted mutation of the frozen input would throw a TypeError here.
    const simulation = simulatePromotion(input);
    expect(simulation.wouldPromote).toBe(false);

    // Only a verdict + report come back - no PromotionDecision, no ledger entry to point at.
    expect(Object.keys(simulation).sort()).toEqual(["evaluation", "wouldPromote"]);
    const serialized = JSON.stringify(simulation);
    expect(serialized).not.toContain("omega-promotion-decision");
    expect(serialized).not.toContain("decidedBy");
  });
});
