// Promotion ROLLBACK entrypoint + 2A.3 risk classification + 2B.5 obligations (Phase 2 closure).
//
// These tests EXERCISE the real kernel + real ledger: a `promote` is recorded, then the
// kernel-mediated `promotion.rollback` mints a superseding decision that is appended as a NEW
// hash-chained entry (the original is never mutated). Refusals are typed and real. The 2A.3 risk
// fields feed the real anti-theater risk-tier-floor rule; the 2B.5 obligations round-trip through
// the real decision constructor. Legacy compatibility is proven against an on-disk pre-change file.

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  createGroundTruthReceipt,
  createPromotionDecision,
  type GroundTruthReceipt,
  type GroundTruthTrustTier,
  type PromotionDecision
} from "./harness-os-contracts.js";
import {
  PROMOTION_ROLLBACK_METADATA_KEY,
  decidePromotion,
  decideRollback,
  evaluatePromotionPolicy,
  isPromotionRollbackDecision,
  readPromotionRollbackMarker
} from "./harness-os-promotion-kernel.js";
import { PromotionKernelError } from "./harness-os-promotion-kernel.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import {
  PromotionRollbackError,
  createHarnessOsPromotionApi,
  readEffectivePromotionStatus
} from "./harness-os/runtime/promotion-rollback.js";

// --- fixtures --------------------------------------------------------------

/** Deterministic injected clock: strictly increasing ISO timestamps. */
function fakeClock(): () => string {
  let tick = 0;
  return () => new Date(1_700_000_000_000 + (tick += 1000)).toISOString();
}

function ledgerFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-promotion-rollback-")), "promotion", "decisions.jsonl");
}

function passingReceipt(
  opts: { verifierId?: string; tier?: GroundTruthTrustTier; subjectKind?: string; subjectId?: string } = {}
): GroundTruthReceipt {
  return createGroundTruthReceipt({
    subject: { kind: opts.subjectKind ?? "tool", id: opts.subjectId ?? "tool-1" },
    verifier: { id: opts.verifierId ?? "held-out-eval", kind: "execution", trustTier: opts.tier ?? "medium", independent: true },
    checks: [{ id: "check-1", status: "passed", assertions: ["ran a command"] }]
  });
}

function promoteDecision(id = "tool-1"): PromotionDecision {
  return createPromotionDecision({
    decision: "promote",
    subject: { kind: "tool", id },
    reason: `verified ${id}`,
    groundTruthReceipts: [passingReceipt({ subjectId: id })]
  });
}

/** Run `fn` and return the PromotionRollbackError it throws, or fail. */
function rollbackError(fn: () => unknown): PromotionRollbackError {
  try {
    fn();
  } catch (error) {
    if (error instanceof PromotionRollbackError) {
      return error;
    }
    throw error;
  }
  throw new Error("expected a PromotionRollbackError to be thrown");
}

// --- rollback happy path ---------------------------------------------------

