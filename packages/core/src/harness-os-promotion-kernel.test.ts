import { describe, expect, it } from "vitest";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  type GroundTruthContract,
  type GroundTruthOracleKind,
  type GroundTruthReceipt,
  type GroundTruthTrustTier
} from "./harness-os-contracts.js";
import {
  BUILT_IN_PROMOTION_RULES,
  OMEGA_PROMOTION_POLICY_PROTOCOL,
  PromotionKernelError,
  buildMemoryPromotionSubject,
  buildReleasePromotionSubject,
  buildToolPromotionSubject,
  decidePromotion,
  evaluatePromotionPolicy,
  listBuiltInPromotionRules,
  type PromotionEvidenceHygiene,
  type PromotionKernelErrorCode,
  type PromotionRule
} from "./harness-os-promotion-kernel.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function receipt(opts: {
  verifierId?: string;
  tier?: GroundTruthTrustTier;
  status?: "passed" | "warning" | "failed" | "oracle_insufficient";
  kind?: GroundTruthOracleKind;
  contract?: GroundTruthContract;
  subjectKind?: string;
  subjectId?: string;
  generatedAt?: string;
} = {}): GroundTruthReceipt {
  return createGroundTruthReceipt({
    ...(opts.generatedAt ? { generatedAt: opts.generatedAt } : {}),
    subject: { kind: opts.subjectKind ?? "release", id: opts.subjectId ?? "r1" },
    ...(opts.contract ? { contract: opts.contract } : {}),
    verifier: {
      id: opts.verifierId ?? "vitest-core",
      kind: opts.kind ?? "execution",
      trustTier: opts.tier ?? "strong",
      independent: true
    },
    checks: [{ id: "check-1", status: opts.status ?? "passed", assertions: ["ran a command"] }]
  });
}

// A raw receipt-shaped object that bypasses createGroundTruthReceipt, used to exercise the
// fail-closed handling of malformed / anonymous evidence (which the constructor would reject).
function rawReceipt(overrides: Record<string, unknown>): GroundTruthReceipt {
  return {
    protocol: "omega-ground-truth-receipt/v0",
    id: "raw-1",
    status: "passed",
    generatedAt: "2026-07-01T00:00:00.000Z",
    subject: { kind: "release", id: "r1" },
    verifier: { id: "raw-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "c", status: "passed", assertions: ["ok"] }],
    ...overrides
  } as unknown as GroundTruthReceipt;
}

const STRONG_RELEASE_CONTRACT = createGroundTruthContract({
  subjectKind: "release",
  requiredTrustTier: "strong",
  allowedOracleKinds: ["execution"]
});

// ---------------------------------------------------------------------------
// Pure policy verdict
// ---------------------------------------------------------------------------

describe("evaluatePromotionPolicy", () => {
  it("passes a compliant flow and reports every rule in the machine-readable report", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT
    });

    expect(evaluation.protocol).toBe(OMEGA_PROMOTION_POLICY_PROTOCOL);
    expect(evaluation.ok).toBe(true);
    expect(evaluation.decision).toBe("promote");
    expect(evaluation.requiredTrustTier).toBe("strong");
    expect(evaluation.reasonCodes).toEqual([]);
    // Full report: every built-in rule appears, none failed.
    expect(evaluation.rules).toHaveLength(BUILT_IN_PROMOTION_RULES.length);
    expect(evaluation.rules.every((r) => r.status === "pass" || r.status === "not_applicable")).toBe(true);
    expect(evaluation.rules.map((r) => r.ruleId)).toContain("trust-tier-floor");
  });

  it("rejects a weak-only pass against a strong governing contract", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "weak-judge", tier: "weak" })],
      contract: STRONG_RELEASE_CONTRACT
    });

    expect(evaluation.ok).toBe(false);
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("weak_only_verification");
  });

  it("rejects a self-authored grader and honors the explicit opt-in escape hatch", () => {
    const base = {
      subject: { kind: "release", id: "r1" },
      producer: { id: "vitest-core" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT
    } as const;

    expect(evaluatePromotionPolicy(base).decision).toBe("reject");
    expect(evaluatePromotionPolicy(base).reasonCodes).toContain("self_authored_grader");

    const allowed = evaluatePromotionPolicy({ ...base, policy: { allowSelfAuthoredGrader: true } });
    expect(allowed.ok).toBe(true);
    expect(allowed.decision).toBe("promote");
  });

  it("routes a missing producer identity to needs_human, not reject", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT
    });

    expect(evaluation.decision).toBe("needs_human");
    expect(evaluation.reasonCodes).toContain("missing_producer_identity");
  });

  it("rejects declared benchmark gold and private data, allowing each only under explicit policy", () => {
    const hygiene: PromotionEvidenceHygiene = { benchmarkGoldUsed: true, privateDataUsed: true };
    const base = {
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT,
      evidenceHygiene: hygiene
    } as const;

    expect(evaluatePromotionPolicy(base).reasonCodes).toEqual(
      expect.arrayContaining(["benchmark_gold_used", "private_data_used"])
    );
    const allowed = evaluatePromotionPolicy({ ...base, policy: { allowBenchmarkGold: true, allowPrivateData: true } });
    expect(allowed.ok).toBe(true);
    expect(allowed.decision).toBe("promote");
  });

  it("raises the trust floor via policy.minTrustTier even without a contract", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "tool", id: "t1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "weak-judge", tier: "weak" })],
      policy: { minTrustTier: "strong" }
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("weak_only_verification");
  });

  it("returns a needs_human verdict for zero receipts without throwing", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: []
    });
    expect(evaluation.decision).toBe("needs_human");
    expect(evaluation.reasonCodes).toContain("no_receipt");
  });
});

