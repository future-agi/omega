import { describe, expect, it } from "vitest";

import { createBitemporalEnvelope } from "./envelope.js";
import {
  TEMPORAL_SYSTEM_PRINCIPAL,
  adjudicateTemporalWrite,
  openTemporalContradictionDecision,
  planFromResolvedDecision,
  resolveTemporalContradictionDecision,
  withdrawTemporalContradictionDecision
} from "./decision.js";
import type { OpenTemporalDecisionInput } from "./decision.js";
import type { TemporalFactSide } from "./supersede.js";

const HELD: TemporalFactSide = {
  id: "fact-held",
  authority: "human",
  envelope: createBitemporalEnvelope({
    validFrom: "2025-11-01T00:00:00.000Z",
    recordedAt: "2025-11-03T00:00:00.000Z",
    coverage: "asserted"
  })
};

const SUCCESSOR: TemporalFactSide = {
  id: "fact-successor",
  authority: "human",
  envelope: createBitemporalEnvelope({
    validFrom: "2026-03-01T00:00:00.000Z",
    recordedAt: "2026-03-05T00:00:00.000Z",
    coverage: "asserted"
  })
};

function input(overrides: Partial<OpenTemporalDecisionInput> = {}): OpenTemporalDecisionInput {
  return {
    id: "decision-1",
    openedAt: "2026-03-05T00:00:00.000Z",
    scopeKey: "workspace:acme",
    held: HELD,
    incoming: SUCCESSOR,
    basis: "content-key",
    subjectKey: "vendor.approval-threshold",
    heldSummary: "two approvers above $10,000",
    incomingSummary: "two approvers above $2,500",
    ...overrides
  };
}

describe("opening a decision", () => {
  it("classifies and carries the authority requirement into the queue", () => {
    const decision = openTemporalContradictionDecision(input());
    expect(decision).toMatchObject({
      status: "open",
      conflictClass: "succession",
      requiredAuthority: "automatic",
      heldFactId: "fact-held",
      incomingFactId: "fact-successor",
      scopeKey: "workspace:acme"
    });
    expect(decision.resolution).toBeUndefined();
  });

  it("refuses an unscoped decision — it could be adjudicated by someone entitled to neither fact", () => {
    expect(() => openTemporalContradictionDecision(input({ scopeKey: "" }))).toThrow(
      /must name the scope both facts live in/
    );
  });

  it("refuses a fact contradicting itself", () => {
    expect(() => openTemporalContradictionDecision(input({ incoming: { ...HELD } }))).toThrow(
      /cannot contradict itself/
    );
  });
});

