import { describe, expect, it } from "vitest";
import type { JsonObject, ToolDefinition } from "@omega/core";
import type {
  ChatBackgroundMergeReceipt,
  ChatBackgroundTask,
  ChatBackgroundWorktreeArtifact,
} from "./background-tasks.js";
import {
  createTaskTreeSlashCommand,
  type TaskTreeSlashCommandInput,
} from "./task-tree-surface.js";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import type { ChatTaskTreeReceiptRecord } from "./task-tree-receipts-tool.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const ROOT_TASK = "Wire Omega chat organism capabilities.";
const CREATED_AT = "2026-06-29T00:00:00.000Z";

const nodes: readonly ChatTaskPlanNode[] = [
  {
    id: "inspect",
    title: "Inspect organism seams",
    objective: "Inspect memory, society, tool, and task distribution seams.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Seams identified."],
    expectedEvidence: ["file references"],
  },
  {
    id: "integrate",
    title: "Integrate organism",
    objective: "Integrate the task-tree evidence into chat.",
    role: "integrator",
    lane: "society",
    dependsOn: ["inspect"],
    successCriteria: ["Evidence is integrated."],
    expectedEvidence: ["task-tree receipt"],
  },
];

const organNodes: readonly ChatTaskPlanNode[] = [
  {
    id: "external-research",
    title: "Gather external research",
    objective: "Use current docs to ground the autonomous chat bridge.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["External context is captured."],
    expectedEvidence: ["web_search notes"],
  },
  {
    id: "runtime-organs",
    title: "Wire runtime organs",
    objective: "Wire realtime channels, session-continuity, and tool-forge surfaces.",
    role: "coder",
    lane: "coder",
    dependsOn: ["external-research"],
    successCriteria: ["Runtime organs are usable."],
    expectedEvidence: ["runtime organ receipt"],
  },
];

const connectorOrganNode: ChatTaskPlanNode = {
  id: "connector-apps",
  title: "Map connector app tools",
  objective: "Map connector app-tool mapping for Slack and Gmail before synthesis.",
  role: "memory_steward",
  lane: "society",
  dependsOn: ["runtime-organs"],
  successCriteria: ["Visible app-specific connector tools are mapped to the task."],
  expectedEvidence: ["connector app-tool map with canonical connector ids and visible MCP tool names"],
};

const workstreamNodes: readonly ChatTaskPlanNode[] = [
  {
    id: "roadmap-workstream",
    title: "Advance roadmap workstream",
    objective: "Advance roadmap/component evidence as its own workstream.",
    role: "coder",
    lane: "coder",
    dependsOn: [],
    successCriteria: ["Roadmap evidence is captured."],
    expectedEvidence: ["roadmap artifact"],
  },
  {
    id: "memory-workstream",
    title: "Advance memory workstream",
    objective: "Advance memory evidence as its own workstream.",
    role: "coder",
    lane: "coder",
    dependsOn: [],
    successCriteria: ["Memory evidence is captured."],
    expectedEvidence: ["memory artifact"],
  },
  {
    id: "runtime-workstream",
    title: "Advance runtime workstream",
    objective: "Advance runtime/framework/realtime evidence as its own workstream.",
    role: "coder",
    lane: "coder",
    dependsOn: [],
    successCriteria: ["Runtime evidence is captured."],
    expectedEvidence: ["runtime artifact"],
  },
  {
    // The plan's own non-integrator society node over the workstreams fans out; an integrator never
    // does (SURF-01).
    id: "review-workstreams",
    title: "Review the parallel workstreams",
    objective: "Review each finished workstream's evidence before the final Omega response.",
    role: "critic",
    lane: "society",
    dependsOn: ["roadmap-workstream", "memory-workstream", "runtime-workstream"],
    successCriteria: ["Each workstream's evidence is reviewed."],
    expectedEvidence: ["society review"],
  },
];