// ---------------------------------------------------------------------------
// Edge cases (negative-path coverage)
// ---------------------------------------------------------------------------

describe("evaluatePromotionPolicy edge cases", () => {
  it("rejects conflicting receipts: one pass plus one fail does not rescue the fail", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [
        receipt({ verifierId: "vitest-core", tier: "strong", status: "passed" }),
        receipt({ verifierId: "other", tier: "strong", status: "failed" })
      ],
      contract: STRONG_RELEASE_CONTRACT
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("failed_receipt");
  });

  it("mixed tiers: one passing strong receipt satisfies the floor even alongside a weak one", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [
        receipt({ verifierId: "v-strong", tier: "strong" }),
        receipt({ verifierId: "v-weak", tier: "weak" })
      ],
      contract: STRONG_RELEASE_CONTRACT
    });
    expect(evaluation.decision).toBe("promote");
    expect(evaluation.reasonCodes).toEqual([]);
  });

  it("mixed tiers: a self-authored receipt anywhere in the passing set still rejects", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [
        receipt({ verifierId: "author-1", tier: "strong" }), // self-authored, meets the floor
        receipt({ verifierId: "v-weak", tier: "weak" })
      ],
      contract: STRONG_RELEASE_CONTRACT
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("self_authored_grader");
    expect(evaluation.reasonCodes).not.toContain("weak_only_verification");
  });

  it("rejects a stale passing receipt against policy.maxReceiptAgeMs", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong", generatedAt: "2020-01-01T00:00:00.000Z" })],
      policy: { maxReceiptAgeMs: 1000 },
      now: () => "2026-07-01T00:00:00.000Z"
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("stale_receipt");
  });

  it("maps a stale receipt onto the contract's needs_human disposition and freshnessMs budget", () => {
    const contract = createGroundTruthContract({
      subjectKind: "release",
      requiredTrustTier: "weak",
      allowedOracleKinds: ["execution"],
      insufficientDisposition: "needs_human",
      freshnessMs: 1000
    });
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong", generatedAt: "2020-01-01T00:00:00.000Z" })],
      contract,
      now: () => "2026-07-01T00:00:00.000Z"
    });
    expect(evaluation.reasonCodes).toContain("stale_receipt");
    expect(evaluation.decision).toBe("needs_human");
  });

  it("passes a fresh receipt inside the freshness budget", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong", generatedAt: "2026-07-01T00:00:00.000Z" })],
      policy: { maxReceiptAgeMs: 60000 },
      now: () => "2026-07-01T00:00:30.000Z"
    });
    expect(evaluation.decision).toBe("promote");
  });

  it("rejects a subject kind that does not match the governing contract subjectKind", () => {
    const toolContract = createGroundTruthContract({
      subjectKind: "tool",
      requiredTrustTier: "weak",
      allowedOracleKinds: ["execution"]
    });
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: toolContract
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("subject_kind_mismatch");
  });

  it("fails closed on a malformed receipt without throwing", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [rawReceipt({ status: "bogus" })]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("malformed_receipt");
  });

  it("rejects a passing receipt with a missing verifier identity", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [rawReceipt({ verifier: { id: "", kind: "execution", trustTier: "strong", independent: true } })]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("missing_verifier_identity");
  });
});

