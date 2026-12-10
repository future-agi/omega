import { describe, expect, it } from "vitest";
import type { JsonObject, ToolDefinition } from "@omega/core";
import type {
  ChatBackgroundMergeReceipt,
  ChatBackgroundTask,
  ChatBackgroundWorktreeArtifact,
} from "./background-tasks.js";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
  createTaskTreeStatusTool,
} from "./task-tree-status-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";

const ROOT_TASK = "Wire organism modules into autonomous chat.";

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

const nodes: readonly ChatTaskPlanNode[] = [
  {
    id: "inspect",
    title: "Inspect organs",
    objective: "Inspect memory, society, and tool surfaces.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Reusable seams are identified."],
    expectedEvidence: ["file references"],
  },
  {
    id: "implement",
    title: "Implement bridge",
    objective: "Implement the integration bridge.",
    role: "coder",
    lane: "coder",
    dependsOn: ["inspect"],
    successCriteria: ["Bridge is wired."],
    expectedEvidence: ["tests and diff"],
  },
  {
    id: "integrate",
    title: "Integrate artifacts",
    objective: "Integrate completed lane evidence into the chat turn.",
    role: "integrator",
    lane: "society",
    dependsOn: ["implement"],
    successCriteria: ["Integrated result is grounded in receipts."],
    expectedEvidence: ["society artifact"],
  },
];

const organNodes: readonly ChatTaskPlanNode[] = [
  {
    id: "external-research",
    title: "Gather external context",
    objective: "Check current docs for the autonomous chat bridge.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["External research is captured."],
    expectedEvidence: ["web_search notes"],
  },
  {
    id: "runtime-organs",
    title: "Inspect runtime organs",
    objective: "Inspect realtime, session-continuity, and tool-forge surfaces.",
    role: "coder",
    lane: "coder",
    dependsOn: ["external-research"],
    successCriteria: ["Runtime organs are wired."],
    expectedEvidence: ["runtime organ receipt"],
  },
  {
    id: "capabilities",
    title: "Map capability stack",
    objective: "Map memory_steward and society capabilities.",
    role: "memory_steward",
    lane: "society",
    dependsOn: ["runtime-organs"],
    successCriteria: ["Capability map is complete."],
    expectedEvidence: ["capability map receipt"],
  },
];

const connectorOrganNode: ChatTaskPlanNode = {
  id: "connector-apps",
  title: "Map connector app tools",
  objective: "Map connector app-tool mapping for Slack and Gmail before synthesis.",
  role: "memory_steward",
  lane: "society",
  dependsOn: ["capabilities"],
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

function dispatchForNodes(planNodes: readonly ChatTaskPlanNode[]): JsonObject {
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree",
    task: ROOT_TASK,
    rationale: "Inspect, implement, then integrate.",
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

const dispatchReceipt: JsonObject = dispatchForNodes(nodes);

const incompletePreflightSnapshot = [
  "Available Omega capability stack for this organism turn:",
  "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
  "Latest organism_status preflight audit for this organism turn:",
  "- full capability visible: no.",
  "- task-tree core ready: yes.",
  "- status organs ready: no; missing: realtime_status.",
  "- three-lane tools ready: unknown.",
  "- organism_status next actions: Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
  "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
].join("\n");

const preflightDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["frontier autonomous chat-system work"],
    environmentSnapshot: incompletePreflightSnapshot,
    workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
  },
};

function taskForNode(
  node: ChatTaskPlanNode,
  status: ChatBackgroundTask["status"],
  result: string,
  id = `bg-${node.id}`,
  review?: {
    readonly worktree?: ChatBackgroundWorktreeArtifact;
    readonly mergeReceipts?: readonly ChatBackgroundMergeReceipt[];
  },
): ChatBackgroundTask {
  const origin = originForTaskPlanNode(ROOT_TASK, node);
  const worktree = review?.worktree;
  return {
    id,
    target: node.lane,
    task: node.objective,
    status,
    startedAt: "2026-06-29T00:00:00.000Z",
    carriedTurns: 1,
    promise: Promise.resolve(),
    result,
    origin,
    ...(worktree !== undefined ? { worktree } : {}),
    ...(status === "done" ? { completedAt: "2026-06-29T00:00:01.000Z" } : {}),
    ...(status === "done" ? {
      artifact: {
        id: `artifact-${id}`,
        taskId: id,
        agent: node.lane,
        scope: node.lane === "coder" ? "all" : "read-only",
        task: node.objective,
        result,
        createdAt: "2026-06-29T00:00:01.000Z",
        carriedTurns: 1,
        origin,
        ...(worktree !== undefined ? { worktree } : {}),
        ...(review?.mergeReceipts !== undefined ? { mergeReceipts: review.mergeReceipts } : {}),
      },
    } : {}),
  };
}

