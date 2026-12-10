import { describe, expect, it } from "vitest";
import {
  capabilityMapEvidenceAdditions,
  distributionWorkstreamEvidenceAdditions,
  finalSynthesisEvidenceAdditions,
  reviewEvidenceAdditions,
} from "./task-tree-evidence.js";

const ROUTE_GAP_SNAPSHOT = [
  "Available Omega capability stack for this organism turn:",
  "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
  "- background lanes: parallel researcher/coder work. Tools: start_background_task, inspect_background_tasks.",
  "- society/direct synthesis: direct coordinator, elastic fork-join, or delegated society execution. Tools: run_task_tree_direct, advance_task_tree.",
  "Latest workflow organism evidence for this organism turn:",
  "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; routes partial; full organism evidence no.",
].join("\n");

describe("task-tree evidence additions", () => {
  it("turns latest route-partial organism evidence into explicit capability and distribution repair work", () => {
    const capability = capabilityMapEvidenceAdditions({ environmentSnapshot: ROUTE_GAP_SNAPSHOT });
    const distribution = distributionWorkstreamEvidenceAdditions({ environmentSnapshot: ROUTE_GAP_SNAPSHOT });

    expect(capability.objectiveAdditions.join(" ")).toContain("Map latest workflow route-capability gap");
    expect(capability.successCriteria.join(" ")).toContain("at least one society execution route");
    expect(capability.expectedEvidence.join(" ")).toContain("execution-route capability map");
    expect(capability.reasons).toContain("route-capability gap");
    expect(distribution.objectiveAdditions.join(" ")).toContain("Resolve latest workflow route-capability gap");
    expect(distribution.successCriteria.join(" ")).toContain("at least one society execution route");
    expect(distribution.expectedEvidence.join(" ")).toContain("route-capability repair map");
    expect(distribution.reasons).toContain("distribution route-capability gap");
  });

  it("turns latest route-partial organism evidence into explicit review and final-synthesis guardrails", () => {
    const review = reviewEvidenceAdditions({ environmentSnapshot: ROUTE_GAP_SNAPSHOT });
    const final = finalSynthesisEvidenceAdditions({ environmentSnapshot: ROUTE_GAP_SNAPSHOT });

    expect(review.objectiveAdditions.join(" ")).toContain("Check latest workflow route-capability gap");
    expect(review.successCriteria.join(" ")).toContain("blocks full Omega organism execution claims");
    expect(review.expectedEvidence.join(" ")).toContain("route-capability gap finding");
    expect(review.reasons).toContain("review route-capability gap");
    expect(final.objectiveAdditions.join(" ")).toContain("Carry latest workflow route-capability gap");
    expect(final.successCriteria.join(" ")).toContain("names the route-capability gap");
    expect(final.expectedEvidence.join(" ")).toContain("route-capability gap summary");
    expect(final.reasons).toContain("final route-capability gap");
  });

  it("does not infer route gaps from legacy organism evidence without explicit route completeness", () => {
    const snapshot = ROUTE_GAP_SNAPSHOT.replace("routes partial; ", "");
    const capability = capabilityMapEvidenceAdditions({ environmentSnapshot: snapshot });
    const review = reviewEvidenceAdditions({ environmentSnapshot: snapshot });

    expect(capability.objectiveAdditions.join(" ")).not.toContain("route-capability gap");
    expect(capability.reasons).not.toContain("route-capability gap");
    expect(review.objectiveAdditions.join(" ")).not.toContain("route-capability gap");
    expect(review.reasons).not.toContain("review route-capability gap");
  });
});