const mergeNodes: readonly ChatTaskPlanNode[] = [
  {
    id: "inspect",
    title: "Inspect organism seams",
    objective: "Inspect memory, society, tool, and task distribution seams.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Seams identified."],
    expectedEvidence: ["file references"],
  },
  {
    id: "implement",
    title: "Implement reusable integration",
    objective: "Implement reusable Omega chat integration components.",
    role: "coder",
    lane: "coder",
    dependsOn: ["inspect"],
    successCriteria: ["Code is implemented."],
    expectedEvidence: ["patch artifact"],
  },
  {
    id: "integrate",
    title: "Integrate workstream evidence",
    objective: "Integrate reviewed implementation evidence into the final answer.",
    role: "integrator",
    lane: "society",
    dependsOn: ["implement"],
    successCriteria: ["Evidence is integrated."],
    expectedEvidence: ["society synthesis"],
  },
];

function dispatchReceipt(planNodes: readonly ChatTaskPlanNode[] = nodes): JsonObject {
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree",
    task: ROOT_TASK,
    rationale: "Inspect, then integrate.",
    nodes: planNodes.map((node) => ({
      id: node.id,
      title: node.title,
      objective: node.objective,
      role: node.role,
      lane: node.lane,
      dependsOn: [...node.dependsOn],
      successCriteria: [...node.successCriteria],
      expectedEvidence: [...node.expectedEvidence],
    })),
  };
}

function incompletePreflightSnapshot(): string {
  return [
    "Available Omega capability stack for this organism turn:",
    "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
    "Latest organism_status preflight audit for this organism turn:",
    "- full capability visible: no.",
    "- task-tree core ready: yes.",
    "- status organs ready: no; missing: framework_status.",
    "- three-lane tools ready: unknown.",
    "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
  ].join("\n");
}

function receipt(
  id = "tasktree-1",
  planNodes: readonly ChatTaskPlanNode[] = nodes,
  extraReceipt: JsonObject = {},
): ChatTaskTreeReceiptRecord {
  const storedReceipt = {
    ...dispatchReceipt(planNodes),
    ...extraReceipt,
  };
  return {
    id,
    protocol: "omega-chat-task-tree-receipt/v0",
    tool: "dispatch_task_tree",
    createdAt: CREATED_AT,
    turn: 1,
    runId: "run-1",
    task: ROOT_TASK,
    nodeCount: planNodes.length,
    receipt: storedReceipt,
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "task-tree integration work",
      signalCount: 3,
      signals: ["task-tree", "background", "society"],
      suggestedTool: "run_task_tree",
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-task-tree",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /task-tree --json before claiming task-tree integration."],
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 4,
          lanes: ["researcher", "coder", "direct", "society"],
          researcherLaneCount: 1,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 2,
          fullOrganismLaneMix: true,
        },
      },
    },
  };
}

function doneTask(node: ChatTaskPlanNode): ChatBackgroundTask {
  const origin = originForTaskPlanNode(ROOT_TASK, node);
  return {
    id: `bg-${node.id}`,
    target: node.lane,
    task: node.objective,
    status: "done",
    startedAt: CREATED_AT,
    completedAt: CREATED_AT,
    carriedTurns: 1,
    promise: Promise.resolve(),
    result: "done",
    origin,
    artifact: {
      id: `artifact-${node.id}`,
      taskId: `bg-${node.id}`,
      agent: node.lane,
      scope: "read-only",
      task: node.objective,
      result: "done",
      createdAt: CREATED_AT,
      carriedTurns: 1,
      origin,
    },
  };
}