describe("promotion rollback entrypoint (Phase 2B.5)", () => {
  it("mints a superseding decision as a new chained entry, links via rollbackRef, and reads effective status", () => {
    const clock = fakeClock();
    const ledger = createPromotionLedger(clock, {});
    const promote = promoteDecision("tool-1");
    ledger.record(promote);

    // Before rollback the promote is effective.
    const before = readEffectivePromotionStatus(ledger.list(), promote.id);
    expect(before?.rolledBack).toBe(false);

    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });
    const rollback = api.rollback(promote.id, { reason: "regression in prod", actor: "operator:alice" });

    // Two entries: the untouched original + the appended rollback.
    expect(ledger.size()).toBe(2);
    const entries = ledger.list();
    expect(entries[0]?.decision).toBe(promote); // original entry never mutated
    expect(entries[1]?.decision.id).toBe(rollback.id);

    // The superseding decision is a reject that links back to the promote.
    expect(rollback.decision).toBe("reject");
    expect(rollback.rollbackRef).toBe(promote.id);
    expect(rollback.decidedBy).toBe("operator:alice");
    expect(isPromotionRollbackDecision(rollback)).toBe(true);
    expect(rollback.metadata?.[PROMOTION_ROLLBACK_METADATA_KEY]).toEqual({
      rolledBackDecisionId: promote.id,
      actor: "operator:alice",
      reason: "regression in prod"
    });
    expect(readPromotionRollbackMarker(rollback)).toEqual({
      rolledBackDecisionId: promote.id,
      actor: "operator:alice",
      reason: "regression in prod"
    });

    // Effective status is now promoted-then-rolled-back, readable from the pair.
    const after = readEffectivePromotionStatus(ledger.list(), promote.id);
    expect(after?.rolledBack).toBe(true);
    expect(after?.rolledBackByDecisionId).toBe(rollback.id);
    expect(after?.rolledBackAt).toBe(rollback.decidedAt);

    // The hash chain stays intact across the rollback.
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 0 });
  });

  it("refuses typed errors for unknown id, non-promote target, double rollback, and malformed requests", () => {
    const clock = fakeClock();
    const ledger = createPromotionLedger(clock, {});
    const api = createHarnessOsPromotionApi({ ledger, nowIso: clock });

    // Unknown id.
    expect(rollbackError(() => api.rollback("promo_missing", { reason: "x", actor: "op" })).code).toBe("unknown_decision");

    // Non-promote target (a refusal cannot be rolled back).
    const refusal = createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: "tool-9" }, reason: "insufficient" });
    ledger.record(refusal);
    expect(rollbackError(() => api.rollback(refusal.id, { reason: "x", actor: "op" })).code).toBe("not_a_promotion");

    // Malformed requests.
    const promote = promoteDecision("tool-1");
    ledger.record(promote);
    expect(rollbackError(() => api.rollback("", { reason: "x", actor: "op" })).code).toBe("invalid_request");
    expect(rollbackError(() => api.rollback(promote.id, { reason: "  ", actor: "op" })).code).toBe("invalid_request");
    expect(rollbackError(() => api.rollback(promote.id, { reason: "x", actor: "" })).code).toBe("invalid_request");

    // First rollback succeeds; the second refuses as already rolled back.
    api.rollback(promote.id, { reason: "regressed", actor: "op" });
    const doubled = rollbackError(() => api.rollback(promote.id, { reason: "again", actor: "op" }));
    expect(doubled.code).toBe("already_rolled_back");
    expect(doubled.decisionId).toBe(promote.id);

    // No stray entries were appended by the refused attempts.
    expect(ledger.list().filter((entry) => isPromotionRollbackDecision(entry.decision))).toHaveLength(1);
    expect(ledger.verifyChain().valid).toBe(true);
  });

  it("decideRollback throws a kernel error on a missing rolled-back id", () => {
    expect(() => decideRollback({ subject: { kind: "tool", id: "t" }, rolledBackDecisionId: "  " })).toThrow(PromotionKernelError);
  });

  it("does not read forged rollback metadata whose rollbackRef does not corroborate the marker", () => {
    const forged = createPromotionDecision({
      decision: "reject",
      subject: { kind: "tool", id: "t" },
      reason: "not really a rollback",
      metadata: { [PROMOTION_ROLLBACK_METADATA_KEY]: { rolledBackDecisionId: "promo_x" } }
      // note: no top-level rollbackRef, so the marker is not corroborated
    });
    expect(readPromotionRollbackMarker(forged)).toBeUndefined();
    expect(isPromotionRollbackDecision(forged)).toBe(false);
  });
});

// --- 2A.3 risk classification ----------------------------------------------

describe("promotion subject risk classification (Phase 2A.3)", () => {
  it("validates and carries riskTier + blastRadius, and rejects malformed values", () => {
    const decision = createPromotionDecision({
      decision: "reject",
      subject: { kind: "tool", id: "t", riskTier: "strong", blastRadius: { scope: "global", description: "fleet-wide" } },
      reason: "x"
    });
    expect(decision.subject.riskTier).toBe("strong");
    expect(decision.subject.blastRadius).toEqual({ scope: "global", description: "fleet-wide" });

    expect(() =>
      createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: "t", riskTier: "bogus" as GroundTruthTrustTier }, reason: "x" })
    ).toThrow(/riskTier/);
    expect(() =>
      createPromotionDecision({
        decision: "reject",
        subject: { kind: "tool", id: "t", blastRadius: { scope: "planet" as "global" } },
        reason: "x"
      })
    ).toThrow(/blastRadius/);
  });

  it("consumes subject.riskTier as an additional floor in the risk-tier-floor rule", () => {
    const base = {
      subject: { kind: "tool", id: "tool-1", riskTier: "strong" as GroundTruthTrustTier },
      producer: { id: "author-1" },
      receipts: [passingReceipt({ verifierId: "held-out", tier: "medium" })]
    };
    const rejected = evaluatePromotionPolicy(base);
    expect(rejected.decision).toBe("reject");
    expect(rejected.reasonCodes).toContain("risk_tier_floor_unmet");

    const promoted = evaluatePromotionPolicy({ ...base, receipts: [passingReceipt({ verifierId: "held-out", tier: "strong" })] });
    expect(promoted.decision).toBe("promote");
  });

  it("consumes blastRadius: global as an implied strong floor", () => {
    const base = {
      subject: { kind: "memory", id: "m1", blastRadius: { scope: "global" as const } },
      producer: { id: "author-1" },
      receipts: [passingReceipt({ subjectKind: "memory", subjectId: "m1", verifierId: "v1", tier: "medium" })]
    };
    expect(evaluatePromotionPolicy(base).reasonCodes).toContain("risk_tier_floor_unmet");
    expect(
      evaluatePromotionPolicy({
        ...base,
        receipts: [passingReceipt({ subjectKind: "memory", subjectId: "m1", verifierId: "v1", tier: "strong" })]
      }).decision
    ).toBe("promote");
  });

  it("fails closed in the rule when a subject declares an unreadable riskTier (direct evaluate path)", () => {
    const evaluation = evaluatePromotionPolicy({
      subject: { kind: "tool", id: "t", riskTier: "ultra" as GroundTruthTrustTier },
      producer: { id: "author-1" },
      receipts: [passingReceipt({ verifierId: "v" })]
    });
    expect(evaluation.decision).toBe("reject");
    expect(evaluation.reasonCodes).toContain("risk_tier_floor_unmet");
  });
});

