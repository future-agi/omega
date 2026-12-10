import type { ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { BROWSER_DRIVER_TOOLS } from "./browser-driver-status.js";
import { createWorkflowStatusTool } from "./workflow-status-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function tool(name: string, readOnly = true): ToolDefinition {
  return {
    name,
    description: `${name} fixture tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnly,
      destructive: false,
      risk: readOnly ? "low" : "high",
      approval: { mode: readOnly ? "never" : "on-risk", reason: "test" },
    },
    execute: () => ({ ok: true }),
  };
}

const receipt: ChatWorkflowTurnReceipt = {
  protocol: "omega-chat-workflow-turn-receipt/v0",
  routeMode: "organism",
  source: "auto",
  classifier: {
    route: "organism",
    reason: "frontier full-stack work",
    signalCount: 4,
    signals: ["frontier", "multi-file", "tools", "society"],
    suggestedTool: "run_task_tree",
  },
  routeControl: true,
  taskTreeRoute: "auto",
  execution: {
    modelTurn: true,
    suggestedTool: "run_task_tree",
    taskTree: {
      expected: true,
      toolCalled: true,
      toolName: "run_task_tree",
      resultId: "run-1",
      ok: true,
      phase: "drive",
      stopReason: "merge_pending",
      directStepCount: 1,
      elasticStepCount: 1,
      mergePendingNodeIds: ["implement"],
      mergePendingTaskIds: ["bg-implement"],
      mergeRequestTool: "request_background_merge",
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
    },
    memberTools: [{
      family: "society",
      toolName: "file_search",
      resultId: "society-search",
      ok: true,
    }],
  },
};

describe("workflow_status tool", () => {
  it("returns route, latest workflow receipt evidence, and safe next actions without running work", () => {
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism", override: "organism", preferredOrganismTaskTreeRoute: "auto" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("task_tree_receipts"),
        tool("request_background_merge", false),
        tool("workflow_status"),
      ],
      getTaskTreeReceiptCount: () => 3,
      getLastWorkflowReceipt: () => receipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-workflow-status-tool/v0",
      capability: "workflow/route status",
      projectId: "project-alpha",
      sessionId: "session-1",
      route: {
        mode: "organism",
        override: "organism",
        preferredOrganismTaskTreeRoute: "auto",
        valid: ["elastic", "auto", "direct", "organism", "society"],
        recommended: "elastic",
        recommendedCommand: "/workflow elastic|auto|direct|organism|society",
      },
      latest: {
        available: true,
        routeMode: "organism",
        source: "auto",
        organismEvidence: {
          available: true,
          summary: "lanes full; organs full; control plane yes; society evidence yes",
          lanes: "full",
          organs: "full",
          controlPlane: true,
          societyEvidence: true,
          directEvidenceRequired: true,
          directEvidence: true,
          taskTreeComplete: false,
          fullOrganismEvidence: false,
        },
        classifier: {
          route: "organism",
          signalCount: 4,
          suggestedTool: "run_task_tree",
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          ok: true,
          directStepCount: 1,
          elasticStepCount: 1,
          mergePendingTaskIds: ["bg-implement"],
          laneMix: {
            backgroundLaneCount: 2,
            societyLaneCount: 1,
            directLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          organCoverage: {
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            fullStackOrganCoverage: true,
          },
        },
        memberTools: {
          total: 1,
          society: 1,
          elastic: 0,
          failed: 0,
        },
      },
      taskTree: {
        receiptCount: 3,
        tools: {
          run: true,
          drive: true,
          inspect: true,
          receipts: true,
          mergeReview: true,
        },
      },
      nextActions: ["Call request_background_merge with id bg-implement before finalizing."],
      safety: {
        readOnly: true,
        startsModelTurn: false,
        startsTaskTree: false,
        readsFiles: false,
      },
    });
    expect(status.description ?? "").toContain("compact organism evidence");
    expect(JSON.stringify(out)).toContain("merge review: call request_background_merge with id bg-implement");
  });

  it("blocks direct coordinator coverage claims until direct execution or completion evidence exists", () => {
    const {
      directStepCount: _directStepCount,
      mergePendingNodeIds: _mergePendingNodeIds,
      mergePendingTaskIds: _mergePendingTaskIds,
      mergeRequestTool: _mergeRequestTool,
      ...taskTree
    } = receipt.execution.taskTree;
    const directPendingReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...taskTree,
          stopReason: "drive_idle",
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => directPendingReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          directEvidenceRequired: true,
          directEvidence: false,
          fullOrganismEvidence: false,
        },
      },
      nextActions: ["Do not claim direct coordinator coverage until a direct task-tree node has executed or the task tree is complete."],
    });
  });

  it("surfaces ready fixed-society parallel team routes in latest workflow status", () => {
    const {
      mergePendingNodeIds: _mergePendingNodeIds,
      mergePendingTaskIds: _mergePendingTaskIds,
      mergeRequestTool: _mergeRequestTool,
      ...taskTree
    } = receipt.execution.taskTree;
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...taskTree,
          stopReason: "drive_idle",
          parallelTeamRoutes: [{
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
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("advance_task_tree", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => fixedTeamReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        taskTree: {
          parallelTeamRoutes: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
        },
      },
      nextActions: [
        "Call advance_task_tree with route society for integrate; fixed society will seed parallelTeams (roadmap/component workstream evidence synthesis, memory workstream evidence synthesis). Use route auto only as an explicit fixed-society compatibility escape.",
      ],
    });
  });

  it("does not ask workflow status to rerun fixed-society routes already executed", () => {
    const {
      mergePendingNodeIds: _mergePendingNodeIds,
      mergePendingTaskIds: _mergePendingTaskIds,
      mergeRequestTool: _mergeRequestTool,
      ...taskTree
    } = receipt.execution.taskTree;
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...taskTree,
          stopReason: "drive_idle",
          parallelTeamRoutes: [{
            nodeId: "integrate",
            title: "Integrate workstreams",
            parallelTeams: [
              "roadmap/component workstream evidence synthesis",
              "memory workstream evidence synthesis",
            ],
          }],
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
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("advance_task_tree", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => fixedTeamReceipt,
    });

    const out = status.execute({}, {} as never) as {
      readonly latest?: { readonly taskTree?: unknown };
      readonly nextActions?: readonly string[];
    };

    expect(out.latest).toMatchObject({
      taskTree: {
        parallelTeamRoutes: [{
          nodeId: "integrate",
        }],
        parallelTeamExecutions: [{
          nodeId: "integrate",
        }],
      },
    });
    expect(out.nextActions ?? []).not.toContain(
      "Call advance_task_tree with route society for integrate; fixed society will seed parallelTeams (roadmap/component workstream evidence synthesis, memory workstream evidence synthesis). Use route auto only as an explicit fixed-society compatibility escape.",
    );
    expect(out.nextActions).toEqual([
      "Do not claim full Omega organism completion until the task tree reports complete and merge review is clear.",
    ]);
  });

  it("surfaces dispatch_task_tree-only workflow receipts as task-tree execution", () => {
    const dispatchReceipt: ChatWorkflowTurnReceipt = {
      protocol: "omega-chat-workflow-turn-receipt/v0",
      routeMode: "organism",
      source: "classifier",
      classifier: {
        route: "organism",
        reason: "distributed organism work",
        signalCount: 3,
        signals: ["parallel/backgroundable subtasks", "society integration", "tests"],
        suggestedTool: "run_task_tree",
      },
      routeControl: false,
      execution: {
        modelTurn: true,
        taskTree: {
          expected: false,
          toolCalled: true,
          toolName: "dispatch_task_tree",
          resultId: "dispatch-1",
          ok: true,
          phase: "tree",
          dispatchStartedCount: 1,
          laneMix: {
            nodeCount: 3,
            lanes: ["researcher", "direct", "society"],
            researcherLaneCount: 1,
            coderLaneCount: 0,
            societyLaneCount: 1,
            directLaneCount: 1,
            backgroundLaneCount: 1,
            fullOrganismLaneMix: true,
          },
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: true,
            advanceToolReady: true,
            coreTools: ["run_task_tree", "drive_task_tree", "inspect_task_tree"],
            missingCoreTools: [],
            routes: {
              background: { available: true, tools: ["start_background_task"] },
              direct: { available: true, tools: ["run_task_tree_direct"] },
              elastic: { available: true, tools: ["run_task_tree_elastic"] },
              society: { available: false, tools: [] },
            },
          },
          nextActions: [
            "Use inspect_task_tree to read done/running/ready/waiting/blocked node state before claiming progress.",
            "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
          ],
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => dispatchReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        available: true,
        routeMode: "organism",
        organismEvidence: {
          available: true,
          lanes: "full",
          routes: "full",
          taskTreeComplete: false,
          fullOrganismEvidence: false,
        },
        taskTree: {
          expected: false,
          toolCalled: true,
          toolName: "dispatch_task_tree",
          phase: "tree",
          dispatchStartedCount: 1,
          nextActions: [
            "Use inspect_task_tree to read done/running/ready/waiting/blocked node state before claiming progress.",
            "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
          ],
          executionCapabilities: {
            threeLaneToolsReady: true,
            routes: {
              background: { available: true },
              direct: { available: true },
              elastic: { available: true },
              society: { available: false },
            },
          },
        },
      },
      nextActions: [
        "Use inspect_task_tree to read done/running/ready/waiting/blocked node state before claiming progress.",
        "Use drive_task_tree with this dispatch receipt, or latest:true in a later turn, to continue unblocked background and society/elastic nodes without re-planning.",
      ],
    });
  });

  it("reports task-tree readiness from the shared task-tree and distribution catalogs", () => {
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "auto" }),
      getTools: () => [
        tool("workflow_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("advance_task_tree", false),
        tool("dispatch_task_tree", false),
        tool("task_tree_receipts"),
        tool("start_background_task", false),
        tool("inspect_background_tasks"),
        tool("request_background_merge", false),
        tool("society_status"),
        tool("run_task_tree_elastic", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
        tool("run_task_tree_direct", false),
      ],
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      taskTree: {
        receiptCount: 0,
        coreReady: true,
        threeLaneToolsReady: true,
        coreTools: ["run_task_tree", "drive_task_tree", "inspect_task_tree"],
        missingCoreTools: [],
        organismEntrypoints: [
          "run_task_tree",
          "drive_task_tree",
          "advance_task_tree",
          "dispatch_task_tree",
        ],
        workflowCapabilityTools: [
          "workflow_status",
          "run_task_tree",
          "drive_task_tree",
          "inspect_task_tree",
        ],
        distributionTools: [
          "start_background_task",
          "inspect_background_tasks",
          "request_background_merge",
          "run_task_tree_direct",
          "run_task_tree_elastic",
          "run_task_tree_society",
          "delegate_to_society",
        ],
        lanes: {
          background: {
            available: true,
            tools: ["start_background_task", "inspect_background_tasks", "request_background_merge"],
          },
          society: {
            available: true,
            fixedAvailable: true,
            elasticAvailable: true,
            tools: ["society_status", "run_task_tree_elastic", "run_task_tree_society", "delegate_to_society"],
          },
          direct: {
            available: true,
            tools: ["run_task_tree_direct", "run_task_tree", "drive_task_tree", "advance_task_tree", "inspect_task_tree"],
          },
        },
        tools: {
          run: true,
          dispatch: true,
          drive: true,
          advance: true,
          inspect: true,
          receipts: true,
          mergeReview: true,
        },
      },
    });
  });

  it("warns when organism workflow evidence lacks control-plane proof", () => {
    const missingControlPlaneReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
          stopReason: "complete",
          mergePendingNodeIds: [],
          mergePendingTaskIds: [],
          organCoverage: {
            coveredNodeCount: 2,
            coveredOrgans: ["external research", "runtime organs"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 0,
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => missingControlPlaneReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          available: true,
          summary: "lanes full; organs full; control plane no; society evidence yes",
          controlPlane: false,
          fullOrganismEvidence: false,
        },
      },
      nextActions: ["Do not claim Omega organism control-plane coverage until organism_status or capability-map evidence is present."],
    });
  });

  it("surfaces connector app evidence from latest task-tree planning context", () => {
    const connectorReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
          planningContext: {
            planningIntent: "organism_entry",
            complexitySignalCount: 1,
            complexitySignals: ["memory, tool, MCP, platform, or society integration"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 256,
            environmentCapabilities: ["connector app tools"],
            environmentConnectorApps: ["gmail", "slack"],
            workstreamContract: organismEntryWorkstreamContract(),
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => connectorReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; connector apps gmail,slack",
          connectorAppEvidence: true,
          connectorApps: ["gmail", "slack"],
          taskTreeComplete: false,
          fullOrganismEvidence: false,
        },
        taskTree: {
          planningContext: {
            summary: expect.stringContaining("workstream contract:"),
            planningIntent: "organism_entry",
            complexitySignalCount: 1,
            complexitySignals: ["memory, tool, MCP, platform, or society integration"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 256,
            environmentCapabilities: ["connector app tools"],
            environmentConnectorApps: ["gmail", "slack"],
            workstreamContract: {
              protocol: "omega-chat-organism-workstream-contract/v0",
            },
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
      },
    });
  });

  it("surfaces connector app organ coverage when connector ids are absent", () => {
    const connectorOrganReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
          organCoverage: {
            coveredNodeCount: 4,
            coveredOrgans: ["external research", "runtime organs", "capability map", "connector apps"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
            connectorAppNodeCount: 1,
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => connectorOrganReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1",
          connectorAppEvidence: true,
          connectorAppNodeCount: 1,
          taskTreeComplete: false,
          fullOrganismEvidence: false,
        },
        taskTree: {
          organCoverage: {
            connectorAppNodeCount: 1,
            fullStackOrganCoverage: true,
          },
        },
      },
    });
  });

  it("surfaces approval-gated schedule_task guidance for parked task-tree continuations", () => {
    const parkedReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
          stopReason: "dispatch_background_started",
          mergePendingNodeIds: [],
          mergePendingTaskIds: [],
          continuation: {
            event: "task-tree:background:done",
            scheduleWhen: "on-event task-tree:background:done",
            prompt: "Continue the latest Omega task tree now that a background lane finished. Call drive_task_tree with latest:true, waitMs:1500, maxSteps:6, route:auto.",
            approvalRequired: true,
            driveLatest: true,
            driveRoute: "auto",
            driveWaitMs: 1500,
            driveMaxSteps: 6,
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("schedule_task", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => parkedReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      commands: {
        driveTaskTree: "drive_task_tree",
        scheduleTask: "schedule_task",
      },
      latest: {
        taskTree: {
          continuation: {
            scheduleWhen: "on-event task-tree:background:done",
            approvalRequired: true,
            driveLatest: true,
            driveRoute: "auto",
            driveWaitMs: 1500,
            driveMaxSteps: 6,
          },
        },
      },
      nextActions: [
        "Continue the existing task tree with drive_task_tree latest:true waitMs:1500 maxSteps:6 route:auto instead of re-planning.",
        "For approved autonomous continuation, call schedule_task with when=\"on-event task-tree:background:done\" and the stored continuation prompt; approval is required.",
      ],
    });
  });

  it("exposes organism_status audit evidence to autonomous workflow inspection", () => {
    const auditedReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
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
          ...receipt.execution.taskTree,
          stopReason: "complete",
          mergePendingNodeIds: [],
          mergePendingTaskIds: [],
          organCoverage: {
            coveredNodeCount: 2,
            coveredOrgans: ["external research", "runtime organs"],
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 0,
            fullStackOrganCoverage: true,
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => auditedReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          controlPlane: true,
          taskTreeComplete: true,
          fullOrganismEvidence: true,
        },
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
      },
      nextActions: ["Use the latest workflow receipt as evidence; inspect task_tree_receipts or inspect_task_tree when more detail is needed."],
    });
  });

  it("reports browser-driver readiness in the read-only workflow status path", () => {
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "auto" }),
      getTools: () => [
        tool("workflow_status"),
        ...BROWSER_DRIVER_TOOLS.map((name) => tool(name, false)),
      ],
    });

    const out = status.execute({}, {} as never) as {
      readonly drivers?: {
        readonly browser?: {
          readonly available?: boolean;
          readonly presentTools?: readonly string[];
          readonly missingTools?: readonly string[];
        };
      };
      readonly commands?: { readonly browser?: string };
      readonly safety?: { readonly startsBrowser?: boolean; readonly probesNetwork?: boolean };
    };

    expect(out.drivers?.browser).toMatchObject({
      available: true,
      presentTools: expect.arrayContaining(["browser_open", "browser_click", "browser_wait"]),
      missingTools: [],
    });
    expect(out.commands?.browser).toBe("/browser --json");
    expect(out.safety).toMatchObject({
      startsBrowser: false,
      probesNetwork: false,
    });
  });

  it("reports connector-catalog posture in the read-only workflow status path", () => {
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "auto" }),
      getTools: () => [tool("workflow_status")],
      getMcpServers: () => [
        { name: "notion-mcp", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"] },
        { name: "line-bot", command: "npx", args: ["-y", "@line/line-bot-mcp-server"] },
      ],
    });

    const out = status.execute({}, {} as never) as {
      readonly connectors?: {
        readonly configured?: number;
        readonly configuredIds?: readonly string[];
        readonly messaging?: { readonly configured?: number; readonly availableIds?: readonly string[] };
        readonly safety?: { readonly startsServers?: boolean; readonly probesNetwork?: boolean; readonly writes?: boolean };
      };
      readonly commands?: { readonly connectors?: string };
      readonly safety?: { readonly startsTaskTree?: boolean; readonly startsBackgroundTasks?: boolean };
    };

    expect(out.connectors).toMatchObject({
      configured: 2,
      configuredIds: ["line", "notion"],
      messaging: {
        configured: 1,
        availableIds: ["line"],
      },
      safety: {
        startsServers: false,
        probesNetwork: false,
        writes: false,
      },
    });
    expect(out.commands?.connectors).toBe("/connect --json");
    expect(out.safety).toMatchObject({
      startsTaskTree: false,
      startsBackgroundTasks: false,
    });
  });

  it("blocks full readiness claims when the organism_status preflight audit is incomplete", () => {
    const incompleteAuditReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status",
          ok: true,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: false,
          threeLaneToolsReady: true,
          missingStatusOrgans: ["realtime_status", "safety_status"],
          nextActions: [
            "Do not claim full Omega organism integration until these status organs are visible: realtime_status, safety_status.",
          ],
        },
        taskTree: {
          ...receipt.execution.taskTree,
          stopReason: "complete",
          mergePendingNodeIds: [],
          mergePendingTaskIds: [],
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => incompleteAuditReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          available: true,
          summary: "lanes full; organs full; control plane yes; society evidence yes; preflight audit no",
          fullOrganismEvidence: false,
        },
        organismStatus: {
          fullCapabilityVisible: false,
          statusOrgansReady: false,
          missingStatusOrgans: ["realtime_status", "safety_status"],
          nextActions: [
            "Do not claim full Omega organism integration until these status organs are visible: realtime_status, safety_status.",
          ],
        },
      },
      nextActions: [
        "Do not claim full Omega organism readiness until organism_status preflight is clean: full capability not visible; status organs not ready; missing status organs: realtime_status, safety_status; next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status, safety_status.",
      ],
    });
  });

  it("blocks full readiness claims from task-tree preflight audit evidence without a fresh organism_status result", () => {
    const taskTreeAuditReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
          stopReason: "complete",
          mergePendingNodeIds: [],
          mergePendingTaskIds: [],
          preflightAudit: {
            clean: false,
            fullCapabilityVisible: "no",
            taskTreeCoreReady: "yes",
            statusOrgansReady: "no",
            threeLaneToolsReady: "unknown",
            missingStatusOrgans: ["framework_status"],
            missingCoreTools: [],
            nextActions: [
              "Do not claim full Omega organism integration until these status organs are visible: framework_status.",
            ],
            details: ["full capability visible: no"],
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => taskTreeAuditReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; preflight audit no",
          fullOrganismEvidence: false,
        },
        taskTree: {
          preflightAudit: {
            clean: false,
            fullCapabilityVisible: "no",
            statusOrgansReady: "no",
            missingStatusOrgans: ["framework_status"],
          },
        },
      },
      nextActions: [
        "Do not claim full Omega organism readiness until organism_status preflight is clean: full capability no; task-tree yes; status organs no; three-lane unknown; missing status framework_status; clean no; next action: Do not claim full Omega organism integration until these status organs are visible: framework_status.",
      ],
    });
  });

  it("preserves settled task-tree route execution capabilities in latest workflow JSON", () => {
    const { mergeRequestTool: removedMergeRequestTool, ...settledTaskTree } = receipt.execution.taskTree;
    void removedMergeRequestTool;
    const routeCapabilityReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...settledTaskTree,
          stopReason: "complete",
          driveComplete: true,
          mergePendingNodeIds: [],
          mergePendingTaskIds: [],
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: false,
            advanceToolReady: true,
            coreTools: ["drive_task_tree", "inspect_task_tree"],
            missingCoreTools: [],
            routes: {
              background: { available: true, tools: ["advance_task_tree"] },
              direct: { available: true, tools: ["run_task_tree_direct"] },
              elastic: { available: false, tools: [] },
              society: { available: false, tools: [] },
            },
          },
        },
      },
    };
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "organism" }),
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("workflow_status"),
      ],
      getLastWorkflowReceipt: () => routeCapabilityReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latest: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; routes partial",
          routes: "partial",
          taskTreeComplete: true,
          fullOrganismEvidence: false,
        },
        taskTree: {
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: false,
            advanceToolReady: true,
            coreTools: ["drive_task_tree", "inspect_task_tree"],
            missingCoreTools: [],
            routes: {
              background: { available: true, tools: ["advance_task_tree"] },
              direct: { available: true, tools: ["run_task_tree_direct"] },
              elastic: { available: false, tools: [] },
              society: { available: false, tools: [] },
            },
          },
        },
      },
      nextActions: [
        "Do not claim full Omega organism execution until background, direct, and at least one society execution route are visible in executionCapabilities.",
      ],
    });
  });

  it("is read-only and works when no settled workflow receipt exists", () => {
    const status = createWorkflowStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getRoute: () => ({ mode: "auto" }),
      getTools: () => [tool("run_task_tree", false)],
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(status.name).toBe("workflow_status");
    expect(status.annotations).toMatchObject({
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
    expect(out).toMatchObject({
      latest: {
        available: false,
        summary: ["no settled workflow route receipt yet"],
      },
      nextActions: ["For complex/full-capability work, call run_task_tree before finalizing.", "For narrow turns, stay direct."],
    });
  });
});