function reviewedTask(
  node: ChatTaskPlanNode,
  id: string,
  review: {
    readonly worktree?: ChatBackgroundWorktreeArtifact;
    readonly mergeReceipts?: readonly ChatBackgroundMergeReceipt[];
  } = {},
): ChatBackgroundTask {
  const origin = originForTaskPlanNode(ROOT_TASK, node);
  const worktree = review.worktree;
  return {
    id,
    target: node.lane,
    task: node.objective,
    status: "done",
    startedAt: CREATED_AT,
    completedAt: CREATED_AT,
    carriedTurns: 1,
    promise: Promise.resolve(),
    result: "done",
    origin,
    ...(worktree !== undefined ? { worktree } : {}),
    artifact: {
      id: `artifact-${id}`,
      taskId: id,
      agent: node.lane,
      scope: node.lane === "coder" ? "all" : "read-only",
      task: node.objective,
      result: "done",
      createdAt: CREATED_AT,
      carriedTurns: 1,
      origin,
      ...(worktree !== undefined ? { worktree } : {}),
      ...(review.mergeReceipts !== undefined ? { mergeReceipts: review.mergeReceipts } : {}),
    },
  };
}

function worktreeForTask(id: string): ChatBackgroundWorktreeArtifact {
  return {
    path: `/tmp/${id}`,
    branch: `omega/${id}`,
    baseRef: "HEAD",
    createdAt: CREATED_AT,
    status: " M packages/cli/src/chat/example.ts",
    diffStat: " packages/cli/src/chat/example.ts | 2 ++",
  };
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      },
    },
    text: () => buffer.join(""),
  };
}

function toolDef(name: string): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: { type: "object" },
    annotations: {
      readOnly: true,
      destructive: false,
      risk: "low",
      approval: { mode: "never", reason: "test" },
    },
    execute: () => ({ ok: true }),
  };
}

function createHarness(input: {
  readonly globalJson?: boolean;
  readonly receipts?: readonly ChatTaskTreeReceiptRecord[];
  readonly tasks?: readonly ChatBackgroundTask[];
  readonly tools?: readonly ToolDefinition[];
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
  readonly runTaskTree?: TaskTreeSlashCommandInput["runTaskTree"];
  readonly driveTaskTree?: TaskTreeSlashCommandInput["driveTaskTree"];
} = {}): {
  readonly out: ReturnType<typeof capture>;
  readonly waits: number[];
  readonly run: (line: string) => Promise<void>;
} {
  const out = capture();
  const waits: number[] = [];
  const command = createTaskTreeSlashCommand({
    io: { stdout: out.stdout },
    json: input.globalJson ?? false,
    getReceipts: () => input.receipts ?? [],
    getBackgroundTasks: () => input.tasks ?? [],
    ...(input.tools !== undefined ? { getTools: () => input.tools ?? [] } : {}),
    ...(input.lastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.lastWorkflowReceipt } : {}),
    ...(input.runTaskTree !== undefined ? { runTaskTree: input.runTaskTree } : {}),
    ...(input.driveTaskTree !== undefined ? { driveTaskTree: input.driveTaskTree } : {}),
    waitForRunningBackgroundTasks: async (maxMs) => {
      waits.push(maxMs);
    },
  });
  return {
    out,
    waits,
    run: async (line: string) => {
      await command.run(line, { pendingTurnInput: undefined });
    },
  };
}

