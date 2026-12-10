import { describe, expect, it } from "vitest";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import {
  latestWorkflowStatusBase,
  workflowReceiptSignals,
} from "./workflow-status-evidence.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function receipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "status evidence",
      signalCount: 2,
      signals: ["memory integration", "tool platform evidence"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status",
        ok: true,
        fullCapabilityVisible: true,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: [
          "Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts.",
        ],
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        ok: true,
        phase: "drive",
        stopReason: "complete",
        dispatchStartedCount: 2,
        driveStepCount: 3,
        directStepCount: 1,
        elasticStepCount: 1,
        societyStepCount: 1,
        driveComplete: true,
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "society", "direct"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true,
        },
        organCoverage: {
          coveredNodeCount: 4,
          coveredOrgans: ["external research", "runtime organs", "capability map", "connector apps"],
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          connectorAppNodeCount: 1,
          fullStackOrganCoverage: true,
        },
        executionCapabilities: {
          taskTreeCoreReady: true,
          threeLaneToolsReady: true,
          advanceToolReady: true,
          routes: {
            background: { available: true, tools: ["advance_task_tree"] },
            direct: { available: true, tools: ["run_task_tree_direct"] },
            elastic: { available: true, tools: ["run_task_tree_elastic"] },
            society: { available: false, tools: [] },
          },
        },
        planningContext: {
          planningIntent: "organism_entry",
          complexitySignalCount: 2,
          complexitySignals: ["memory integration", "safety gate"],
          environmentSnapshotPresent: true,
          environmentSnapshotChars: 123,
          environmentCapabilities: ["memory", "tool discovery and mcp/platform"],
          environmentConnectorApps: ["gmail"],
          workstreamContract: organismEntryWorkstreamContract(),
        },
        continuation: {
          event: "task-tree:background:done",
          scheduleWhen: "on-event task-tree:background:done",
          prompt: "Continue the latest Omega task tree.",
          approvalRequired: true,
          driveLatest: true,
          driveRoute: "auto",
          driveWaitMs: 1000,
          driveMaxSteps: 3,
        },
        nextActions: [
          "Inspect launched background lanes with their inspectCommand before using their results.",
        ],
      },
      society: {
        expected: true,
        engaged: true,
        route: "elastic",
        nodeCount: 2,
        totalAgents: 3,
        totalTools: 4,
        finalTextChars: 128,
      },
      memberTools: [
        {
          family: "elastic",
          toolName: "file_search",
          resultId: "elastic-search",
          ok: true,
        },
      ],
    },
  };
}

describe("workflow status evidence helpers", () => {
  it("returns an absent marker when no workflow receipt exists", () => {
    expect(latestWorkflowStatusBase(undefined)).toEqual({ present: false });
  });

  it("builds the shared latest-workflow base receipt without content bodies", () => {
    expect(latestWorkflowStatusBase(receipt())).toMatchObject({
      present: true,
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        signalCount: 2,
        signals: ["memory integration", "tool platform evidence"],
        suggestedTool: "run_task_tree",
      },
      organismEvidence: {
        lanes: "full",
        organs: "full",
        routes: "full",
        controlPlane: true,
        societyEvidence: true,
        directEvidenceRequired: true,
        directEvidence: true,
        taskTreeComplete: true,
        connectorAppEvidence: true,
        connectorApps: ["gmail"],
        connectorAppNodeCount: 1,
        fullOrganismEvidence: true,
      },
      organismStatus: {
        ok: true,
        fullCapabilityVisible: true,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: [
          "Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts.",
        ],
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        ok: true,
        phase: "drive",
        stopReason: "complete",
        dispatchStartedCount: 2,
        driveStepCount: 3,
        directStepCount: 1,
        elasticStepCount: 1,
        societyStepCount: 1,
        driveComplete: true,
        laneMix: {
          available: true,
          backgroundLaneCount: 2,
          societyLaneCount: 1,
          directLaneCount: 1,
          fullOrganismLaneMix: true,
        },
        organCoverage: {
          available: true,
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          connectorAppNodeCount: 1,
          fullStackOrganCoverage: true,
        },
        executionCapabilities: {
          taskTreeCoreReady: true,
          threeLaneToolsReady: true,
          advanceToolReady: true,
          routes: {
            background: { available: true, tools: ["advance_task_tree"] },
            direct: { available: true, tools: ["run_task_tree_direct"] },
            elastic: { available: true, tools: ["run_task_tree_elastic"] },
            society: { available: false, tools: [] },
          },
        },
        nextActions: [
          "Inspect launched background lanes with their inspectCommand before using their results.",
        ],
        planningContext: {
          summary: expect.stringContaining("workstream contract:"),
          planningIntent: "organism_entry",
          complexitySignals: ["memory integration", "safety gate"],
          environmentCapabilities: ["memory", "tool discovery and mcp/platform"],
          environmentConnectorApps: ["gmail"],
        },
        continuation: {
          available: true,
          event: "task-tree:background:done",
          scheduleWhen: "on-event task-tree:background:done",
          approvalRequired: true,
          driveLatest: true,
          driveRoute: "auto",
          driveWaitMs: 1000,
          driveMaxSteps: 3,
        },
      },
      society: {
        present: true,
        expected: true,
        engaged: true,
        route: "elastic",
        nodeCount: 2,
        totalAgents: 3,
        totalTools: 4,
      },
      memberTools: {
        total: 1,
        elastic: 1,
        society: 0,
        failed: 0,
      },
    });
  });

  it("deduplicates domain workflow signals from classifier, planning context, capabilities, and extras", () => {
    expect(workflowReceiptSignals(receipt(), /memory|gmail/iu, ["gmail", "memory"])).toEqual([
      "memory integration",
      "memory",
      "gmail",
    ]);
  });

  it("includes content-free execution signals from lanes, routes, organs, society, and member tools", () => {
    expect(workflowReceiptSignals(
      receipt(),
      /run_task_tree|advance_task_tree|organism_status|continuation|direct lane|runtime organs|connector apps|elastic|file_search/iu,
    )).toEqual(expect.arrayContaining([
      "run_task_tree",
      "organism_status",
      "continuation",
      "direct lane",
      "runtime organs",
      "connector apps",
      "advance_task_tree",
      "run_task_tree_elastic",
      "elastic",
      "elastic society",
      "elastic:file_search",
      "file_search",
    ]));
  });
});
