import { describe, expect, it } from "vitest";
import {
  buildWorkflowRouteReceiptInspection,
  formatWorkflowRouteReceiptInspection,
  summarizeWorkflowTurnReceipt
} from "./workflow-receipt-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function receipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "direct",
    source: "classifier",
    classifier: {
      route: "direct",
      reason: "single-step question",
      signalCount: 1,
      signals: ["qa"],
      suggestedTool: "run_task_tree"
    },
    routeControl: false,
    execution: {
      modelTurn: true,
      taskTree: {
        expected: false,
        toolCalled: false
      },
      candidateReconciliation: {
        protocol: "omega-society-candidate-reconciliation/v1",
        workerCandidates: [],
        concreteCandidates: [],
        conflictingConcreteCandidates: false,
        synthesizedDiffersFromWorkers: false,
        required: false,
      },
      candidateResolution: {
        protocol: "omega-society-candidate-resolution/v1",
        status: "unresolved",
        contract: {
          sourceRepresentation: false,
          completePeriodPanel: true,
          collectionCardinality: true,
          coherentRatioGranularity: false,
        },
        reason: "no qualifying source support",
      }
    }
  };
}

describe("workflow receipt surface", () => {
  it("says there is no receipt yet instead of silently no-oping", () => {
    const inspection = buildWorkflowRouteReceiptInspection({ selector: "last" });
    expect(inspection).toMatchObject({
      protocol: "omega-chat-workflow-route-receipt-inspection/v0",
      command: "/route",
      selector: "last",
      available: false,
      summary: ["no settled workflow route receipt yet"],
      execution: {
        modelTurn: false,
        pendingTurnQueued: false,
        affectsFutureTurns: false
      }
    });
    expect(inspection.receipt).toBeUndefined();

    const human = formatWorkflowRouteReceiptInspection({ json: false, selector: "last" });
    expect(human).toContain("route receipt: none yet");
    expect(human).toContain("/route last");
    expect(human.trim().length).toBeGreaterThan(0);
  });

  it("summarizes a settled receipt for humans and JSON", () => {
    const last = receipt();
    const inspection = buildWorkflowRouteReceiptInspection({ receipt: last, selector: "last" });
    expect(inspection.available).toBe(true);
    expect(inspection.summary).toEqual(expect.arrayContaining([
      "route: direct (classifier)",
      expect.stringContaining("classifier: direct")
    ]));
    expect(inspection.summary.some((line) => line.includes("task-tree: expected no"))).toBe(true);

    const json = JSON.parse(formatWorkflowRouteReceiptInspection({
      receipt: last,
      json: true,
      selector: "last"
    })) as { workflowRouteReceipt: { available: boolean; execution: { modelTurn: boolean } } };
    expect(json.workflowRouteReceipt.available).toBe(true);
    expect(json.workflowRouteReceipt.execution.modelTurn).toBe(false);

    const durableReceipt = buildWorkflowRouteReceiptInspection({ receipt: last, selector: "last" }).receipt;
    expect(durableReceipt?.execution.candidateReconciliation?.protocol)
      .toBe("omega-society-candidate-reconciliation/v1");
    expect(durableReceipt?.execution.candidateResolution).toEqual(last.execution.candidateResolution);

    const human = formatWorkflowRouteReceiptInspection({
      receipt: last,
      json: false,
      selector: "last"
    });
    expect(human).toContain("route receipt:");
    expect(human).toContain("route: direct (classifier)");
  });

  it("keeps summarizeWorkflowTurnReceipt honest for missing optional blocks", () => {
    const lines = summarizeWorkflowTurnReceipt(receipt());
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toMatch(/undefined/);
    expect(lines.some((line) => line.startsWith("society:"))).toBe(false);
  });
});