// ---------------------------------------------------------------------------
// Custom rules: add-only, deterministic order, fail-closed engine
// ---------------------------------------------------------------------------

describe("custom rules", () => {
  const failingRule: PromotionRule = {
    id: "custom-block",
    code: "custom_blocked",
    description: "Always fails.",
    evaluate: () => ({ status: "fail", severity: "reject", message: "custom block" })
  };

  it("runs custom rules after the built-ins in deterministic order", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT,
      customRules: [failingRule]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("custom_blocked");
    expect(evaluation.rules).toHaveLength(BUILT_IN_PROMOTION_RULES.length + 1);
    expect(evaluation.rules[evaluation.rules.length - 1]?.ruleId).toBe("custom-block");
  });

  it("cannot weaken the built-in spine: built-in checks still run alongside a passing custom rule", () => {
    const passingRule: PromotionRule = {
      id: "custom-note",
      code: "custom_note",
      description: "Always passes.",
      evaluate: () => ({ status: "pass", message: "ok" })
    };
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "weak-judge", tier: "weak" })],
      contract: STRONG_RELEASE_CONTRACT,
      customRules: [passingRule]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("weak_only_verification");
  });

  it("throws duplicate_rule_id when a custom rule reuses a built-in id", () => {
    expect(() => evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      receipts: [],
      customRules: [{ id: "trust-tier-floor", code: "x", description: "override attempt", evaluate: () => ({ status: "pass", message: "" }) }]
    })).toThrow(PromotionKernelError);
    try {
      evaluatePromotionPolicy({
        subject: { kind: "release", id: "r1" },
        receipts: [],
        customRules: [{ id: "trust-tier-floor", code: "x", description: "override attempt", evaluate: () => ({ status: "pass", message: "" }) }]
      });
      throw new Error("expected a throw");
    } catch (error) {
      expect(error).toBeInstanceOf(PromotionKernelError);
      const code: PromotionKernelErrorCode = (error as PromotionKernelError).code;
      expect(code).toBe("duplicate_rule_id");
    }
  });

  it("throws invalid_custom_rule for a malformed custom rule", () => {
    expect(() => evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      receipts: [],
      customRules: [{ id: "bad", code: "bad", description: "no evaluate" } as unknown as PromotionRule]
    })).toThrow(/invalid_custom_rule|evaluate function/);
  });

  it("fails closed when a custom rule throws during evaluation", () => {
    const throwingRule: PromotionRule = {
      id: "custom-throws",
      code: "custom_throws",
      description: "Throws.",
      evaluate: () => { throw new Error("boom"); }
    };
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT,
      customRules: [throwingRule]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("rule_execution_error");
  });

  it("fails closed when a custom rule returns a malformed outcome", () => {
    const badOutcomeRule: PromotionRule = {
      id: "custom-bad-outcome",
      code: "custom_bad",
      description: "Returns garbage.",
      evaluate: () => (undefined as unknown as { status: "pass"; message: string })
    };
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT,
      customRules: [badOutcomeRule]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("rule_invalid_outcome");
  });
});

// ---------------------------------------------------------------------------
// Typed error codes on validation throws
// ---------------------------------------------------------------------------

