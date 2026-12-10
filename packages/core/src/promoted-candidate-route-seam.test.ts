import { describe, expect, it } from "vitest";
import {
  OMEGA_PROMOTED_CANDIDATE_ROUTE_SEAM_PROTOCOL,
  buildPromotedCandidateRouteProposal,
  type PromotedCandidateRouteProposal,
} from "./promoted-candidate-route-seam.js";
import type { OmegaSelfLearningLoopReceipt } from "./self-learning-loop.js";
import { OMEGA_SELF_LEARNING_LOOP_PROTOCOL } from "./self-learning-loop.js";

// ---------------------------------------------------------------------------
// Minimal receipt fixtures
// ---------------------------------------------------------------------------

function makeProvenance(overrides: Partial<OmegaSelfLearningLoopReceipt["provenance"]> = {}): OmegaSelfLearningLoopReceipt["provenance"] {
  return {
    cohortFingerprint: "cohort-fp-abc123",
    cohortId: "cohort-001",
    holdoutRatio: 0.2,
    trainRowIds: ["row-1", "row-2"],
    holdoutRowIds: ["row-3"],
    sourceExperienceIds: ["exp-1"],
    evidenceRefs: ["eval:run-1"],
    rollbackModelId: "base-model-v1",
    gateFingerprint: "gate-fp-xyz789",
    ...overrides,
  };
}

function makePromotedReceipt(overrides: Partial<OmegaSelfLearningLoopReceipt> = {}): OmegaSelfLearningLoopReceipt {
  return {
    protocol: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
    loopId: "self-learning-loop-loop001",
    fingerprint: "fp-promoted-receipt",
    at: "2026-06-12T00:00:00.000Z",
    stage: "gated",
    outcome: "promoted",
    decision: "promote",
    baseModel: "base-model-v1",
    candidateModelId: "candidate-model-v2",
    readiness: {
      readyForTraining: true,
      selectedRowCount: 3,
      readyCapabilities: ["reasoning"],
      reasons: [],
    },
    gate: {
      decision: "promote",
      comparedTasks: 3,
      improved: ["row-3"],
      regressed: [],
      unchanged: [],
      netImprovement: 1,
      reasons: ["net improvement 1 >= threshold 1"],
    },
    provenance: makeProvenance(),
    selectedAdaptationMode: "adapter/sparse",
    adaptationModeJustification: "adapter rung chosen for reasoning deficit",
    reasons: ["curated 3 rows", "gate decision: promote"],
    summary: "Promoted candidate-model-v2",
    ...overrides,
  };
}

function makeRejectedReceipt(): OmegaSelfLearningLoopReceipt {
  return makePromotedReceipt({
    outcome: "rejected",
    decision: "reject",
    summary: "Rejected candidate-model-v2",
  });
}

function makeNotReadyReceipt(): OmegaSelfLearningLoopReceipt {
  return makePromotedReceipt({
    outcome: "not-ready",
    stage: "not-ready",
    decision: undefined,
    candidateModelId: undefined,
    gate: undefined,
    summary: "Not ready",
  });
}

function makeSkippedReceipt(): OmegaSelfLearningLoopReceipt {
  return makePromotedReceipt({
    outcome: "skipped-known-bad",
    stage: "skipped",
    decision: undefined,
    candidateModelId: undefined,
    gate: undefined,
    summary: "Skipped",
  });
}

