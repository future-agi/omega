import { describe, expect, it } from "vitest";
import {
  formatWorkflowOrganismEvidenceSummary,
  summarizeWorkflowOrganismEvidence,
  workflowOrganismPreflightAuditIssue,
} from "./workflow-organism-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function receipt(input: {
  readonly elasticAvailable: boolean;
  readonly societyAvailable: boolean;
}): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "full organism evidence",
      signalCount: 3,
      signals: ["full-stack", "society", "tools"],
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
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        ok: true,
        phase: "complete",
        driveComplete: true,
        directStepCount: 1,
        ...(input.elasticAvailable ? { elasticStepCount: 1 } : {}),
        ...(input.societyAvailable ? { societyStepCount: 1 } : {}),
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
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          fullStackOrganCoverage: true,
        },
        executionCapabilities: {
          taskTreeCoreReady: true,
          threeLaneToolsReady: input.elasticAvailable || input.societyAvailable,
          advanceToolReady: true,
          routes: {
            background: { available: true, tools: ["advance_task_tree"] },
            direct: { available: true, tools: ["run_task_tree_direct"] },
            elastic: { available: input.elasticAvailable, tools: input.elasticAvailable ? ["run_task_tree_elastic"] : [] },
            society: { available: input.societyAvailable, tools: input.societyAvailable ? ["run_task_tree_society"] : [] },
          },
        },
      },
      society: {
        expected: true,
        engaged: true,
        route: input.elasticAvailable ? "elastic" : "fixed",
        nodeCount: 1,
        totalAgents: 2,
        totalTools: 1,
        finalTextChars: 64,
      },
    },
  };
}

describe("workflow organism evidence summary", () => {
  it("accepts elastic society as the executable society route for full organism evidence", () => {
    const evidence = summarizeWorkflowOrganismEvidence(receipt({
      elasticAvailable: true,
      societyAvailable: false,
    }));

    expect(evidence.routes).toBe("full");
    expect(evidence.fullOrganismEvidence).toBe(true);
    expect(formatWorkflowOrganismEvidenceSummary(receipt({
      elasticAvailable: true,
      societyAvailable: false,
    }))).toBe("organism: lanes full; organs full; control plane yes; society evidence yes; routes full");
  });

  it("blocks full organism evidence when explicit execution routes lack any society route", () => {
    const evidence = summarizeWorkflowOrganismEvidence(receipt({
      elasticAvailable: false,
      societyAvailable: false,
    }));

    expect(evidence.routes).toBe("partial");
    expect(evidence.fullOrganismEvidence).toBe(false);
    expect(formatWorkflowOrganismEvidenceSummary(receipt({
      elasticAvailable: false,
      societyAvailable: false,
    }))).toBe("organism: lanes full; organs full; control plane yes; society evidence yes; routes partial");
  });

  it("treats executed fixed-society parallel teams as society evidence", () => {
    const base = receipt({
      elasticAvailable: false,
      societyAvailable: false,
    });
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        modelTurn: true,
        suggestedTool: "run_task_tree",
        ...(base.execution.organismStatus !== undefined ? { organismStatus: base.execution.organismStatus } : {}),
        taskTree: {
          ...base.execution.taskTree,
          parallelTeamExecutions: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
        },
      },
    };

    const evidence = summarizeWorkflowOrganismEvidence(fixedTeamReceipt);

    expect(evidence.societyEvidence).toBe(true);
    expect(evidence.summary).toContain("society evidence yes");
  });

  it("preserves concrete organism_status next actions in preflight issues", () => {
    const dirty: ChatWorkflowTurnReceipt = {
      ...receipt({ elasticAvailable: true, societyAvailable: false }),
      execution: {
        ...receipt({ elasticAvailable: true, societyAvailable: false }).execution,
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status",
          ok: true,
          fullCapabilityVisible: false,
          statusOrgansReady: false,
          missingStatusOrgans: ["realtime_status"],
          nextActions: [
            "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
          ],
        },
      },
    };

    expect(workflowOrganismPreflightAuditIssue(dirty)).toBe(
      "full capability not visible; status organs not ready; missing status organs: realtime_status; next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status",
    );
  });
});