describe("resolution requires an author and a rationale", () => {
  const weakIncoming: TemporalFactSide = { ...SUCCESSOR, authority: "unverified" };

  it("an OPEN decision authorises no write at all", () => {
    const decision = openTemporalContradictionDecision(input({ held: HELD, incoming: weakIncoming }));
    expect(decision.requiredAuthority).toBe("operator");
    expect(() => planFromResolvedDecision(decision, HELD, weakIncoming)).toThrow(
      /no write is authorised until it is resolved/
    );
  });

  it("refuses an empty rationale — the unexplained overwrite is what this replaces", () => {
    const decision = openTemporalContradictionDecision(input());
    expect(() =>
      resolveTemporalContradictionDecision(decision, {
        at: "2026-03-06T00:00:00.000Z",
        by: "tomasz@example.com",
        verdict: "accept-incoming",
        rationale: "   "
      }, { authenticatedCaller: "tomasz@example.com" })
    ).toThrow(/requires a rationale/);
  });

  it("the system may NOT sign off its own escalation", () => {
    const decision = openTemporalContradictionDecision(input({ incoming: weakIncoming }));
    expect(() =>
      resolveTemporalContradictionDecision(decision, {
        at: "2026-03-06T00:00:00.000Z",
        by: TEMPORAL_SYSTEM_PRINCIPAL,
        verdict: "accept-incoming",
        rationale: "looks fine"
      }, { authenticatedCaller: TEMPORAL_SYSTEM_PRINCIPAL })
    ).toThrow(/requires an operator/);
  });

  it("a closed adjudication is an audit record, not a draft", () => {
    const decision = openTemporalContradictionDecision(input());
    const resolved = resolveTemporalContradictionDecision(decision, {
      at: "2026-03-06T00:00:00.000Z",
      by: "tomasz@example.com",
      verdict: "accept-incoming",
      rationale: "confirmed with finance"
    }, { authenticatedCaller: "tomasz@example.com" });
    expect(() =>
      resolveTemporalContradictionDecision(resolved, {
        at: "2026-03-07T00:00:00.000Z",
        by: "someone-else",
        verdict: "keep-held",
        rationale: "changed my mind"
      }, { authenticatedCaller: "someone-else" })
    ).toThrow(/already resolved/);
  });

  it("only accept-incoming authorises an interval close; the others record that nothing moves", () => {
    const decision = openTemporalContradictionDecision(input({ incoming: weakIncoming }));
    for (const verdict of ["keep-held", "reject-incoming", "both-valid"] as const) {
      const resolved = resolveTemporalContradictionDecision(decision, {
        at: "2026-03-06T00:00:00.000Z",
        by: "tomasz@example.com",
        verdict,
        rationale: "reviewed"
      }, { authenticatedCaller: "tomasz@example.com" });
      expect(planFromResolvedDecision(resolved, HELD, weakIncoming)).toBeUndefined();
    }
    const accepted = resolveTemporalContradictionDecision(decision, {
      at: "2026-03-06T00:00:00.000Z",
      by: "tomasz@example.com",
      verdict: "accept-incoming",
      rationale: "reviewed"
    }, { authenticatedCaller: "tomasz@example.com" });
    const plan = planFromResolvedDecision(accepted, HELD, weakIncoming);
    expect(plan?.heldEnvelope.validTo).toBe("2026-03-01T00:00:00.000Z");
    expect(plan?.heldEnvelope.invalidatedAt).toBe("2026-03-05T00:00:00.000Z");
  });

  it("an operator accepting an OVERLAPPING conflict still cannot produce a plan", () => {
    // They must first correct the stated intervals. Adjudication authorises a write; it does not
    // make an incoherent pair of intervals coherent.
    const bounded: TemporalFactSide = {
      id: "fact-held",
      authority: "human",
      envelope: createBitemporalEnvelope({
        validFrom: "2025-11-01T00:00:00.000Z",
        validTo: "2026-06-01T00:00:00.000Z",
        recordedAt: "2025-11-03T00:00:00.000Z",
        invalidatedAt: "2026-06-01T00:00:00.000Z"
      })
    };
    const decision = openTemporalContradictionDecision(input({ held: bounded }));
    expect(decision.conflictClass).toBe("conflict");
    const resolved = resolveTemporalContradictionDecision(decision, {
      at: "2026-03-06T00:00:00.000Z",
      by: "tomasz@example.com",
      verdict: "accept-incoming",
      rationale: "finance says the new one wins"
    }, { authenticatedCaller: "tomasz@example.com" });
    expect(() => planFromResolvedDecision(resolved, bounded, SUCCESSOR)).toThrow(
      /Refusing to plan a supersession for a conflict/
    );
  });

  it("withdrawal is also authored and rationalised", () => {
    const decision = openTemporalContradictionDecision(input());
    const withdrawn = withdrawTemporalContradictionDecision(decision, {
      at: "2026-03-06T00:00:00.000Z",
      by: "tomasz@example.com",
      verdict: "both-valid",
      rationale: "the fingerprint matched two unrelated subjects"
    }, { authenticatedCaller: "tomasz@example.com" });
    expect(withdrawn.status).toBe("withdrawn");
    expect(withdrawn.resolution?.rationale).toContain("unrelated subjects");
  });
});

describe("adjudicateTemporalWrite", () => {
  it("closes a clean succession automatically AND still writes the audit record", () => {
    const { decision, plan } = adjudicateTemporalWrite(input());
    expect(decision.status).toBe("resolved");
    expect(decision.resolution?.by).toBe(TEMPORAL_SYSTEM_PRINCIPAL);
    expect(decision.resolution?.rationale).toContain("The world moved on");
    expect(plan?.heldEnvelope.supersededBy).toBe("fact-successor");
    // There is no such thing as an unrecorded supersession: even the automatic path leaves a
    // decision with an author, an instant and a rationale.
    expect(decision.resolution?.at).toBe("2026-03-05T00:00:00.000Z");
  });

  it("queues without writing when the incoming source is weaker", () => {
    const { decision, plan } = adjudicateTemporalWrite(
      input({ incoming: { ...SUCCESSOR, authority: "unverified" } })
    );
    expect(decision.status).toBe("open");
    expect(decision.requiredAuthority).toBe("operator");
    expect(plan).toBeUndefined();
  });

  it("queues without writing on a retroactive correction, however trusted the source", () => {
    const retroactive: TemporalFactSide = {
      id: "fact-retro",
      authority: "human",
      envelope: createBitemporalEnvelope({
        validFrom: "2025-01-01T00:00:00.000Z",
        recordedAt: "2026-07-01T00:00:00.000Z"
      })
    };
    const { decision, plan } = adjudicateTemporalWrite(input({ incoming: retroactive }));
    expect(decision.conflictClass).toBe("retroactive-correction");
    expect(decision.status).toBe("open");
    expect(plan).toBeUndefined();
  });
});