function makeLightweightReceipt(): OmegaSelfLearningLoopReceipt {
  return makePromotedReceipt({
    outcome: "lightweight-mode-selected",
    stage: "mode-selected-lightweight",
    decision: undefined,
    candidateModelId: undefined,
    gate: undefined,
    summary: "Lightweight mode selected",
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("promoted-candidate-route-seam", () => {
  describe("buildPromotedCandidateRouteProposal — promoted receipt", () => {
    it("returns a proposal for a PROMOTED receipt", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).not.toBeUndefined();
    });

    it("proposal carries the correct protocol tag", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      expect(result.protocol).toBe(OMEGA_PROMOTED_CANDIDATE_ROUTE_SEAM_PROTOCOL);
    });

    it("proposal carries the candidate model id from the receipt", () => {
      const receipt = makePromotedReceipt({ candidateModelId: "my-fine-tuned-candidate" });
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      expect(result.candidateModelId).toBe("my-fine-tuned-candidate");
    });

    it("proposal carries the rollback ref from receipt.provenance.rollbackModelId", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      expect(result.rollbackModelId).toBe("base-model-v1");
      expect(result.rollbackModelId).toBe(receipt.provenance.rollbackModelId);
    });

    it("proposal preserves the full provenance from the receipt", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      expect(result.provenance).toEqual(receipt.provenance);
      expect(result.provenance.cohortFingerprint).toBe("cohort-fp-abc123");
      expect(result.provenance.gateFingerprint).toBe("gate-fp-xyz789");
      expect(result.provenance.evidenceRefs).toEqual(["eval:run-1"]);
    });

    it("proposal preserves the loopId and loopFingerprint from the receipt", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      expect(result.loopId).toBe(receipt.loopId);
      expect(result.loopFingerprint).toBe(receipt.fingerprint);
    });

    it("proposal is a PROPOSAL — plan.ready is true for a well-formed promoted receipt", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      // The planner should accept a promoted-candidate recommendation.
      expect(result.plan.ready).toBe(true);
    });

    it("proposal is a PROPOSAL — plan.createInput exists but no store is called", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      // The seam only produces a plan. It NEVER calls store.save() itself.
      // The createInput is available for the caller to review before forwarding to a store.
      expect(result.plan.createInput).toBeDefined();
      // The createInput status must be "accepted" (reviewable), not "promoted" (live).
      expect(result.plan.createInput?.status).toBe("accepted");
    });

    it("proposal plan createInput carries provenance metadata including rollback ref", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      const meta = result.plan.createInput?.metadata as Record<string, unknown> | undefined;
      expect(meta).toBeDefined();
      expect(meta?.loopId).toBe(receipt.loopId);
      expect(meta?.loopFingerprint).toBe(receipt.fingerprint);
      expect(meta?.candidateModelId).toBe("candidate-model-v2");
      expect(meta?.rollbackModelId).toBe("base-model-v1");
      expect(meta?.cohortFingerprint).toBe("cohort-fp-abc123");
    });

    it("proposal respects the routerId option", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt, { routerId: "custom-router" }) as PromotedCandidateRouteProposal;

      expect(result.plan.summary?.routerId).toBe("custom-router");
    });

    it("proposal respects the policyId option", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt, { policyId: "my-route-policy" }) as PromotedCandidateRouteProposal;

      expect(result.plan.summary?.policyId).toBe("my-route-policy");
    });

    it("proposal respects optional releaseId, ownerId, and reviewerId options", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt, {
        releaseId: "release-42",
        ownerId: "owner-xyz",
        reviewerId: "reviewer-abc",
      }) as PromotedCandidateRouteProposal;

      expect(result.plan.createInput?.releaseId).toBe("release-42");
      expect(result.plan.createInput?.ownerId).toBe("owner-xyz");
      expect(result.plan.createInput?.reviewerId).toBe("reviewer-abc");
    });

    it("proposal carries selectedAdaptationMode in provenance metadata when present on receipt", () => {
      const receipt = makePromotedReceipt({ selectedAdaptationMode: "adapter/sparse" });
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      const meta = result.plan.createInput?.metadata as Record<string, unknown> | undefined;
      expect(meta?.selectedAdaptationMode).toBe("adapter/sparse");
    });

    it("proposal summary includes candidate, rollback, and READY status for a ready plan", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      expect(result.summary).toMatch(/READY/);
      expect(result.summary).toMatch(/candidate-model-v2/);
      expect(result.summary).toMatch(/base-model-v1/);
    });
  });

  // -------------------------------------------------------------------------
  // Fail-closed: non-promoted receipts must produce NOTHING
  // -------------------------------------------------------------------------

  describe("buildPromotedCandidateRouteProposal — fail-closed on non-promoted receipts", () => {
    it("returns undefined for a REJECTED receipt (fail-closed)", () => {
      const receipt = makeRejectedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).toBeUndefined();
    });

    it("returns undefined for a NOT-READY receipt (fail-closed)", () => {
      const receipt = makeNotReadyReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).toBeUndefined();
    });

    it("returns undefined for a SKIPPED-KNOWN-BAD receipt (fail-closed)", () => {
      const receipt = makeSkippedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).toBeUndefined();
    });

    it("returns undefined for a LIGHTWEIGHT-MODE-SELECTED receipt (fail-closed)", () => {
      const receipt = makeLightweightReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).toBeUndefined();
    });

    it("returns undefined for a promoted receipt with no candidateModelId (defensive guard)", () => {
      const receipt = makePromotedReceipt({ candidateModelId: undefined });
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).toBeUndefined();
    });

    it("returns undefined for a promoted receipt with an empty candidateModelId (defensive guard)", () => {
      const receipt = makePromotedReceipt({ candidateModelId: "  " });
      const result = buildPromotedCandidateRouteProposal(receipt);

      expect(result).toBeUndefined();
    });
  });

  // -------------------------------------------------------------------------
  // Never auto-switches: the proposal is NOT an applied route
  // -------------------------------------------------------------------------

  describe("buildPromotedCandidateRouteProposal — never auto-switches the live model", () => {
    it("the proposal's plan.createInput.status is 'accepted' (reviewable), not 'promoted' (live)", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      // "accepted" = pending human review; "promoted" = live in the router.
      expect(result.plan.createInput?.status).toBe("accepted");
      expect(result.plan.createInput?.status).not.toBe("promoted");
    });

    it("the proposal does NOT apply a route — plan.createInput must be forwarded to a store by the caller", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      // The seam produces only a plan. No store interaction occurs here.
      // The caller must explicitly call store.save(result.plan.createInput) after review.
      // We assert that the plan is a data-only structure (no store handle, no side-effect).
      expect(typeof result.plan).toBe("object");
      expect(typeof result.plan.ready).toBe("boolean");
      // There is no "applied" flag or "live" flag on the proposal.
      expect((result as unknown as Record<string, unknown>).applied).toBeUndefined();
      expect((result as unknown as Record<string, unknown>).live).toBeUndefined();
    });

    it("tags on createInput include 'promoted-candidate' and 'route-proposal' to distinguish from auto-applied records", () => {
      const receipt = makePromotedReceipt();
      const result = buildPromotedCandidateRouteProposal(receipt) as PromotedCandidateRouteProposal;

      const tags = result.plan.createInput?.tags ?? [];
      expect(tags).toContain("promoted-candidate");
      expect(tags).toContain("route-proposal");
      // The "model-route-application" tag comes from the planner (expected).
      expect(tags).toContain("model-route-application");
    });
  });
});
