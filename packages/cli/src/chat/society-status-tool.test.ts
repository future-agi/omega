import type { ToolDefinition } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createNullBrain } from "../society/brain.js";
import { createSocietyStatusTool } from "./society-status-tool.js";
import { createSocietyLaneTree, createSocietyLaneTreeHooks } from "./society-lane-tree.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function tool(name: string, readOnly = true): ToolDefinition {
  return {
    name,
    description: `${name} fixture tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnly,
      risk: readOnly ? "low" : "high",
      destructive: false,
      approval: { mode: readOnly ? "never" : "on-risk", reason: "test" },
    },
    execute: () => ({ ok: true }),
  };
}

const latestWorkflowReceipt: ChatWorkflowTurnReceipt = {
  protocol: "omega-chat-workflow-turn-receipt/v0",
  routeMode: "organism",
  source: "auto",
  classifier: {
    route: "organism",
    reason: "frontier work",
    signalCount: 3,
    signals: ["frontier", "multi-file", "society"],
    suggestedTool: "run_task_tree",
  },
  routeControl: true,
  taskTreeRoute: "elastic",
  execution: {
    modelTurn: true,
    suggestedTool: "run_task_tree",
    taskTree: {
      expected: true,
      toolCalled: true,
      toolName: "run_task_tree",
      resultId: "tt-1",
      ok: true,
      phase: "drive",
      stopReason: "drive_background_started",
      driveStepCount: 3,
      directStepCount: 1,
      elasticStepCount: 1,
      societyStepCount: 1,
      driveComplete: false,
      laneMix: {
        nodeCount: 3,
        lanes: ["researcher", "society", "direct"],
        researcherLaneCount: 1,
        coderLaneCount: 0,
        societyLaneCount: 1,
        directLaneCount: 1,
        backgroundLaneCount: 1,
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
        complexitySignalCount: 1,
        complexitySignals: ["frontier"],
        environmentSnapshotPresent: true,
        environmentSnapshotChars: 128,
        environmentCapabilities: ["society/direct synthesis"],
        environmentConnectorApps: ["gmail"],
        workstreamContract: organismEntryWorkstreamContract(),
      },
    },
    society: {
      expected: true,
      engaged: true,
      route: "elastic",
      nodeCount: 2,
      totalAgents: 3,
      totalTools: 2,
      finalTextChars: 256,
    },
    memberTools: [{
      family: "elastic",
      toolName: "file_search",
      resultId: "elastic-search",
      ok: true,
    }],
  },
};

describe("society_status tool", () => {
  it("returns society, elastic, task-distribution, brain, and workflow posture without launching work", () => {
    const tools = [
      tool("run_task_tree", false),
      tool("dispatch_task_tree", false),
      tool("drive_task_tree", false),
      tool("advance_task_tree", false),
      tool("run_task_tree_direct", false),
      tool("run_task_tree_society", false),
      tool("run_task_tree_elastic", false),
      tool("start_background_task", false),
      tool("inspect_background_tasks"),
      tool("request_background_merge", false),
      tool("task_tree_receipts"),
      tool("schedule_task", false),
      tool("society_status"),
    ];
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => tools,
      getSubagents: () => [
        { id: "researcher", name: "Researcher", scope: "read-only" },
        { id: "coder", name: "Coder", scope: "all" },
      ],
      getBrain: () => createNullBrain("test"),
      getRouting: () => ({
        mode: "elastic",
        societyModeOn: true,
        societyAutoMode: false,
        societyElasticMode: true,
        preferredOrganismTaskTreeRoute: "elastic",
      }),
      getBackgroundTasks: () => [
        { id: "bg-1", task: "inspect", target: "researcher", status: "running" },
        { id: "bg-2", task: "patch", target: "coder", status: "done" },
      ],
      getTaskTreeReceiptCount: () => 2,
      getLastWorkflowReceipt: () => latestWorkflowReceipt,
      getFlags: () => ({
        fixedSocietyMemberTools: true,
        elasticMemberTools: true,
        taskTreeLiveSocietyTree: true,
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      protocol: "omega-chat-society-status-tool/v0",
      capability: "society/task-distribution status",
      projectId: "project-alpha",
      sessionId: "session-1",
      model: {
        id: "fixture-model",
        providerId: "fixture",
      },
      routing: {
        mode: "elastic",
        teams: expect.stringContaining("a team for questions and research that can be split, more agents for more parts"),
        preferredOrganismTaskTreeRoute: "elastic",
        overrides: ["elastic", "auto", "direct", "organism", "society"],
        recommended: "elastic",
        recommendedCommand: "/workflow elastic|auto|direct|organism|society",
        guidance: expect.stringContaining("Use elastic as the recommended adaptive team route"),
      },
      subagents: {
        kinds: 2,
        readOnly: 1,
        allTools: 1,
      },
      societies: {
        fixed: {
          available: true,
          tools: ["run_task_tree_society"],
          memberToolAccess: true,
        },
        elastic: {
          available: true,
          tools: ["run_task_tree_elastic", "advance_task_tree", "drive_task_tree", "run_task_tree"],
          memberToolAccess: true,
        },
        liveTree: {
          taskTreeSociety: true,
        },
      },
      taskDistribution: {
        available: true,
        oneCallRun: true,
        durableReceipts: true,
        receiptCount: 2,
        lanes: {
          background: true,
          society: true,
          direct: true,
        },
        threeLaneBreakdown: true,
        tools: {
          direct: true,
        },
      },
      background: {
        total: 2,
        counts: {
          running: 1,
          done: 1,
        },
      },
      brain: {
        available: true,
        shared: false,
        dir: "(none)",
        recall: true,
        contribute: true,
      },
      latestWorkflow: {
        present: true,
        routeMode: "organism",
        organismEvidence: {
          lanes: "full",
          organs: "full",
          routes: "full",
          societyEvidence: true,
          directEvidence: true,
          taskTreeComplete: false,
          fullOrganismEvidence: false,
        },
        taskTree: {
          expected: true,
          toolCalled: true,
          toolName: "run_task_tree",
          ok: true,
          phase: "drive",
          stopReason: "drive_background_started",
          driveStepCount: 3,
          directStepCount: 1,
          elasticStepCount: 1,
          societyStepCount: 1,
          driveComplete: false,
          organCoverage: {
            fullStackOrganCoverage: true,
            externalResearchNodeCount: 1,
            runtimeOrganNodeCount: 1,
            capabilityMapNodeCount: 1,
          },
          executionCapabilities: {
            taskTreeCoreReady: true,
            threeLaneToolsReady: true,
            routes: {
              background: { available: true },
              direct: { available: true },
              elastic: { available: true },
              society: { available: false },
            },
          },
          planningContext: {
            summary: expect.stringContaining("workstream contract:"),
            planningIntent: "organism_entry",
            complexitySignalCount: 1,
            complexitySignals: ["frontier"],
            environmentSnapshotPresent: true,
            environmentSnapshotChars: 128,
            environmentCapabilities: ["society/direct synthesis"],
            environmentConnectorApps: ["gmail"],
            workstreamContractSummary: expect.stringContaining("roadmap-workstream+benchmark-workstream"),
          },
        },
        society: {
          present: true,
          expected: true,
          engaged: true,
          route: "elastic",
          nodeCount: 2,
          totalAgents: 3,
          totalTools: 2,
        },
        memberTools: {
          total: 1,
          elastic: 1,
          society: 0,
          failed: 0,
        },
        societyExecution: {
          workflowSignals: expect.arrayContaining([
            "society",
            "elastic",
            "elastic society",
            "elastic:file_search",
          ]),
          societyEngaged: true,
          societyRoute: "elastic",
          taskTreeSocietyStepCount: 1,
          taskTreeElasticStepCount: 1,
          taskTreeDirectStepCount: 1,
          memberTools: {
            total: 1,
            elastic: 1,
            society: 0,
            failed: 0,
          },
          contentIncluded: false,
        },
      },
      nextActions: [
        "Do not claim full Omega society/task-distribution completion until the task tree reports complete and merge review is clear.",
      ],
      commands: {
        taskTree: ["run_task_tree", "run_task_tree_direct", "drive_task_tree", "advance_task_tree", "inspect_task_tree", "task_tree_receipts"],
      },
      safety: {
        readOnly: true,
        launchesAgents: false,
        startsBackgroundTasks: false,
        startsSociety: false,
        readsBrain: false,
        writesBrain: false,
      },
    });
  });

  it("surfaces fixed-society parallel team routes from the latest workflow", () => {
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...latestWorkflowReceipt,
      execution: {
        ...latestWorkflowReceipt.execution,
        taskTree: {
          ...latestWorkflowReceipt.execution.taskTree,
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
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("run_task_tree", false),
        tool("dispatch_task_tree", false),
        tool("drive_task_tree", false),
        tool("advance_task_tree", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
        tool("run_task_tree_elastic", false),
        tool("start_background_task", false),
        tool("society_status"),
      ],
      getSubagents: () => [],
      getRouting: () => ({ mode: "organism" }),
      getBackgroundTasks: () => [],
      getTaskTreeReceiptCount: () => 1,
      getLastWorkflowReceipt: () => fixedTeamReceipt,
      getFlags: () => ({}),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latestWorkflow: {
        societyExecution: {
          parallelTeamRouteCount: 1,
          parallelTeamRoutes: [{
            nodeId: "integrate",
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

  it("does not ask society status to rerun fixed-society routes already executed", () => {
    const fixedTeamReceipt: ChatWorkflowTurnReceipt = {
      ...latestWorkflowReceipt,
      execution: {
        ...latestWorkflowReceipt.execution,
        taskTree: {
          ...latestWorkflowReceipt.execution.taskTree,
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
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("run_task_tree", false),
        tool("dispatch_task_tree", false),
        tool("drive_task_tree", false),
        tool("advance_task_tree", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_society", false),
        tool("delegate_to_society", false),
        tool("run_task_tree_elastic", false),
        tool("start_background_task", false),
        tool("society_status"),
      ],
      getSubagents: () => [],
      getRouting: () => ({ mode: "organism" }),
      getBackgroundTasks: () => [],
      getTaskTreeReceiptCount: () => 1,
      getLastWorkflowReceipt: () => fixedTeamReceipt,
      getFlags: () => ({}),
    });

    const out = status.execute({}, {} as never) as {
      readonly latestWorkflow?: unknown;
      readonly nextActions?: readonly string[];
    };

    expect(out.latestWorkflow).toMatchObject({
      societyExecution: {
        parallelTeamRouteCount: 1,
        parallelTeamExecutionCount: 1,
      },
    });
    expect(out.nextActions ?? []).not.toContain(
      "Call advance_task_tree with route society for integrate; fixed society will seed parallelTeams (roadmap/component workstream evidence synthesis, memory workstream evidence synthesis). Use route auto only as an explicit fixed-society compatibility escape.",
    );
    expect(out.nextActions).toEqual([
      "Do not claim full Omega society/task-distribution completion until the task tree reports complete and merge review is clear.",
    ]);
  });

  it("does not claim a three-lane breakdown when society execution is unavailable", () => {
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("start_background_task", false),
        tool("inspect_background_tasks"),
        tool("run_task_tree_direct", false),
        tool("drive_task_tree", false),
        tool("society_status"),
      ],
      getSubagents: () => [],
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      taskDistribution: {
        lanes: {
          background: true,
          society: false,
          direct: true,
        },
        threeLaneBreakdown: false,
      },
      societies: {
        fixed: { available: false },
        elastic: { available: false },
      },
      nextActions: [
        "Three-lane task distribution is incomplete (missing society); do not claim background/society/direct execution until those lane tools are visible.",
        "Attach run_task_tree_elastic or run_task_tree_society/delegate_to_society before claiming society execution.",
      ],
    });
  });

  it("does not count the one-call runner alone as explicit society-lane availability", () => {
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
      ],
      getSubagents: () => [],
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      societies: {
        fixed: { available: false },
        elastic: { available: false },
      },
      taskDistribution: {
        available: true,
        oneCallRun: true,
        lanes: {
          background: true,
          society: false,
          direct: true,
        },
        threeLaneBreakdown: false,
      },
      nextActions: [
        "Three-lane task distribution is incomplete (missing society); do not claim background/society/direct execution until those lane tools are visible.",
        "Attach run_task_tree_elastic or run_task_tree_society/delegate_to_society before claiming society execution.",
      ],
    });
  });

  it("warns when latest workflow route capabilities cannot execute a society route", () => {
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [
        tool("run_task_tree", false),
        tool("drive_task_tree", false),
        tool("inspect_task_tree"),
        tool("advance_task_tree", false),
        tool("run_task_tree_direct", false),
        tool("run_task_tree_society", false),
        tool("start_background_task", false),
        tool("request_background_merge", false),
      ],
      getSubagents: () => [],
      getLastWorkflowReceipt: () => ({
        ...latestWorkflowReceipt,
        execution: {
          ...latestWorkflowReceipt.execution,
          taskTree: {
            ...latestWorkflowReceipt.execution.taskTree,
            executionCapabilities: {
              taskTreeCoreReady: true,
              threeLaneToolsReady: true,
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
      }),
    });

    const out = status.execute({}, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      latestWorkflow: {
        organismEvidence: {
          routes: "partial",
        },
      },
      nextActions: [
        "Do not claim full Omega society/task-distribution execution until executionCapabilities show background, direct, and an elastic or delegated society route.",
      ],
    });
  });

  it("is a read-only passive status tool", () => {
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [],
      getSubagents: () => [],
    });

    expect(status.name).toBe("society_status");
    expect(status.annotations).toMatchObject({
      readOnly: true,
      destructive: false,
      idempotent: true,
      openWorld: false,
      risk: "low",
      approval: { mode: "never" },
    });
  });

  it("reports local society lanes as counts plus parent-child rows, with no resume affordance", () => {
    const laneTree = createSocietyLaneTree();
    const hooks = createSocietyLaneTreeHooks(laneTree);
    hooks.beforeNode({ runId: "r", nodeId: "n1", goal: "ship the thing", depth: 0 });
    hooks.beforeMemberTask({
      runId: "r", nodeId: "n1", taskId: "t1", subtaskId: "s1", objective: "research", assignee: "researcher", depth: 0,
    });
    // A lane still open when the process tears down is stale — and a society member cannot be resumed.
    laneTree.markStaleForExit();

    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [],
      getSubagents: () => [],
      getSocietyLanes: () => laneTree,
    });
    const receipt = status.execute({}, {} as never) as unknown as {
      lanes: {
        total: number; stale: number; nodes: number; members: number; resumable: boolean;
        rows: readonly { kind: string; indent: number; status: string; assignee?: string }[];
      };
    };

    expect(receipt.lanes).toMatchObject({ total: 2, stale: 2, nodes: 1, members: 1, resumable: false });
    expect(receipt.lanes.rows).toHaveLength(2);
    expect(receipt.lanes.rows[0]).toMatchObject({ kind: "node", indent: 0, status: "stale" });
    expect(receipt.lanes.rows[1]).toMatchObject({ kind: "member", indent: 1, assignee: "researcher" });
    // Nothing in the receipt invites a resume, unlike a background task row.
    expect(JSON.stringify(receipt.lanes)).not.toMatch(/resume-task/i);
  });

  it("omits the lanes block entirely when no lane tree is wired", () => {
    const status = createSocietyStatusTool({
      workspaceRoot: "/workspace",
      getProjectId: () => "project-alpha",
      getSessionId: () => "session-1",
      getModel: () => "fixture-model",
      getProviderId: () => "fixture",
      getTools: () => [],
      getSubagents: () => [],
    });
    expect(status.execute({}, {} as never)).not.toHaveProperty("lanes");
  });
});
