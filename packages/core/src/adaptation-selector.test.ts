import { describe, expect, it } from "vitest";
import {
  OMEGA_ADAPTATION_MODE_LADDER,
  OMEGA_ADAPTATION_SELECTOR_DEFAULT_BAKE_EVIDENCE,
  OMEGA_ADAPTATION_SELECTOR_PROTOCOL,
  isOmegaAdaptationSelection,
  omegaAdaptationSelectionToJson,
  parseOmegaAdaptationSelection,
  selectOmegaAdaptationMode,
  summarizeOmegaAdaptationSelection,
  type OmegaWeaknessCluster
} from "./index.js";

const base = (over: Partial<OmegaWeaknessCluster>): OmegaWeaknessCluster => ({
  capability: "cap",
  failureCount: 3,
  evidenceVolume: 5,
  ...over
});

describe("selectOmegaAdaptationMode", () => {
  it("E2E: a missing-knowledge cluster -> the cheapest memory/prompt/policy mode", () => {
    const selection = selectOmegaAdaptationMode(
      base({ capability: "domain.api-facts", isKnowledgeGap: true })
    );
    expect(selection.protocol).toBe(OMEGA_ADAPTATION_SELECTOR_PROTOCOL);
    expect(selection.mode).toBe("memory/prompt/policy");
    expect(selection.rank).toBe(0);
    expect(selection.rationale.length).toBeGreaterThan(0);
    expect(selection.rationale.join(" ")).toContain("knowledge gap");
    // Nothing cheaper exists, so no rung is rejected as too weak.
    expect(selection.consideredModes.filter((m) => m.rejected)).toEqual([]);
    // Escalation guard is still meaningful at the cheapest rung.
    expect(selection.escalationGuard).toContain("tool/workflow/communication");
  });

  it("E2E: a tool-path error -> tool/workflow/communication mode, rejecting memory/prompt as too weak", () => {
    const selection = selectOmegaAdaptationMode(
      base({ capability: "tool.routing", isToolPathError: true })
    );
    expect(selection.mode).toBe("tool/workflow/communication");
    expect(selection.rank).toBe(1);
    expect(selection.rationale.join(" ")).toContain("tool-path error");
    const memory = selection.consideredModes.find((m) => m.mode === "memory/prompt/policy");
    expect(memory?.rejected).toBe(true);
    expect(memory?.why).toContain("only adds knowledge");
  });

  it("E2E: deep reasoning-pattern weakness + high evidence -> adapter/sparse candidate with rationale + escalation guard", () => {
    const selection = selectOmegaAdaptationMode(
      base({
        capability: "reasoning.multi-step-planning",
        failureCount: 60,
        evidenceVolume: OMEGA_ADAPTATION_SELECTOR_DEFAULT_BAKE_EVIDENCE + 20,
        isReasoningPattern: true,
        hasReviewerCorrections: true,
        // Set risk explicitly so the adapter outcome is not hostage to the default bar.
        regressionRiskTier: "low"
      })
    );
    expect(selection.mode).toBe("adapter/sparse");
    expect(selection.rank).toBe(OMEGA_ADAPTATION_MODE_LADDER.indexOf("adapter/sparse"));
    // Ordered rationale leads with the chosen mode + names the evidence that earned the bake.
    expect(selection.rationale[0]).toContain("adapter/sparse");
    expect(selection.rationale.join(" ")).toContain("earns a baked");
    // The cheaper rungs (incl. model-route) are rejected as too weak.
    const cheaper = selection.consideredModes.filter((m) => m.rank < selection.rank);
    expect(cheaper.length).toBe(3);
    expect(cheaper.every((m) => m.rejected)).toBe(true);
    expect(selection.consideredModes.find((m) => m.mode === "model-route")?.rejected).toBe(true);
    // Escalation guard points to the next heavier rung (distillation) and is non-empty.
    expect(selection.escalationGuard.length).toBeGreaterThan(0);
    expect(selection.escalationGuard).toContain("distillation");
  });

  it("a reasoning-pattern weakness with LOW evidence stays on the reversible model-route rung", () => {
    const selection = selectOmegaAdaptationMode(
      base({ capability: "reasoning.x", evidenceVolume: 5, isReasoningPattern: true })
    );
    expect(selection.mode).toBe("model-route");
    expect(selection.rationale.join(" ")).toContain("not enough evidence to safely bake");
    // Guard tells the operator exactly how much evidence would justify baking.
    expect(selection.escalationGuard).toContain("adapter/sparse");
    expect(selection.escalationGuard).toContain(String(OMEGA_ADAPTATION_SELECTOR_DEFAULT_BAKE_EVIDENCE));
  });

  it("high regression risk raises the bake bar: same evidence stays reversible (fail-closed)", () => {
    const evidence = OMEGA_ADAPTATION_SELECTOR_DEFAULT_BAKE_EVIDENCE + 5; // clears the LOW-risk bar
    const lowRisk = selectOmegaAdaptationMode(base({ evidenceVolume: evidence, isReasoningPattern: true, regressionRiskTier: "low" }));
    const highRisk = selectOmegaAdaptationMode(base({ evidenceVolume: evidence, isReasoningPattern: true, regressionRiskTier: "high" }));
    expect(lowRisk.mode).toBe("adapter/sparse");
    expect(highRisk.mode).toBe("model-route");
    expect(highRisk.bakeEvidenceThreshold).toBeGreaterThan(lowRisk.bakeEvidenceThreshold);
    expect(highRisk.rationale.join(" ")).toContain("regressionRiskTier=high");
  });

  it("multi-signal cluster picks the MAX required rung (smallest single mode sufficient for the whole cluster)", () => {
    const selection = selectOmegaAdaptationMode(
      base({ isKnowledgeGap: true, isToolPathError: true })
    );
    // knowledge gap -> rank 0, tool-path -> rank 1; max is tool/workflow/communication.
    expect(selection.mode).toBe("tool/workflow/communication");
    expect(selection.rank).toBe(1);
  });

  it("a cluster with no recognizable signal defaults to the cheapest reversible surface", () => {
    const selection = selectOmegaAdaptationMode(base({}));
    expect(selection.mode).toBe("memory/prompt/policy");
    expect(selection.rationale.join(" ")).toContain("no specific weakness signal");
  });

  it("accepts the wrapped input form with overridable bake threshold", () => {
    const selection = selectOmegaAdaptationMode({
      cluster: base({ evidenceVolume: 12, isReasoningPattern: true }),
      bakeEvidenceThreshold: 10
    });
    expect(selection.bakeEvidenceThreshold).toBe(10);
    expect(selection.mode).toBe("adapter/sparse");
  });

  it("is deterministic and round-trips guard/parse + summary + json", () => {
    const cluster = base({ capability: "reasoning.y", evidenceVolume: 80, isReasoningPattern: true, regressionRiskTier: "low" });
    const at = "2026-06-02T00:00:00.000Z";
    const s1 = selectOmegaAdaptationMode({ cluster, at });
    const s2 = selectOmegaAdaptationMode({ cluster, at });
    expect(s2.fingerprint).toBe(s1.fingerprint);
    expect(s2.selectionId).toBe(s1.selectionId);
    expect(isOmegaAdaptationSelection(s1)).toBe(true);
    expect(parseOmegaAdaptationSelection(s1)).toBe(s1);
    expect(summarizeOmegaAdaptationSelection(s1)).toMatchObject({ mode: "adapter/sparse", capability: "reasoning.y" });
    expect(omegaAdaptationSelectionToJson(s1)).toMatchObject({ protocol: OMEGA_ADAPTATION_SELECTOR_PROTOCOL });
  });

  it("guard rejects non-artifacts and unknown modes", () => {
    expect(isOmegaAdaptationSelection({ protocol: "nope" })).toBe(false);
    expect(isOmegaAdaptationSelection({ protocol: OMEGA_ADAPTATION_SELECTOR_PROTOCOL, fingerprint: "x", mode: "made-up" })).toBe(false);
    expect(() => parseOmegaAdaptationSelection({ protocol: "nope" })).toThrow();
  });
});