describe("task-tree slash surface", () => {
  it("emits a structured missing receipt status without starting work", async () => {
    const h = createHarness({ globalJson: true });

    await h.run("/task-tree");

    const parsed = JSON.parse(h.out.text()) as { taskTree: { ok: boolean; reason: string; receiptCount: number } };
    expect(parsed.taskTree).toMatchObject({
      ok: false,
      reason: "no_task_tree_receipts",
      receiptCount: 0,
    });
    expect(h.waits).toEqual([]);
  });

  it("reports latest task-tree node progress from durable receipt plus live background evidence", async () => {
    const h = createHarness({
      receipts: [receipt()],
      tasks: [doneTask(nodes[0]!)],
    });

    await h.run("/task-tree --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        ok: boolean;
        receiptId: string;
        task: string;
        counts: { total: number; done: number; ready: number; remaining: number };
        readySocietyNodes: Array<{ id: string; state: string }>;
      };
    };
    expect(parsed.taskTree).toMatchObject({
      ok: true,
      receiptId: "tasktree-1",
      task: ROOT_TASK,
      counts: {
        total: 2,
        done: 1,
        ready: 1,
        remaining: 1,
      },
      readySocietyNodes: [{ id: "integrate", state: "ready" }],
    });
    expect(h.waits).toEqual([100]);
  });

  it("threads latest workflow receipt into /task-tree status", async () => {
    const json = createHarness({
      receipts: [receipt()],
      tasks: [doneTask(nodes[0]!)],
      lastWorkflowReceipt: workflowReceipt(),
    });

    await json.run("/task-tree --json");

    const parsed = JSON.parse(json.out.text()) as {
      taskTree: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: { available: boolean; summary: readonly string[] };
        };
      };
    };
    expect(parsed.taskTree.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /task-tree --json before claiming task-tree integration.",
      blocker: "needs setup: next action Inspect /task-tree --json before claiming task-tree integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true },
    });
    expect(parsed.taskTree.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /task-tree --json before claiming task-tree integration.",
      "lanes: background 2; society 1; direct 1; nodes 4; full mix yes",
    ]));

    const human = createHarness({
      receipts: [receipt()],
      tasks: [doneTask(nodes[0]!)],
      lastWorkflowReceipt: workflowReceipt(),
    });
    await human.run("/task-tree");
    expect(human.out.text()).toContain("workflow  needs setup: next action Inspect /task-tree --json before claiming task-tree integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("tells the operator when finished results are proposals with no files written (non-git workspace)", async () => {
    const blockedCoderTask: ChatBackgroundTask = {
      ...doneTask(organNodes[1]!),
      artifactOnly: true,
      worktreeUnavailableReason: "not_git_workspace",
    };
    const human = createHarness({
      receipts: [receipt("tasktree-1", organNodes)],
      tasks: [doneTask(organNodes[0]!), blockedCoderTask],
    });

    await human.run("/task-tree");

    const text = human.out.text();
    expect(text).toContain("note      1 result pending merge — no files written yet.");
    expect(text).toContain("git init");
    expect(text).toContain("ask directly in chat");
    expect(text).toContain("merge=1");

    const json = createHarness({
      globalJson: true,
      receipts: [receipt("tasktree-1", organNodes)],
      tasks: [doneTask(organNodes[0]!), blockedCoderTask],
    });
    await json.run("/task-tree --json");
    const parsed = JSON.parse(json.out.text()) as { taskTree: JsonObject };
    expect(parsed.taskTree).toMatchObject({
      complete: false,
      pendingMerge: 1,
      artifactOnlyPending: 1,
      worktreeUnavailableReason: "not_git_workspace",
      mergePendingNodes: [
        {
          id: "runtime-organs",
          state: "merge_pending",
          reason: "artifact_only_pending_merge",
          artifactOnly: true,
          worktreeUnavailableReason: "not_git_workspace",
        },
      ],
    });
  });

  it("threads latest workflow receipt into missing /task-tree status", async () => {
    const h = createHarness({ globalJson: true, lastWorkflowReceipt: workflowReceipt() });

    await h.run("/task-tree");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        ok: boolean;
        reason: string;
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(parsed.taskTree).toMatchObject({
      ok: false,
      reason: "no_task_tree_receipts",
      workflow: {
        summary: "needs setup: next action Inspect /task-tree --json before claiming task-tree integration.",
        last: { available: true },
      },
    });
  });

  it("includes executable route capabilities in json when slash tools are attached", async () => {
    const h = createHarness({
      receipts: [receipt()],
      tasks: [doneTask(nodes[0]!)],
      tools: [
        toolDef("inspect_task_tree"),
        toolDef("task_tree_receipts"),
        toolDef("run_task_tree"),
        toolDef("drive_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("run_task_tree_direct"),
        toolDef("start_background_task"),
        toolDef("request_background_merge"),
        toolDef("run_task_tree_elastic"),
        toolDef("run_task_tree_society"),
        toolDef("delegate_to_society"),
      ],
    });

    await h.run("/task-tree --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        executionCapabilities?: {
          taskTreeCoreReady?: boolean;
          threeLaneToolsReady?: boolean;
          routes?: {
            background?: { available?: boolean };
            direct?: { available?: boolean };
            elastic?: { available?: boolean };
            society?: { available?: boolean };
          };
        };
        nextActions?: string[];
      };
    };
    expect(parsed.taskTree.executionCapabilities).toMatchObject({
      taskTreeCoreReady: true,
      threeLaneToolsReady: true,
      routes: {
        background: { available: true },
        direct: { available: true },
        elastic: { available: true },
        society: { available: true },
      },
    });
    expect(parsed.taskTree.nextActions).toEqual(expect.arrayContaining([
      "Call advance_task_tree with route elastic or society for a ready society node.",
    ]));
  });

  it("renders fixed-society parallel team readiness for contracted workstreams", async () => {
    const h = createHarness({
      receipts: [
        receipt("workstreams", workstreamNodes, {
          planningContext: {
            planningIntent: "organism_entry",
            workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
          },
        }),
      ],
      tasks: [
        doneTask(workstreamNodes[0]!),
        doneTask(workstreamNodes[1]!),
        doneTask(workstreamNodes[2]!),
      ],
      tools: [
        toolDef("inspect_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("run_task_tree_society"),
        toolDef("delegate_to_society"),
      ],
    });

    await h.run("/task-tree");

    expect(h.out.text()).toContain("soc teams review-workstreams: roadmap/component workstream evidence synthesis");
    expect(h.out.text()).toContain("readySocietyParallelTeamRoutes[].parallelTeams");
    expect(h.out.text()).toContain("route society");
    expect(h.out.text()).toContain("route auto only as an explicit fixed-society compatibility escape");
  });

  it("renders missing society route capability in compact human status", async () => {
    const h = createHarness({
      receipts: [receipt()],
      tasks: [doneTask(nodes[0]!)],
      tools: [
        toolDef("inspect_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("run_task_tree"),
        toolDef("drive_task_tree"),
        toolDef("run_task_tree_direct"),
      ],
    });

    await h.run("/task-tree");

    expect(h.out.text()).toContain("routes    background yes; direct yes; elastic no; society no; core yes; three-lane no");
    expect(h.out.text()).toContain(
      "Ready society nodes exist, but no elastic or delegated-society execution route is visible",
    );
  });

  it("renders compact human status and allows receipt-id selection", async () => {
    const h = createHarness({
      receipts: [receipt("older"), receipt("selected")],
      tasks: [doneTask(nodes[0]!)],
    });

    await h.run("/tree --receipt-id selected");

    expect(h.out.text()).toContain("task tree: Wire Omega chat organism capabilities.");
    expect(h.out.text()).toContain("receipt   selected");
    expect(h.out.text()).toContain("ready soc integrate:ready/society");
    expect(h.out.text()).toContain("inspect   /task-tree --json | /tasks --json");
  });

  it("renders merge-pending background lane review commands in compact human status", async () => {
    const h = createHarness({
      receipts: [receipt("merge-tree", mergeNodes)],
      tasks: [
        reviewedTask(mergeNodes[0]!, "bg-inspect"),
        reviewedTask(mergeNodes[1]!, "bg-implement", {
          worktree: worktreeForTask("bg-implement"),
        }),
      ],
    });

    await h.run("/task-tree");

    expect(h.out.text()).toContain("state     running=0 ready=1 waiting=0 merge=1 blocked=0 failed=0");
    expect(h.out.text()).toContain("merge     implement:merge_pending/background -> /merge-task bg-implement");
    expect(h.out.text()).toContain("ready soc integrate:ready/society");
  });

  it("renders organ coverage in json and compact human status", async () => {
    const h = createHarness({
      receipts: [receipt("organ-tree", organNodes)],
    });

    await h.run("/task-tree --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        organCoverage?: {
          coveredNodeCount: number;
          externalResearchNodeCount: number;
          runtimeOrganNodeCount: number;
          fullStackOrganCoverage: boolean;
        };
      };
    };
    expect(parsed.taskTree.organCoverage).toMatchObject({
      coveredNodeCount: 2,
      externalResearchNodeCount: 1,
      runtimeOrganNodeCount: 1,
      fullStackOrganCoverage: true,
    });

    const human = createHarness({
      receipts: [receipt("organ-tree", organNodes)],
    });

    await human.run("/task-tree");

    expect(human.out.text()).toContain(
      "organs    external research 1; runtime organs 1; capability map 0; covered 2; full-stack organs yes",
    );
    expect(human.out.text()).toContain(
      "lanes     background 2; society 0; direct 0; nodes 2; full mix no",
    );
  });

  it("renders connector app organ coverage when present", async () => {
    const h = createHarness({
      receipts: [receipt("connector-organ-tree", [...organNodes, connectorOrganNode])],
    });

    await h.run("/task-tree --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        organCoverage?: {
          coveredNodeCount: number;
          connectorAppNodeCount?: number;
          fullStackOrganCoverage: boolean;
        };
      };
    };
    expect(parsed.taskTree.organCoverage).toMatchObject({
      coveredNodeCount: 3,
      connectorAppNodeCount: 1,
      fullStackOrganCoverage: true,
    });

    const human = createHarness({
      receipts: [receipt("connector-organ-tree", [...organNodes, connectorOrganNode])],
    });

    await human.run("/task-tree");

    expect(human.out.text()).toContain(
      "organs    external research 1; runtime organs 1; capability map 0; connector apps 1; covered 3; full-stack organs yes",
    );
  });

  it("renders preflight audit guards in json and compact human status", async () => {
    const preflightReceipt = receipt("preflight-tree", nodes, {
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignals: ["frontier autonomous chat-system work"],
        environmentSnapshot: incompletePreflightSnapshot(),
      },
    });
    const h = createHarness({ receipts: [preflightReceipt] });

    await h.run("/task-tree --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        preflightAudit?: {
          clean: boolean;
          fullCapabilityVisible: string;
          statusOrgansReady: string;
          missingStatusOrgans: string[];
        };
        nextActions?: string[];
      };
    };
    expect(parsed.taskTree.preflightAudit).toMatchObject({
      clean: false,
      fullCapabilityVisible: "no",
      statusOrgansReady: "no",
      missingStatusOrgans: ["framework_status"],
    });
    expect(JSON.stringify(parsed.taskTree.nextActions)).toContain("organism_status preflight audit is incomplete");

    const human = createHarness({ receipts: [preflightReceipt] });

    await human.run("/task-tree");

    expect(human.out.text()).toContain(
      "preflight full capability no; task-tree yes; status organs no; three-lane unknown",
    );
    expect(human.out.text()).toContain("organism_status preflight audit is incomplete");
  });

  it("renders workstream contract in json and compact human status", async () => {
    const contractReceipt = receipt("contract-tree", nodes, {
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignals: ["parallel roadmap and run status"],
        workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
      },
    });
    const h = createHarness({ receipts: [contractReceipt] });

    await h.run("/task-tree --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        workstreamContract?: {
          protocol: string;
          parallelRoadmapRun?: { roadmapNodeId?: string; runStatusNodeId?: string };
        };
      };
    };
    expect(parsed.taskTree.workstreamContract).toMatchObject({
      protocol: "omega-chat-organism-workstream-contract/v0",
      parallelRoadmapRun: {
        roadmapNodeId: "roadmap-workstream",
        runStatusNodeId: "benchmark-workstream",
      },
    });

    const human = createHarness({ receipts: [contractReceipt] });

    await human.run("/task-tree");

    expect(human.out.text()).toContain(
      "contract workstream contract: implementation-before-review roadmap-workstream+benchmark-workstream roadmap/component+memory+runtime no benchmark modules",
    );
    expect(human.out.text()).not.toContain(
      "next      workstream contract: implementation-before-review",
    );
  });

  it("drives the latest task tree through the operator bridge", async () => {
    const calls: unknown[] = [];
    const h = createHarness({
      driveTaskTree: async (request) => {
        calls.push(request);
        return {
          receipt: {
            ok: true,
            protocol: "omega-chat-task-tree-operator-drive/v0",
            mode: "operator-drive",
            command: "/task-tree drive",
            selector: { latest: true },
            route: request.route,
            tool: "drive_task_tree",
            toolAvailable: true,
            resultId: "drive-call",
            result: {
              ok: true,
              stopReason: "background_started",
              nextActions: ["Inspect new background lanes before claiming completion."],
            },
            receiptCount: 1,
            nextActions: ["Inspect new background lanes before claiming completion."],
            execution: {
              chatTurnQueued: false,
              providerCalls: true,
              usesExistingToolRuntime: true,
              mayStartBackgroundLanes: true,
              mayRunDirectNodes: false,
              mayUseSociety: true,
              mayUseElasticSociety: true,
            },
            safety: {
              commandOnly: true,
              commandsNotExecutedByShell: true,
              usesToolRuntime: true,
              directShell: false,
              directWrites: false,
              mayStartBackgroundWork: true,
              downstreamApprovalsStillApply: true,
              liveNetwork: false,
            },
          },
        };
      },
    });

    await h.run("/task-tree drive --route elastic --wait-ms 25 --max-steps 2 --max-launches 1 --json");

    expect(calls).toEqual([{
      latest: true,
      route: "elastic",
      json: true,
      waitMs: 25,
      maxSteps: 2,
      maxLaunches: 1,
    }]);
    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        protocol: string;
        command: string;
        route: string;
        toolAvailable: boolean;
        selector: { latest: boolean };
        result: { stopReason: string };
      };
    };
    expect(parsed.taskTree).toMatchObject({
      protocol: "omega-chat-task-tree-operator-drive/v0",
      command: "/task-tree drive",
      route: "elastic",
      toolAvailable: true,
      selector: { latest: true },
      result: { stopReason: "background_started" },
    });
  });

  it("defaults operator run and drive commands to elastic routing", async () => {
    const runCalls: unknown[] = [];
    const run = createHarness({
      runTaskTree: async (request) => {
        runCalls.push(request);
        return {
          receipt: {
            ok: true,
            protocol: "omega-chat-task-tree-operator-run/v0",
            mode: "operator-run",
            command: "/task-tree run",
            task: request.task,
            route: request.route,
            tool: "run_task_tree",
            toolAvailable: true,
            resultId: "run-call",
            result: { ok: true, stopReason: "dispatch_background_started" },
            persistedReceipts: ["tasktree-1"],
            receiptCount: 1,
            nextActions: ["Inspect started lanes."],
            execution: {
              chatTurnQueued: false,
              providerCalls: true,
              usesExistingToolRuntime: true,
              startsBackgroundLanes: true,
              mayUseSociety: true,
              mayUseElasticSociety: true,
            },
            safety: {
              commandOnly: true,
              commandsNotExecutedByShell: true,
              usesToolRuntime: true,
              directShell: false,
              directWrites: false,
              mayStartBackgroundWork: true,
              downstreamApprovalsStillApply: true,
              liveNetwork: false,
            },
          },
        };
      },
    });

    await run.run("/task-tree run Wire Omega default route --json");

    expect(runCalls).toEqual([{
      task: "Wire Omega default route",
      route: "elastic",
      json: true,
    }]);

    const driveCalls: unknown[] = [];
    const drive = createHarness({
      driveTaskTree: async (request) => {
        driveCalls.push(request);
        return {
          receipt: {
            ok: true,
            protocol: "omega-chat-task-tree-operator-drive/v0",
            mode: "operator-drive",
            command: "/task-tree drive",
            selector: { latest: true },
            route: request.route,
            tool: "drive_task_tree",
            toolAvailable: true,
            resultId: "drive-call",
            result: { ok: true, stopReason: "complete" },
            receiptCount: 1,
            nextActions: ["Inspect final artifacts."],
            execution: {
              chatTurnQueued: false,
              providerCalls: true,
              usesExistingToolRuntime: true,
              mayStartBackgroundLanes: true,
              mayRunDirectNodes: true,
              mayUseSociety: true,
              mayUseElasticSociety: true,
            },
            safety: {
              commandOnly: true,
              commandsNotExecutedByShell: true,
              usesToolRuntime: true,
              directShell: false,
              directWrites: false,
              mayStartBackgroundWork: true,
              downstreamApprovalsStillApply: true,
              liveNetwork: false,
            },
          },
        };
      },
    });

    await drive.run("/task-tree drive --json");

    expect(driveCalls).toEqual([{
      latest: true,
      route: "elastic",
      json: true,
    }]);
  });

  it("reports unavailable drive runtime without pretending continuation happened", async () => {
    const h = createHarness();

    await h.run("/task-tree drive tasktree-1 --json");

    const parsed = JSON.parse(h.out.text()) as {
      taskTree: {
        ok: boolean;
        toolAvailable: boolean;
        selector: { latest: boolean; receiptId?: string };
        execution: { providerCalls: boolean; usesExistingToolRuntime: boolean };
      };
    };
    expect(parsed.taskTree).toMatchObject({
      ok: false,
      toolAvailable: false,
      selector: { latest: false, receiptId: "tasktree-1" },
      execution: {
        providerCalls: false,
        usesExistingToolRuntime: false,
      },
    });
  });

  it("rejects unexpected arguments with a typed command error", async () => {
    const h = createHarness();

    await h.run("/task-tree --wat --json");

    const parsed = JSON.parse(h.out.text()) as { commandError: { token: string; reason: string } };
    expect(parsed.commandError).toMatchObject({
      token: "/task-tree",
      reason: "unexpected-arguments",
    });
  });

  it("explains route choices with elastic first when --route is missing a value", async () => {
    const h = createHarness();

    await h.run("/task-tree run --json repair parser --route");

    const parsed = JSON.parse(h.out.text()) as {
      commandError: {
        token: string;
        reason: string;
        detail: string;
      };
    };
    expect(parsed.commandError).toMatchObject({
      token: "/task-tree",
      reason: "missing-arguments",
      detail: "--route requires elastic, background, direct, society, or auto (explicit fixed-society compatibility escape)",
    });
  });
});