describe("typed validation errors", () => {
  function codeOf(fn: () => unknown): PromotionKernelErrorCode | "no-throw" {
    try {
      fn();
      return "no-throw";
    } catch (error) {
      expect(error).toBeInstanceOf(PromotionKernelError);
      return (error as PromotionKernelError).code;
    }
  }

  it("throws typed codes for malformed policy input", () => {
    expect(codeOf(() => evaluatePromotionPolicy({ subject: { kind: "", id: "r1" }, receipts: [] }))).toBe("subject_kind_required");
    expect(codeOf(() => evaluatePromotionPolicy({ subject: { kind: "release", id: "" }, receipts: [] }))).toBe("subject_id_required");
    expect(codeOf(() => evaluatePromotionPolicy({ subject: { kind: "release", id: "r1" }, receipts: "nope" as unknown as GroundTruthReceipt[] }))).toBe("invalid_receipts");
  });

  it("throws typed codes for malformed adapter inputs", () => {
    expect(codeOf(() => buildReleasePromotionSubject({} as never))).toBe("release_input_invalid");
    expect(codeOf(() => buildReleasePromotionSubject({ id: "r", fingerprint: 123 as unknown as string }))).toBe("release_input_invalid");
    expect(codeOf(() => buildMemoryPromotionSubject({ id: "m", evidenceHygiene: { benchmarkGoldUsed: "yes" as unknown as boolean } }))).toBe("memory_input_invalid");
    expect(codeOf(() => buildToolPromotionSubject({ id: "t", turn: "nope" as unknown as number }))).toBe("tool_input_invalid");
    expect(codeOf(() => buildToolPromotionSubject(null as never))).toBe("tool_input_invalid");
  });
});

// ---------------------------------------------------------------------------
// decidePromotion actuation: a violating flow is actually blocked
// ---------------------------------------------------------------------------