function worktreeForTask(id: string): ChatBackgroundWorktreeArtifact {
  return {
    path: `/tmp/${id}`,
    branch: `omega/${id}`,
    baseRef: "HEAD",
    createdAt: "2026-06-29T00:00:00.000Z",
    status: " M packages/cli/src/chat/example.ts",
    diffStat: " packages/cli/src/chat/example.ts | 2 ++",
  };
}

function mergeReceiptForTask(id: string): ChatBackgroundMergeReceipt {
  return {
    id: `merge-${id}-7`,
    artifactId: `artifact-${id}`,
    taskId: id,
    mergedAt: "2026-06-29T00:00:02.000Z",
    turn: 7,
    status: "applied",
    edits: [
      {
        path: "packages/cli/src/chat/example.ts",
        action: "modified",
        removedLines: 1,
        addedLines: 2,
      },
    ],
  };
}

describe("inspect_task_tree tool", () => {
  it("describes organ coverage in its model-facing tool contract", () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [],
    });

    expect(tool.description ?? "").toContain("organCoverage");
    expect(tool.description ?? "").toContain("laneMix");
    expect(tool.description ?? "").toContain("preflightAudit");
    expect(tool.description ?? "").toContain("executionCapabilities");
    expect(tool.description ?? "").toContain("readySocietyParallelTeamRoutes");
    expect(tool.description ?? "").toContain("background/society/direct");
    expect(tool.description ?? "").toContain("background/direct/elastic/society");
    expect(tool.description ?? "").toContain("external research/runtime organs/capability map/connector apps");
  });

  it("reports ready, waiting, and completed nodes from live task-tree evidence", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "inspection done")],
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_TREE_STATUS_PROTOCOL,
      mode: "status",
      complete: false,
      counts: {
        total: 3,
        done: 1,
        ready: 1,
        waiting: 1,
        remaining: 2,
      },
      laneMix: {
        nodeCount: 3,
        backgroundLaneCount: 2,
        societyLaneCount: 1,
        directLaneCount: 0,
        fullOrganismLaneMix: false,
      },
      readyBackgroundNodes: [{ id: "implement", state: "ready" }],
      waitingNodes: [{ id: "integrate", reason: "waiting_on_dependencies" }],
    });
    expect(JSON.stringify(out.nextActions)).toContain("Lane mix is partial");
    expect(JSON.stringify(out.nextActions)).toContain("direct lane evidence");
    expect(out.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "inspect", state: "done", inspectCommand: "/task bg-inspect" }),
      expect.objectContaining({ id: "implement", state: "ready", executionLane: "background" }),
      expect.objectContaining({ id: "integrate", state: "waiting", executionLane: "society" }),
    ]));
  });

  it("reports full-stack organ coverage from durable dispatch nodes", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [],
    });

    const out = await tool.execute({ dispatch: dispatchForNodes(organNodes) }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      organCoverage: {
        coveredNodeCount: 3,
        coveredOrgans: ["external research", "runtime organs", "capability map"],
        externalResearchNodeCount: 1,
        runtimeOrganNodeCount: 1,
        capabilityMapNodeCount: 1,
        fullStackOrganCoverage: true,
      },
    });
  });

  it("reports connector app organ coverage without making it a full-stack requirement", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [],
    });

    const out = await tool.execute({ dispatch: dispatchForNodes([...organNodes, connectorOrganNode]) }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      organCoverage: {
        coveredNodeCount: 4,
        coveredOrgans: ["external research", "runtime organs", "capability map", "connector apps"],
        externalResearchNodeCount: 1,
        runtimeOrganNodeCount: 1,
        capabilityMapNodeCount: 1,
        connectorAppNodeCount: 1,
        fullStackOrganCoverage: true,
      },
    });
    expect(JSON.stringify(out.nextActions)).not.toContain("connector apps");
  });

  it("warns next actions when durable organ coverage is partial", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [],
    });

    const out = await tool.execute({ dispatch: dispatchForNodes([organNodes[0]!]) }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      organCoverage: {
        coveredNodeCount: 1,
        externalResearchNodeCount: 1,
        runtimeOrganNodeCount: 0,
        fullStackOrganCoverage: false,
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Organ coverage is partial");
    expect(JSON.stringify(out.nextActions)).toContain("do not claim full-stack Omega organism coverage");
    expect(JSON.stringify(out.nextActions)).toContain("runtime organs");
  });

  it("surfaces incomplete organism_status preflight audits from planning context", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "inspection done")],
    });

    const out = await tool.execute({ dispatch: preflightDispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      preflightAudit: {
        clean: false,
        fullCapabilityVisible: "no",
        taskTreeCoreReady: "yes",
        statusOrgansReady: "no",
        threeLaneToolsReady: "unknown",
        missingStatusOrgans: ["realtime_status"],
        nextActions: [
          "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
        ],
      },
      workstreamContract: {
        protocol: "omega-chat-organism-workstream-contract/v0",
        parallelRoadmapRun: {
          roadmapNodeId: "roadmap-workstream",
          runStatusNodeId: "benchmark-workstream",
        },
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("organism_status preflight audit is incomplete");
    expect(JSON.stringify(out.nextActions)).toContain("Next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status.");
    expect(JSON.stringify(out.nextActions)).toContain("Do not claim full Omega organism readiness");
    expect(JSON.stringify(out.nextActions)).toContain("workstream contract");
    expect(JSON.stringify(out.nextActions)).toContain("roadmap-workstream+benchmark-workstream");
  });

  it("uses society or elastic node artifacts as completed node evidence", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        taskForNode(nodes[1]!, "done", "implementation done"),
        taskForNode(nodes[2]!, "done", "integrated by elastic", "bg-integrate"),
      ],
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: true,
      complete: true,
      counts: { total: 3, done: 3, remaining: 0 },
      readyBackgroundNodes: [],
      readySocietyNodes: [],
    });
  });

  it("surfaces ready direct nodes as direct coordinator work", async () => {
    const directNode: ChatTaskPlanNode = {
      id: "answer",
      title: "Answer user",
      objective: "Answer from completed inspection evidence.",
      role: "owner",
      lane: "direct",
      dependsOn: ["inspect"],
      successCriteria: ["Answer is grounded in the inspection evidence."],
      expectedEvidence: ["receipt-visible direct answer"],
    };
    const directDispatch: JsonObject = {
      ...dispatchReceipt,
      nodes: [nodes[0]!, directNode].map((node) => ({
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
    const tool = createTaskTreeStatusTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "inspection done")],
    });

    const out = await tool.execute({ dispatch: directDispatch }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      counts: {
        total: 2,
        done: 1,
        ready: 1,
        remaining: 1,
      },
      readyDirectNodes: [
        { id: "answer", lane: "direct", executionLane: "direct", state: "ready" },
      ],
      readySocietyNodes: [],
    });
    expect(out.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "answer", lane: "direct", executionLane: "direct", state: "ready" }),
    ]));
  });

  it("reports shared execution capabilities for ready route selection", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        taskForNode(nodes[1]!, "done", "implementation done"),
      ],
      getTools: () => [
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

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      readySocietyNodes: [{ id: "integrate", state: "ready" }],
      executionCapabilities: {
        taskTreeCoreReady: true,
        threeLaneToolsReady: true,
        advanceToolReady: true,
        coreTools: ["run_task_tree", "drive_task_tree", "inspect_task_tree"],
        missingCoreTools: [],
        organismEntrypoints: ["run_task_tree", "drive_task_tree", "advance_task_tree"],
        distributionTools: [
          "start_background_task",
          "request_background_merge",
          "run_task_tree_direct",
          "run_task_tree_elastic",
          "run_task_tree_society",
          "delegate_to_society",
        ],
        routes: {
          background: { available: true },
          direct: { available: true },
          elastic: { available: true, tools: ["run_task_tree_elastic"] },
          society: { available: true, tools: ["run_task_tree_society", "delegate_to_society"] },
        },
      },
      nextActions: expect.arrayContaining([
        "Call advance_task_tree with route elastic or society for a ready society node.",
        "Record the society result as an artifact, not as proof of merge.",
      ]),
    });
  });

  it("surfaces contracted workstream society nodes that auto can run through fixed parallel teams", async () => {
    const workstreamDispatch: JsonObject = {
      ...dispatchForNodes(workstreamNodes),
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
      },
    };
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(workstreamNodes[0]!, "done", "roadmap done"),
        taskForNode(workstreamNodes[1]!, "done", "memory done"),
        taskForNode(workstreamNodes[2]!, "done", "runtime done"),
      ],
      getTools: () => [
        toolDef("inspect_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("run_task_tree_society"),
        toolDef("delegate_to_society"),
      ],
    });

    const out = await tool.execute({ dispatch: workstreamDispatch }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      readySocietyNodes: [{ id: "review-workstreams", state: "ready" }],
      readySocietyParallelTeamRoutes: [{
        nodeId: "review-workstreams",
        title: "Review the parallel workstreams",
        parallelTeams: [
          "roadmap/component workstream evidence synthesis",
          "memory workstream evidence synthesis",
          "runtime/framework/realtime workstream evidence synthesis",
        ],
      }],
      nextActions: expect.arrayContaining([
        "Call advance_task_tree with route society for review-workstreams; fixed society will seed readySocietyParallelTeamRoutes[].parallelTeams. Use route auto only as an explicit fixed-society compatibility escape.",
        "Record the delegated society result as an artifact, not as proof of merge.",
      ]),
    });
  });

  it("does not treat planned society nodes as executable society integration when runners are missing", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        taskForNode(nodes[1]!, "done", "implementation done"),
      ],
      getTools: () => [
        toolDef("inspect_task_tree"),
        toolDef("advance_task_tree"),
        toolDef("run_task_tree"),
        toolDef("drive_task_tree"),
        toolDef("run_task_tree_direct"),
      ],
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      readySocietyNodes: [{ id: "integrate", state: "ready" }],
      executionCapabilities: {
        taskTreeCoreReady: true,
        threeLaneToolsReady: false,
        routes: {
          society: { available: false, tools: [] },
          elastic: { available: false, tools: [] },
        },
      },
      nextActions: expect.arrayContaining([
        "Ready society nodes exist, but no elastic or delegated-society execution route is visible; attach run_task_tree_elastic or run_task_tree_society/delegate_to_society with advance_task_tree before claiming society integration.",
        "Do not claim society execution from planned society nodes alone.",
      ]),
    });
  });

  it("keeps coder worktree evidence merge_pending until a merge receipt exists", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        taskForNode(nodes[1]!, "done", "implementation done", "bg-implement", {
          worktree: worktreeForTask("bg-implement"),
        }),
      ],
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      complete: false,
      counts: {
        total: 3,
        done: 1,
        mergePending: 1,
        ready: 1,
        remaining: 2,
      },
      readySocietyNodes: [{ id: "integrate", state: "ready" }],
      mergePendingNodes: [
        {
          id: "implement",
          state: "merge_pending",
          reason: "merge_review_required",
          taskId: "bg-implement",
          mergeCommand: "/merge-task bg-implement",
          mergeRequired: true,
          mergeReviewed: false,
        },
      ],
    });
    expect(out.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "implement",
        state: "merge_pending",
        mergeRequired: true,
        mergeReviewed: false,
      }),
      expect.objectContaining({ id: "integrate", state: "ready" }),
    ]));
    expect(JSON.stringify(out.nextActions)).toContain("request_background_merge");
    expect(JSON.stringify(out.nextActions)).toContain("mergePendingNodes[].taskId");
  });

  it("treats coder worktree evidence as done after a merge receipt", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        taskForNode(nodes[1]!, "done", "implementation done", "bg-implement", {
          worktree: worktreeForTask("bg-implement"),
          mergeReceipts: [mergeReceiptForTask("bg-implement")],
        }),
        taskForNode(nodes[2]!, "done", "integrated", "bg-integrate"),
      ],
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: true,
      complete: true,
      counts: { total: 3, done: 3, mergePending: 0, remaining: 0 },
      mergePendingNodes: [],
      nodes: expect.arrayContaining([
        expect.objectContaining({
          id: "implement",
          state: "done",
          mergeRequired: true,
          mergeReviewed: true,
          mergeReceiptId: "merge-bg-implement-7",
          mergeReceiptStatus: "applied",
        }),
      ]),
    });
  });

  it("fails closed: an environmentally blocked artifact-only node settles merge_pending, not done", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        {
          ...taskForNode(nodes[1]!, "done", "implementation artifact"),
          artifactOnly: true,
          worktreeUnavailableReason: "not_git_workspace",
        },
      ],
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      complete: false,
      pendingMerge: 1,
      artifactOnlyPending: 1,
      worktreeUnavailableReason: "not_git_workspace",
      counts: { total: 3, done: 1, mergePending: 1, remaining: 2 },
      mergePendingNodes: [
        {
          id: "implement",
          state: "merge_pending",
          reason: "artifact_only_pending_merge",
          taskId: "bg-implement",
          mergeCommand: "/merge-task bg-implement",
          mergeRequired: true,
          mergeReviewed: false,
          artifactOnly: true,
          worktreeUnavailableReason: "not_git_workspace",
        },
      ],
    });
    expect(JSON.stringify(out.nextActions)).toContain("file writes were unavailable (not_git_workspace)");
    expect(JSON.stringify(out.nextActions)).toContain("git init");
  });

  it("settles an environmentally blocked node as done once its merge receipt lands", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "inspection done"),
        {
          ...taskForNode(nodes[1]!, "done", "implementation artifact", "bg-implement", {
            mergeReceipts: [mergeReceiptForTask("bg-implement")],
          }),
          artifactOnly: true,
          worktreeUnavailableReason: "not_git_workspace",
        },
        taskForNode(nodes[2]!, "done", "integrated", "bg-integrate"),
      ],
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: true,
      complete: true,
      counts: { total: 3, done: 3, mergePending: 0, remaining: 0 },
      mergePendingNodes: [],
      nodes: expect.arrayContaining([
        expect.objectContaining({
          id: "implement",
          state: "done",
          mergeRequired: true,
          mergeReviewed: true,
          mergeReceiptId: "merge-bg-implement-7",
          artifactOnly: true,
          worktreeUnavailableReason: "not_git_workspace",
        }),
      ]),
    });
  });

  it("resolves the latest durable dispatch receipt by default", async () => {
    const waits: number[] = [];
    const tool = createTaskTreeStatusTool({
      getTasks: () => [],
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      resolveDispatch: (selector) => {
        expect(selector).toEqual({ latest: true });
        return dispatchReceipt;
      },
    });

    await expect(tool.execute({ waitMs: 25 }, {} as never)).resolves.toMatchObject({
      ok: true,
      selector: { latest: true },
      counts: { total: 3, ready: 1, waiting: 2 },
    });
    expect(waits).toEqual([25]);
  });

  it("marks dependents blocked when dependency evidence failed", async () => {
    const tool = createTaskTreeStatusTool({
      getTasks: () => [taskForNode(nodes[0]!, "failed", "inspection failed")],
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: true,
      counts: {
        failed: 1,
        blocked: 1,
        waiting: 1,
      },
      blockedNodes: expect.arrayContaining([
        expect.objectContaining({ id: "inspect", state: "failed" }),
        expect.objectContaining({ id: "implement", state: "blocked", reason: "dependency_failed" }),
      ]),
    });
  });
});