describe("human task-tree plan inventory (SOC-F-TREE-05)", () => {
  it("includes every completed node, dependency, recorded wave and rationale", async () => {
    const h = createHarness({
      receipts: [receipt("complete-tree", nodes, { waves: [["inspect"], ["integrate"]] })],
      tasks: nodes.map(doneTask),
    });
    await h.run("/task-tree --receipt-id complete-tree");
    const text = h.out.text();
    expect(text).toContain("nodes=2/2 done");
    expect(text).toContain("plan      2 nodes");
    expect(text).toMatch(/node\s+inspect.*lane=researcher.*state=done.*after=none.*Inspect organism seams/);
    expect(text).toMatch(/node\s+integrate.*lane=society.*state=done.*after=inspect.*Integrate organism/);
    expect(text).toContain("rationale Inspect, then integrate.");
    expect(text).toContain("waves     inspect -> integrate");
  });

  it("does not truncate inventories after four nodes or invent an absent rationale", async () => {
    const many = Array.from({ length: 6 }, (_, i): ChatTaskPlanNode => ({
      ...nodes[0]!, id: `step-${i}`, title: `Step ${i}`, dependsOn: i > 0 ? [`step-${i - 1}`] : [],
    }));
    const h = createHarness({ receipts: [receipt("six-nodes", many, { rationale: null })], tasks: many.map(doneTask) });
    await h.run("/task-tree");
    expect(h.out.text()).toContain("plan      6 nodes");
    expect(h.out.text()).toMatch(/node\s+step-5.*state=done.*after=step-4.*Step 5/);
    expect(h.out.text()).not.toContain("rationale");
  });
});