describe("decidePromotion actuation", () => {
  function reasonCodesOf(decision: { metadata?: Record<string, unknown> }): string[] {
    const policy = decision.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined;
    return policy?.reasonCodes ?? [];
  }

  it("promotes a compliant flow and allows promotion", () => {
    const decision = decidePromotion({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT,
      proofReceiptRefs: ["proof-store:r1"]
    });

    expect(decision.decision).toBe("promote");
    expect(promotionDecisionAllowsPromotion(decision)).toBe(true);
    expect(decision.groundTruthReceipts).toHaveLength(1);
  });

  it("blocks a weak-only pass and embeds the full report in metadata", () => {
    const decision = decidePromotion({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: [receipt({ verifierId: "weak-judge", tier: "weak" })],
      contract: STRONG_RELEASE_CONTRACT
    });

    expect(decision.decision).toBe("reject");
    expect(promotionDecisionAllowsPromotion(decision)).toBe(false);
    expect(reasonCodesOf(decision)).toContain("weak_only_verification");
    const policy = decision.metadata?.promotionPolicy as { rules?: unknown[] } | undefined;
    expect(Array.isArray(policy?.rules)).toBe(true);
  });

  it("blocks a self-authored grader", () => {
    const decision = decidePromotion({
      subject: { kind: "release", id: "r1" },
      producer: { id: "vitest-core" },
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT
    });
    expect(decision.decision).toBe("reject");
    expect(promotionDecisionAllowsPromotion(decision)).toBe(false);
  });

  it("produces a needs_human decision for zero receipts without throwing", () => {
    const decision = decidePromotion({
      subject: { kind: "release", id: "r1" },
      producer: { id: "author-1" },
      receipts: []
    });
    expect(decision.decision).toBe("needs_human");
    expect(promotionDecisionAllowsPromotion(decision)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Adapters and the shared kernel (Phase 2 ship gate: >= 3 subject types, one kernel)
// ---------------------------------------------------------------------------

describe("promotion subject adapters", () => {
  function reasonCodesOf(decision: { metadata?: Record<string, unknown> }): string[] {
    const policy = decision.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined;
    return policy?.reasonCodes ?? [];
  }

  it("maps a release record into a release subject with producer and fingerprint", () => {
    const subject = buildReleasePromotionSubject({
      id: "release-42",
      fingerprint: "sha:abc",
      agentId: "agent-7",
      agentName: "researcher",
      environment: "staging",
      status: "promotable",
      createdBy: "operator-9"
    });

    expect(subject.kind).toBe("release");
    expect(subject.id).toBe("release-42");
    expect(subject.ref).toBe("sha:abc");
    expect(subject.processRef?.agentId).toBe("operator-9");
    expect(subject.metadata?.environment).toBe("staging");
  });

  it("maps a memory write into a memory subject with a plural scope ref", () => {
    const subject = buildMemoryPromotionSubject({
      id: "mem-1",
      scope: "society",
      writerAgentId: "agent-3",
      source: "learning",
      societyId: "soc-1"
    });

    expect(subject.kind).toBe("memory");
    expect(subject.memoryScopeRefs?.[0]?.scope).toBe("society");
    expect(subject.memoryScopeRefs?.[0]?.societyId).toBe("soc-1");
    expect(subject.processRef?.agentId).toBe("agent-3");
    expect(subject.metadata?.source).toBe("learning");
  });

  it("maps a forged tool into a tool subject with capability metadata", () => {
    const subject = buildToolPromotionSubject({
      id: "tool-csv",
      capability: "parse csv",
      adopted: true,
      forgedByAgentId: "agent-5",
      turn: 4
    });

    expect(subject.kind).toBe("tool");
    expect(subject.metadata?.capability).toBe("parse csv");
    expect(subject.metadata?.adopted).toBe(true);
    expect(subject.processRef?.agentId).toBe("agent-5");
  });

  it("carries the producer through processRef so the self-authored check fires end-to-end", () => {
    const subject = buildReleasePromotionSubject({ id: "release-88", createdBy: "agent-x" });
    const decision = decidePromotion({
      subject,
      receipts: [receipt({ verifierId: "agent-x", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT
    });
    expect(decision.decision).toBe("reject");
    expect(reasonCodesOf(decision)).toContain("self_authored_grader");
  });

  it("carries hygiene flags on the subject so they block without being re-passed", () => {
    const subject = buildReleasePromotionSubject({
      id: "release-99",
      createdBy: "operator-1",
      evidenceHygiene: { benchmarkGoldUsed: true }
    });
    const decision = decidePromotion({
      subject,
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong" })],
      contract: STRONG_RELEASE_CONTRACT
    });
    expect(decision.decision).toBe("reject");
    expect(reasonCodesOf(decision)).toContain("benchmark_gold_used");
  });

  it("decides release, memory, and tool subjects through one kernel (ship gate)", () => {
    // Each receipt is about the subject it promotes (the receipt-subject-match rule).
    const releaseSubject = buildReleasePromotionSubject({ id: "release-1", createdBy: "operator-1" });
    const release = decidePromotion({
      subject: releaseSubject,
      receipts: [receipt({ verifierId: "vitest-core", tier: "strong", subjectKind: "release", subjectId: releaseSubject.id })],
      contract: STRONG_RELEASE_CONTRACT
    });
    const memorySubject = buildMemoryPromotionSubject({ id: "mem-1", scope: "semantic", writerAgentId: "agent-3" });
    const memory = decidePromotion({
      subject: memorySubject,
      receipts: [receipt({ verifierId: "held-out-eval", tier: "medium", subjectKind: "memory", subjectId: memorySubject.id })],
      policy: { minTrustTier: "medium" }
    });
    const toolSubject = buildToolPromotionSubject({ id: "tool-1", forgedByAgentId: "agent-5" });
    const tool = decidePromotion({
      subject: toolSubject,
      receipts: [receipt({ verifierId: "sandbox-runner", tier: "strong", subjectKind: "tool", subjectId: toolSubject.id })]
    });

    for (const decision of [release, memory, tool]) {
      expect(decision.decision).toBe("promote");
      expect(promotionDecisionAllowsPromotion(decision)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Introspection
// ---------------------------------------------------------------------------

describe("rule introspection", () => {
  it("lists the built-in rules with stable ids and codes", () => {
    const rules = listBuiltInPromotionRules();
    expect(rules.length).toBe(BUILT_IN_PROMOTION_RULES.length);
    const ids = rules.map((r) => r.id);
    expect(ids).toEqual(expect.arrayContaining([
      "receipts-present",
      "receipt-integrity",
      "no-failed-receipt",
      "receipt-freshness",
      "subject-contract-kind-match",
      "receipt-subject-match",
      "trust-tier-floor",
      "verifier-independent-of-producer"
    ]));
    // Ids are unique.
    expect(new Set(ids).size).toBe(ids.length);
  });
});
