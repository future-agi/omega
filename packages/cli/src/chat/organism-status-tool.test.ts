import type { ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { BROWSER_DRIVER_TOOLS } from "./browser-driver-status.js";
import {
  CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
  type ChatRuntimeCapabilityManifest,
  type ChatRuntimeOrganManifest,
} from "./omega-runtime.js";
import { createOrganismStatusTool } from "./organism-status-tool.js";
import { organismStatusReceipt } from "./organism-status/receipts.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import {
  CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
  type ChatWorkflowTurnReceipt,
} from "./workflow-turn-receipt.js";

function tool(name: string, readOnly = true): ToolDefinition {
  return {
    name,
    description: `${name} fixture`,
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

function runtimeManifest(
  organOverrides: Partial<ChatRuntimeOrganManifest>,
  tools: readonly string[],
): ChatRuntimeCapabilityManifest {
  return {
    protocol: CHAT_RUNTIME_CAPABILITY_MANIFEST_PROTOCOL,
    organs: {
      contextManager: true,
      metacognition: true,
      curiosity: true,
      toolSkill: true,
      embodiedToolLoop: true,
      foraging: true,
      pressure: true,
      embodiment: true,
      embodiedCuriosity: true,
      contextRot: true,
      toolForgeEngine: true,
      ...organOverrides,
    },
    tools,
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: CHAT_WORKFLOW_TURN_RECEIPT_PROTOCOL,
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "frontier full-stack work",
      signalCount: 2,
      signals: ["frontier autonomous chat-system work", "memory, tool, MCP, platform, or society integration"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    taskTreeRoute: "elastic",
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
      society: {
        expected: true,
        engaged: true,
        route: "elastic",
        nodeCount: 3,
        totalAgents: 3,
        totalTools: 2,
        finalTextChars: 128,
      },
      memberTools: [
        { family: "elastic", toolName: "file_search", resultId: "member-tool-1", ok: true },
      ],
    },
  };
}

describe("organism_status tool", () => {
  it("summarizes full Omega organism integration posture without executing work", () => {
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("advance_task_tree", false),
        tool("start_background_task", false),
        tool("inspect_background_tasks"),
        tool("request_background_merge", false),
        tool("run_task_tree_elastic", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
        tool("remember", false),
        tool("recall"),
        tool("tool_search"),
        tool("forge_tool", false),
        tool("improve_tool", false),
        ...BROWSER_DRIVER_TOOLS.map((name) => tool(name, false)),
      ],
      getMcpServers: () => [
        { name: "notion", command: "npx", args: ["-y", "@notionhq/notion-mcp-server"] },
        { name: "line", command: "npx", args: ["-y", "@line/line-bot-mcp-server"] },
      ],
      getRoute: () => ({
        mode: "organism",
        override: "auto",
        societyAutoMode: true,
        societyElasticMode: false,
        preferredOrganismTaskTreeRoute: "elastic",
      }),
      getTaskTreeReceiptCount: () => 3,
      getBackgroundTasks: () => [
        { id: "bg-1", task: "inspect", status: "done" },
        { id: "bg-2", task: "implement", status: "running" },
      ],
      getLastWorkflowReceipt: () => workflowReceipt(),
      getFlags: () => ({
        setupConfigured: true,
        sharedSocietyBrain: true,
        learningEnabled: true,
        rsiEnabled: true,
        flagshipOrgans: true,
        forgeEnabled: true,
        preactionDeny: true,
        fixedSocietyMemberTools: true,
        elasticMemberTools: true,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-organism-status-tool/v0",
      capability: "full Omega organism integration status",
      organism: {
        fullCapabilityVisible: true,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        missingStatusOrgans: [],
        missingCoreTools: [],
      },
      route: {
        mode: "organism",
        override: "auto",
        teams: "Omega decides for each message whether a team works on it",
        preferredOrganismTaskTreeRoute: "elastic",
        valid: ["elastic", "auto", "direct", "organism", "society"],
        recommended: "elastic",
        recommendedCommand: "/workflow elastic|auto|direct|organism|society",
      },
      lanes: {
        background: { available: true },
        society: { available: true, fixedAvailable: true, elasticAvailable: true },
        direct: { available: true },
      },
      capabilities: {
        workflow: { available: true },
        browser: {
          available: true,
          presentTools: expect.arrayContaining(["browser_open", "browser_click", "browser_wait"]),
          missingTools: [],
        },
        connectors: {
          configured: 2,
          configuredIds: ["line", "notion"],
          messaging: {
            configured: 1,
            availableIds: ["line"],
          },
        },
        society: { available: true, sharedBrain: true },
        harness: { available: true, tools: ["harness_status"] },
        framework: {
          available: true,
          flagshipOrgans: true,
          forgeEnabled: true,
          rsiEnabled: true,
        },
      },
      tools: {
        driverTools: {
          browser: {
            present: expect.arrayContaining(["browser_open", "browser_click", "browser_wait"]),
            missing: [],
          },
        },
      },
      connectors: {
        configured: 2,
        configuredIds: ["line", "notion"],
        commands: {
          connect: "/connect --json",
          mcpList: "/mcp list --json",
        },
      },
      evidence: {
        latestWorkflowReceipt: {
          available: true,
          routeMode: "organism",
          source: "classifier",
        },
        organismEvidence: {
          available: true,
          summary: "lanes full; organs full; control plane yes; society evidence yes",
          lanes: "full",
          organs: "full",
          controlPlane: true,
          societyEvidence: true,
          directEvidenceRequired: true,
          directEvidence: true,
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
        taskTree: {
          laneMix: {
            fullOrganismLaneMix: true,
            backgroundLaneCount: 2,
            societyLaneCount: 1,
            directLaneCount: 1,
          },
          organCoverage: {
            fullStackOrganCoverage: true,
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
          },
          preflightAudit: {
            available: false,
          },
        },
        society: {
          engaged: true,
          route: "elastic",
        },
        memberTools: {
          total: 1,
          elastic: 1,
        },
        backgroundTasks: {
          total: 2,
          running: 1,
          done: 1,
        },
      },
      safety: {
        readOnly: true,
        startsTaskTree: false,
        startsSociety: false,
        startsBackgroundTasks: false,
        readsFiles: false,
      },
    });
    expect(status.description ?? "").toContain("compact organism evidence");
  });

  it("surfaces ready fixed-society parallel team routes as organism next action", () => {
    const receipt = workflowReceipt();
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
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
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("advance_task_tree", false),
        tool("start_background_task", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_elastic", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
      ],
      getMcpServers: () => [],
      getRoute: () => ({ mode: "organism" }),
      getTaskTreeReceiptCount: () => 1,
      getBackgroundTasks: () => [],
      getLastWorkflowReceipt: () => fixedTeamReceipt,
      getFlags: () => ({
        setupConfigured: true,
        sharedSocietyBrain: true,
        learningEnabled: true,
        rsiEnabled: true,
        flagshipOrgans: true,
        forgeEnabled: true,
        preactionDeny: true,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      evidence: {
        taskTree: {
          parallelTeamRoutes: {
            available: true,
            routes: [{
              nodeId: "integrate",
              parallelTeams: [
                "roadmap/component workstream evidence synthesis",
                "memory workstream evidence synthesis",
              ],
            }],
          },
        },
      },
      nextActions: [
        "Call advance_task_tree with route society for integrate; fixed society will seed parallelTeams (roadmap/component workstream evidence synthesis, memory workstream evidence synthesis). Use route auto only as an explicit fixed-society compatibility escape.",
      ],
    });
  });

  it("does not ask organism status to rerun fixed-society routes already executed", () => {
    const receipt = workflowReceipt();
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...receipt,
      execution: {
        ...receipt.execution,
        taskTree: {
          ...receipt.execution.taskTree,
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
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("advance_task_tree", false),
        tool("start_background_task", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_elastic", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
      ],
      getMcpServers: () => [],
      getRoute: () => ({ mode: "organism" }),
      getTaskTreeReceiptCount: () => 1,
      getBackgroundTasks: () => [],
      getLastWorkflowReceipt: () => fixedTeamReceipt,
      getFlags: () => ({
        setupConfigured: true,
        sharedSocietyBrain: true,
        learningEnabled: true,
        rsiEnabled: true,
        flagshipOrgans: true,
        forgeEnabled: true,
        preactionDeny: true,
      }),
    });

    const out = status.execute({}, {} as never) as {
      readonly evidence?: unknown;
      readonly nextActions?: readonly string[];
    };

    expect(out.evidence).toMatchObject({
      taskTree: {
        parallelTeamRoutes: {
          available: true,
        },
        parallelTeamExecutions: {
          available: true,
        },
      },
    });
    expect(out.nextActions ?? []).not.toContain(
      "Call advance_task_tree with route society for integrate; fixed society will seed parallelTeams (roadmap/component workstream evidence synthesis, memory workstream evidence synthesis). Use route auto only as an explicit fixed-society compatibility escape.",
    );
    expect(out.nextActions).toEqual([
      "Use organism_status for integration posture, then ground completion claims in workflow_status and task-tree receipts.",
    ]);
  });

  it("warns when settled organism evidence has partial execution routes", () => {
    const base = workflowReceipt();
    const partialRouteReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: false,
            advanceToolReady: true,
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
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("advance_task_tree", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_elastic", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getLastWorkflowReceipt: () => partialRouteReceipt,
      getFlags: () => ({}),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      evidence: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; routes partial",
          routes: "partial",
          fullOrganismEvidence: false,
        },
      },
      nextActions: [
        "Do not claim full Omega organism execution until background, direct, and at least one society execution route are visible in executionCapabilities.",
      ],
    });
  });

  it("warns when organism evidence lacks society proof", () => {
    const base = workflowReceipt();
    const noSocietyReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        modelTurn: base.execution.modelTurn,
        suggestedTool: "run_task_tree",
        taskTree: {
          ...base.execution.taskTree,
          laneMix: {
            nodeCount: 4,
            lanes: ["researcher", "coder", "direct"],
            researcherLaneCount: 1,
            coderLaneCount: 1,
            societyLaneCount: 0,
            directLaneCount: 1,
            backgroundLaneCount: 2,
            fullOrganismLaneMix: true,
          },
        },
        memberTools: [],
      },
    };
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("run_task_tree_elastic", false),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getLastWorkflowReceipt: () => noSocietyReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      evidence: {
        organismEvidence: {
          available: true,
          summary: "lanes full; organs full; control plane yes; society evidence no",
          societyEvidence: false,
          fullOrganismEvidence: false,
        },
      },
      nextActions: ["Do not claim society or elastic-society integration until society execution, elastic execution, or member-tool evidence is present."],
    });
  });

  it("does not claim full organism readiness when only fixed society is visible", () => {
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("start_background_task", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getTaskTreeReceiptCount: () => 1,
      getBackgroundTasks: () => [],
      getFlags: () => ({
        setupConfigured: true,
        sharedSocietyBrain: true,
        learningEnabled: true,
        flagshipOrgans: true,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      organism: {
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
      },
      lanes: {
        society: {
          available: true,
          fixedAvailable: true,
          elasticAvailable: false,
        },
      },
      nextActions: [
        "Elastic society route is not visible; do not claim full Omega organism integration until run_task_tree_elastic is available.",
      ],
    });
  });

  it("surfaces connector app evidence from the latest workflow planning context", () => {
    const base = workflowReceipt();
    const connectorReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getLastWorkflowReceipt: () => connectorReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      evidence: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; connector apps gmail,slack",
          connectorAppEvidence: true,
          connectorApps: ["gmail", "slack"],
          fullOrganismEvidence: true,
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
    const base = workflowReceipt();
    const connectorOrganReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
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
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getLastWorkflowReceipt: () => connectorOrganReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      evidence: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1",
          connectorAppEvidence: true,
          connectorAppNodeCount: 1,
          fullOrganismEvidence: true,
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

  it("surfaces task-tree continuation scheduling guidance from organism evidence", () => {
    const base = workflowReceipt();
    const parkedReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        ...base.execution,
        taskTree: {
          ...base.execution.taskTree,
          stopReason: "background_started",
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
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("schedule_task", false),
        tool("inspect_task_tree"),
        tool("run_task_tree_elastic", false),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getLastWorkflowReceipt: () => parkedReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      commands: {
        driveTaskTree: "drive_task_tree",
        scheduleTask: "schedule_task",
      },
      evidence: {
        taskTree: {
          continuation: {
            available: true,
            event: "task-tree:background:done",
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

  it("exposes task-tree preflight audit evidence and blocks full readiness claims", () => {
    const dirtyReceipt = workflowReceipt();
    const executionWithoutStatus = { ...dirtyReceipt.execution };
    delete (executionWithoutStatus as { organismStatus?: unknown }).organismStatus;
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("start_background_task", false),
        tool("run_task_tree_elastic", false),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getTaskTreeReceiptCount: () => 1,
      getBackgroundTasks: () => [],
      getLastWorkflowReceipt: () => ({
        ...dirtyReceipt,
        execution: {
          ...executionWithoutStatus,
          taskTree: {
            ...dirtyReceipt.execution.taskTree,
            preflightAudit: {
              clean: false,
              fullCapabilityVisible: "no",
              taskTreeCoreReady: "yes",
              statusOrgansReady: "no",
              threeLaneToolsReady: "unknown",
              missingStatusOrgans: ["framework_status"],
              missingCoreTools: [],
              details: ["full capability visible: no"],
            },
          },
        },
      }),
      getFlags: () => ({}),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      evidence: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; preflight audit no",
          fullOrganismEvidence: false,
        },
        taskTree: {
          preflightAudit: {
            available: true,
            clean: false,
            fullCapabilityVisible: "no",
            missingStatusOrgans: ["framework_status"],
          },
        },
      },
      nextActions: [
        "Do not claim full Omega organism readiness until organism_status preflight is clean: full capability no; task-tree yes; status organs no; three-lane unknown; missing status framework_status; clean no.",
      ],
    });
  });

  it("warns when latest workflow evidence has an incomplete organism_status preflight audit", () => {
    const base = workflowReceipt();
    const incompleteAuditReceipt: ChatWorkflowTurnReceipt = {
      ...base,
      execution: {
        ...base.execution,
        organismStatus: {
          toolCalled: true,
          toolName: "organism_status",
          resultId: "organism-status",
          ok: true,
          fullCapabilityVisible: false,
          taskTreeCoreReady: true,
          statusOrgansReady: false,
          threeLaneToolsReady: true,
          missingStatusOrgans: ["realtime_status"],
          nextActions: [
            "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
          ],
        },
      },
    };
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("memory_status"),
        tool("tooling_status"),
        tool("society_status"),
        tool("workflow_status"),
        tool("harness_status"),
        tool("framework_status"),
        tool("component_status"),
        tool("realtime_status"),
        tool("safety_status"),
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("run_task_tree_elastic", false),
        tool("delegate_to_society", false),
      ],
      getRoute: () => ({ mode: "organism" }),
      getLastWorkflowReceipt: () => incompleteAuditReceipt,
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      organism: {
        fullCapabilityVisible: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
      },
      evidence: {
        organismEvidence: {
          summary: "lanes full; organs full; control plane yes; society evidence yes; preflight audit no",
          fullOrganismEvidence: false,
        },
        organismStatus: {
          fullCapabilityVisible: false,
          statusOrgansReady: false,
          missingStatusOrgans: ["realtime_status"],
          nextActions: [
            "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
          ],
        },
      },
      nextActions: [
        "Do not claim full Omega organism readiness until organism_status preflight is clean: full capability not visible; status organs not ready; missing status organs: realtime_status; next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
      ],
    });
  });

  it("is honest when status organs and lane tools are missing", () => {
    const status = createOrganismStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("organism_status"),
        tool("workflow_status"),
        tool("run_task_tree", false),
      ],
      getRoute: () => ({ mode: "direct" }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(status.name).toBe("organism_status");
    expect(status.annotations).toMatchObject({
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
    expect(out).toMatchObject({
      organism: {
        fullCapabilityVisible: false,
        taskTreeCoreReady: false,
        statusOrgansReady: false,
        threeLaneToolsReady: false,
        missingCoreTools: ["drive_task_tree", "inspect_task_tree"],
      },
      evidence: {
        latestWorkflowReceipt: { available: false },
        taskTreeReceipts: { count: 0 },
      },
    });
    expect(JSON.stringify(out)).toContain("memory_status");
    expect(JSON.stringify(out)).toContain("Do not claim full Omega organism integration");
  });

  it("fails closed for partial runtime and capability tool manifests", () => {
    // improve_tool without forge_tool: no forge control is offered, so the forge reads as off.
    const tools = [
      tool("organism_status"),
      tool("workflow_status"),
      tool("memory_status"),
      tool("framework_status"),
      tool("improve_tool", false),
    ];
    const out = organismStatusReceipt({
      workspaceRoot: "/workspace",
      projectId: "project-alpha",
      sessionId: "session-1",
      model: "fixture-model",
      providerId: "fixture",
      tools,
      mcpServers: [],
      route: { mode: "organism" },
      taskTreeReceiptCount: 0,
      backgroundTasks: [],
      flags: {
        flagshipOrgans: true,
        forgeEnabled: true,
      },
      runtimeManifest: runtimeManifest({
        metacognition: false,
        embodiedCuriosity: false,
      }, tools.map((entry) => entry.name)),
    }) as Record<string, unknown>;

    expect(out).toMatchObject({
      capabilities: {
        workflow: {
          available: false,
          partial: true,
          tools: ["workflow_status"],
          missing: ["run_task_tree", "drive_task_tree", "inspect_task_tree"],
        },
        memory: {
          available: false,
          partial: true,
          tools: ["memory_status"],
          missing: ["remember", "recall"],
        },
        framework: {
          available: false,
          partial: true,
          flagshipOrgans: false,
          forgeEnabled: false,
          organs: {
            contextManager: true,
            metacognition: false,
            pressure: true,
            embodiment: true,
            embodiedCuriosity: false,
            toolForgeEngine: true,
          },
          tools: ["framework_status", "improve_tool"],
          missing: ["forge_tool"],
        },
      },
      flags: {
        flagshipOrgans: false,
        forgeEnabled: false,
      },
    });
  });

  it("reports the forge enabled with forge_tool alone: a forge that cannot repair offers no improve_tool (omega chat)", () => {
    const tools = [tool("organism_status"), tool("framework_status"), tool("forge_tool", false)];
    const out = organismStatusReceipt({
      workspaceRoot: "/workspace",
      projectId: "project-alpha",
      sessionId: "session-1",
      model: "fixture-model",
      providerId: "fixture",
      tools,
      mcpServers: [],
      route: { mode: "organism" },
      taskTreeReceiptCount: 0,
      backgroundTasks: [],
      flags: { forgeEnabled: true },
      runtimeManifest: runtimeManifest({}, tools.map((entry) => entry.name)),
    }) as Record<string, unknown>;
    expect(out).toMatchObject({
      capabilities: { framework: { forgeEnabled: true, tools: ["framework_status", "forge_tool"] } },
      flags: { forgeEnabled: true },
    });
  });
});