// --- 2B.5 obligations ------------------------------------------------------

describe("promotion decision obligations (Phase 2B.5)", () => {
  it("validates and records obligations, rejecting a malformed monitor window", () => {
    const decision = createPromotionDecision({
      decision: "reject",
      subject: { kind: "tool", id: "t" },
      reason: "x",
      obligations: { rollbackRef: "snap-1", monitor: { windowMs: 60_000, signal: "error_rate" } }
    });
    expect(decision.obligations).toEqual({ rollbackRef: "snap-1", monitor: { windowMs: 60_000, signal: "error_rate" } });

    expect(() =>
      createPromotionDecision({
        decision: "reject",
        subject: { kind: "tool", id: "t" },
        reason: "x",
        obligations: { monitor: { windowMs: 0, signal: "e" } }
      })
    ).toThrow(/windowMs/);
  });

  it("mints obligations at decide time from the policy, with explicit input overriding", () => {
    const base = {
      subject: { kind: "tool", id: "tool-1" },
      producer: { id: "author-1" },
      receipts: [passingReceipt({ verifierId: "held-out", tier: "medium" })]
    };
    const fromPolicy = decidePromotion({ ...base, policy: { obligations: { monitor: { windowMs: 30_000, signal: "err" } } } });
    expect(fromPolicy.decision).toBe("promote");
    expect(fromPolicy.obligations).toEqual({ monitor: { windowMs: 30_000, signal: "err" } });

    const overridden = decidePromotion({
      ...base,
      policy: { obligations: { monitor: { windowMs: 30_000, signal: "err" } } },
      obligations: { rollbackRef: "snap-9" }
    });
    expect(overridden.obligations).toEqual({ rollbackRef: "snap-9" });
  });
});

// --- legacy ledger compatibility -------------------------------------------

describe("promotion ledger legacy compatibility after 2A.3/2B.5 field addition", () => {
  it("loads and verifies a pre-change v1 ledger file, then rolls back a legacy promote through the chain", () => {
    const filePath = ledgerFile();
    // A pre-change on-disk entry: v1 shape ({ decision, recordedAt }, no hash), and the decision
    // carries none of the new optional fields (riskTier / blastRadius / obligations).
    const legacyPromote = promoteDecision("legacy-tool");
    const legacyLine = JSON.stringify({ decision: legacyPromote, recordedAt: new Date(1_600_000_000_000).toISOString() });
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${legacyLine}\n`, "utf8");

    const ledger = createPromotionLedger(fakeClock(), { filePath });
    expect(ledger.size()).toBe(1);
    expect(ledger.list()[0]?.hash).toBeUndefined(); // legacy, never retro-fitted with a fabricated hash
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 0, legacyPrefix: 1 });

    // The new rollback entrypoint works on top of the reloaded legacy data.
    const api = createHarnessOsPromotionApi({ ledger, nowIso: fakeClock() });
    const rollback = api.rollback(legacyPromote.id, { reason: "legacy regression", actor: "op" });
    expect(rollback.rollbackRef).toBe(legacyPromote.id);
    expect(ledger.verifyChain()).toEqual({ valid: true, checkedEntries: 1, legacyPrefix: 1 });

    // A fresh boot on the same file still verifies and still reads the pair as rolled-back.
    const reloaded = createPromotionLedger(fakeClock(), { filePath });
    expect(reloaded.verifyChain()).toEqual({ valid: true, checkedEntries: 1, legacyPrefix: 1 });
    expect(readEffectivePromotionStatus(reloaded.list(), legacyPromote.id)?.rolledBack).toBe(true);
  });

  it("keeps a v2 chain of new-code decisions (no new fields set) verifiable across a reload", () => {
    const filePath = ledgerFile();
    const first = createPromotionLedger(fakeClock(), { filePath });
    first.record(promoteDecision("a"));
    first.record(createPromotionDecision({ decision: "reject", subject: { kind: "tool", id: "b" }, reason: "no" }));

    const reloaded = createPromotionLedger(fakeClock(), { filePath });
    expect(reloaded.size()).toBe(2);
    expect(reloaded.verifyChain()).toEqual({ valid: true, checkedEntries: 2, legacyPrefix: 0 });
  });
});
