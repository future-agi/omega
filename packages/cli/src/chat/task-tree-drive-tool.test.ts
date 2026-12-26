import { describe, expect, it } from "vitest";
import type { JsonObject, ToolDefinition } from "@omega/core";
import type {
  ChatBackgroundTask,
  ChatBackgroundWorktreeArtifact,
} from "./background-tasks.js";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL,
  createTaskTreeDriveTool,
} from "./task-tree-drive-tool.js";
import { OMEGA_CHAT_TASK_DIRECT_PROTOCOL } from "./task-tree-direct-tool.js";
import { OMEGA_CHAT_TASK_ELASTIC_PROTOCOL } from "./task-tree-elastic-tool.js";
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
  {
    id: "publish",
    title: "Publish result",
    objective: "Prepare the integrated result for review.",
    role: "coder",
    lane: "coder",
    dependsOn: ["integrate"],
    successCriteria: ["Reviewable result exists."],
    expectedEvidence: ["publish diff"],
  },
];

const dispatchReceipt: JsonObject = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: ROOT_TASK,
  rationale: "Inspect, implement, integrate, then publish.",
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["frontier autonomous chat-system work"],
    environmentSnapshot: "Available Omega capability stack for this organism turn.",
  },
  nodes: nodes.map((node) => ({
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

const workstreamDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
  planningContext: {
    ...dispatchReceipt.planningContext as JsonObject,
    workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
  },
};

const externalResearchNode: ChatTaskPlanNode = {
  id: "external-research",
  title: "Gather external research",
  objective: "Gather current external context for the organism run.",
  role: "integrator",
  lane: "society",
  dependsOn: [],
  successCriteria: ["External context is captured."],
  expectedEvidence: ["web_search notes"],
};

const partialOrganDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
  nodes: [{
    id: externalResearchNode.id,
    title: externalResearchNode.title,
    objective: externalResearchNode.objective,
    role: externalResearchNode.role,
    lane: externalResearchNode.lane,
    dependsOn: [...externalResearchNode.dependsOn],
    successCriteria: [...externalResearchNode.successCriteria],
    expectedEvidence: [...externalResearchNode.expectedEvidence],
  }],
};

const preflightDispatchReceipt: JsonObject = {
  ...dispatchReceipt,
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["frontier autonomous chat-system work"],
    environmentSnapshot: [
      "Available Omega capability stack for this organism turn:",
      "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
      "Latest organism_status preflight audit for this organism turn:",
      "- full capability visible: no.",
      "- task-tree core ready: yes.",
      "- status organs ready: no; missing: framework_status.",
      "- three-lane tools ready: unknown.",
      "- organism_status next actions: Do not claim full Omega organism integration until these status organs are visible: framework_status.",
      "- missing task-tree core tools: drive_task_tree.",
      "- Treat missing or false audit fields as planning constraints, not as ready capabilities.",
    ].join("\n"),
  },
};

function taskForNode(
  node: ChatTaskPlanNode,
  status: ChatBackgroundTask["status"],
  result: string,
  id = `bg-${node.id}`,
  worktree?: ChatBackgroundWorktreeArtifact,
): ChatBackgroundTask {
  const origin = originForTaskPlanNode(ROOT_TASK, node);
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
  };
}

function routeSchemaDescription(tool: ReturnType<typeof createTaskTreeDriveTool>): string {
  const schema = tool.inputSchema as JsonObject;
  const properties = schema.properties as Record<string, JsonObject>;
  return String(properties.route?.description ?? "");
}

function routeSchemaEnum(tool: ReturnType<typeof createTaskTreeDriveTool>): readonly unknown[] {
  const schema = tool.inputSchema as JsonObject;
  const properties = schema.properties as Record<string, JsonObject>;
  return Array.isArray(properties.route?.enum) ? properties.route.enum : [];
}

describe("drive_task_tree tool", () => {
  it("documents elastic as the default and society as the fixed-team route", () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => [],
      start: () => ({ ok: true, id: "unused" }),
      runElastic: () => ({ text: "unused" }),
      delegate: () => ({ ok: true }),
    });

    const description = routeSchemaDescription(tool);
    expect(routeSchemaEnum(tool)).toEqual(["elastic", "background", "direct", "society", "auto"]);
    expect(description).toContain("Defaults to elastic");
    expect(description).toContain("Use society for delegated fixed-society parallelTeams");
    expect(description).toContain("use auto only as an explicit fixed-society compatibility escape");
    expect(description).not.toContain("selection is desired");
  });

  it("surfaces nested direct-runner-unavailable actions instead of generic step failure only", async () => {
    const answer: ChatTaskPlanNode = {
      id: "answer",
      title: "Answer user",
      objective: "Answer from completed inspection evidence.",
      role: "owner",
      lane: "direct",
      dependsOn: ["inspect"],
      successCriteria: ["Answer is grounded in inspection evidence."],
      expectedEvidence: ["direct answer artifact"],
    };
    const directDispatch: JsonObject = {
      ...dispatchReceipt,
      nodes: [nodes[0]!, answer].map((node) => ({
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
    const elasticCalls: string[] = [];
    const tool = createTaskTreeDriveTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "inspection done")],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ dispatch: directDispatch, maxSteps: 2 }, {} as never) as JsonObject;

    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      stopReason: "step_failed",
      steps: [
        {
          phase: "idle",
          result: {
            result: {
              protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
              reason: "direct_runner_not_available",
            },
          },
        },
      ],
    });
    expect(JSON.stringify(out.nextActions)).toContain("Attach run_task_tree_direct support");
    expect(JSON.stringify(out.nextActions)).toContain("Do not route direct coordinator nodes through run_task_tree_elastic");
  });

  it("a stop during a step takes NO further step (no lane is launched after the user stopped)", async () => {
    const liveTasks: ChatBackgroundTask[] = [
      taskForNode(nodes[0]!, "done", "inspection done"),
      taskForNode(nodes[1]!, "done", "implementation done"),
    ];
    const controller = new AbortController();
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeDriveTool({
      getTasks: () => liveTasks,
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => {
        controller.abort(); // Esc while the elastic integrate step runs
        return { text: "integrated by elastic", deliverable: true };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        liveTasks.push(taskForNode(artifact.node, "done", "integrated by elastic", "bg-integrate"));
        return { ok: true, taskId: "bg-integrate", artifactId: "artifact-bg-integrate", inspectCommand: "/task bg-integrate" };
      },
    });

    const stopped = tool.execute({ dispatch: dispatchReceipt, maxSteps: 3 }, { signal: controller.signal } as never);
    await expect(stopped).rejects.toMatchObject({ name: "AbortError", startedTaskIds: [] });
    await expect(stopped).rejects.toThrow(/drive was stopped; no further step was taken\. Nothing it started is still running\./);
    // Without the stop, step 2 launches the unblocked `publish` lane (see the next test).
    expect(starts).toHaveLength(0);
  });

  describe("a coordinator that validly decides blocked", () => {
    const decide: ChatTaskPlanNode = {
      id: "decide",
      title: "Decide approach",
      objective: "Decide the approach before implementation.",
      role: "owner",
      lane: "direct",
      dependsOn: [],
      successCriteria: ["An approach is chosen."],
      expectedEvidence: ["direct decision"],
    };
    const blockedDispatch: JsonObject = {
      ...dispatchReceipt,
      nodes: [nodes[0]!, decide].map((node) => ({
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
    const blockedDecision = JSON.stringify({
      protocol: "omega-chat-direct-decision/v1",
      status: "blocked",
      decision: "Cannot choose without the inspection evidence.",
      evidenceUsed: [],
      remainingRisks: ["No inspection evidence yet."],
      nextActions: ["Wait for the inspect lane."],
    });

    it("reports the still-running lane instead of failing the drive (was drive step_failed)", async () => {
      const liveTasks: ChatBackgroundTask[] = [taskForNode(nodes[0]!, "running", "inspecting")];
      const tool = createTaskTreeDriveTool({
        getTasks: () => liveTasks,
        start: () => ({ ok: true, id: "unexpected" }),
        runDirect: () => ({ completion: "blocked", text: blockedDecision }),
        runElastic: () => ({ text: "unexpected" }),
        delegate: () => ({ ok: true }),
        recordArtifact: (artifact) => {
          liveTasks.push({ ...taskForNode(decide, "failed", "blocked decision", "bg-decide"), error: "coordinator_blocked" });
          return { ok: true, taskId: "bg-decide", artifactId: `artifact-${artifact.node.id}`, inspectCommand: "/task bg-decide" };
        },
      });

      const out = await tool.execute({ dispatch: blockedDispatch, maxSteps: 3 }, {} as never) as JsonObject;

      expect(out).toMatchObject({
        ok: true,
        stopReason: "waiting_or_running",
        steps: [{ phase: "direct", result: { result: { reason: "coordinator_blocked" } } }],
      });
      expect(out.continuationHint).toBeDefined();
    });

    it("stops as blocked, without re-running the same node, when nothing recorded the decision", async () => {
      let directRuns = 0;
      const tool = createTaskTreeDriveTool({
        getTasks: () => [taskForNode(nodes[0]!, "done", "inspection done")],
        start: () => ({ ok: true, id: "unexpected" }),
        runDirect: () => {
          directRuns += 1;
          return { completion: "blocked", text: blockedDecision };
        },
        runElastic: () => ({ text: "unexpected" }),
        delegate: () => ({ ok: true }),
      });

      const out = await tool.execute({ dispatch: blockedDispatch, maxSteps: 4 }, {} as never) as JsonObject;

      expect(directRuns).toBe(1);
      expect(out).toMatchObject({ ok: true, stopReason: "blocked" });
    });
  });

  it("chains a ready elastic society node into the next unblocked background node", async () => {
    const liveTasks: ChatBackgroundTask[] = [
      taskForNode(nodes[0]!, "done", "inspection done"),
      taskForNode(nodes[1]!, "done", "implementation done"),
    ];
    const starts: BackgroundTaskToolStartSpec[] = [];
    const elasticPrompts: string[] = [];
    const tool = createTaskTreeDriveTool({
      getTasks: () => liveTasks,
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
      start: (spec) => {
        starts.push(spec);
        liveTasks.push(taskForNode(nodes[3]!, "running", "publishing", "bg-publish"));
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: (input) => {
        elasticPrompts.push(input.text);
        return { text: "integrated by elastic", deliverable: true };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        liveTasks.push(taskForNode(artifact.node, "done", "integrated by elastic", "bg-integrate"));
        return { ok: true, taskId: "bg-integrate", artifactId: "artifact-bg-integrate", inspectCommand: "/task bg-integrate" };
      },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, maxSteps: 3 }, {} as never) as JsonObject;

    expect(elasticPrompts).toHaveLength(1);
    expect(elasticPrompts[0]).toContain("Task-tree node integrate");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "coder", origin: { node: { id: "publish" } } });
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL,
      mode: "drive",
      stopReason: "background_started",
      stepCount: 2,
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignals: ["frontier autonomous chat-system work"],
        environmentSnapshot: "Available Omega capability stack for this organism turn.",
      },
      steps: [
        {
          index: 1,
          phase: "elastic",
          after: {
            counts: { done: 3 },
            executionCapabilities: {
              taskTreeCoreReady: true,
              threeLaneToolsReady: true,
              routes: {
                background: { available: true },
                direct: { available: true },
                elastic: { available: true },
                society: { available: true },
              },
            },
          },
        },
        { index: 2, phase: "background", after: { counts: { running: 1 } } },
      ],
      finalStatus: {
        counts: { total: 4, done: 3, running: 1 },
        running: ["publish"],
        executionCapabilities: {
          taskTreeCoreReady: true,
          threeLaneToolsReady: true,
          routes: {
            background: { available: true },
            direct: { available: true },
            elastic: { available: true },
            society: { available: true },
          },
        },
      },
      continuationHint: {
        event: "task-tree:background:done",
        scheduleTask: {
          input: {
            when: "on-event task-tree:background:done",
            prompt: expect.stringContaining("drive_task_tree"),
          },
          approvalRequired: true,
        },
        driveTaskTree: {
          input: {
            latest: true,
            waitMs: 1500,
            maxSteps: 3,
            route: "elastic",
          },
        },
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("continuationHint.scheduleTask.input");
  });

  it("stops after one executed step when society artifact persistence fails", async () => {
    const liveTasks: ChatBackgroundTask[] = [
      taskForNode(nodes[0]!, "done", "inspection done"),
      taskForNode(nodes[1]!, "done", "implementation done"),
    ];
    const starts: BackgroundTaskToolStartSpec[] = [];
    const elasticPrompts: string[] = [];
    const artifactNodes: string[] = [];
    const tool = createTaskTreeDriveTool({
      getTasks: () => liveTasks,
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "unexpected", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: (input) => {
        elasticPrompts.push(input.text);
        return { text: "integrated by elastic" };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        artifactNodes.push(artifact.node.id);
        return { ok: false, reason: "disk_full" };
      },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, maxSteps: 3 }, {} as never) as JsonObject;

    expect(elasticPrompts).toHaveLength(1);
    expect(artifactNodes).toEqual(["integrate"]);
    expect(starts).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      protocol: OMEGA_CHAT_TASK_TREE_DRIVE_PROTOCOL,
      mode: "drive",
      stopReason: "step_failed",
      stepCount: 1,
      steps: [
        {
          index: 1,
          phase: "elastic",
          result: {
            ok: false,
            phase: "elastic",
            result: {
              ok: false,
              protocol: OMEGA_CHAT_TASK_ELASTIC_PROTOCOL,
              mode: "elastic",
              executes: true,
              node: { id: "integrate", lane: "society" },
              nodeArtifact: {
                ok: false,
                reason: "disk_full",
              },
            },
          },
        },
      ],
      finalStatus: {
        readySociety: ["integrate"],
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Task-tree node artifact was not recorded");
    expect(JSON.stringify(out.nextActions)).toContain("latest advance step failed");
  });

  it("returns complete without running extra steps when every node already has evidence", async () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => nodes.map((node) => taskForNode(node, "done", `${node.id} done`)),
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: true,
      complete: true,
      stopReason: "complete",
      stepCount: 0,
      finalStatus: { counts: { total: 4, done: 4, remaining: 0 } },
      // Nobody is started again, so what was found before stands in the answer.
      earlierResults: nodes.map(({ id, title }) => ({ node: { id, title }, text: `${id} done`, completedAt: "2026-06-29T00:00:01.000Z" })),
      nextActions: expect.arrayContaining([expect.stringContaining("nobody was started now")]),
    });
  });

  it("keeps partial organ coverage visible in drive status and next actions", async () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => [taskForNode(externalResearchNode, "done", "external research done")],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ dispatch: partialOrganDispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      complete: true,
      stopReason: "complete",
      initialStatus: {
        laneMix: {
          nodeCount: 1,
          backgroundLaneCount: 0,
          societyLaneCount: 1,
          directLaneCount: 0,
          fullOrganismLaneMix: false,
        },
        organCoverage: {
          coveredNodeCount: 1,
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 0,
          fullStackOrganCoverage: false,
        },
      },
      finalStatus: {
        laneMix: {
          nodeCount: 1,
          backgroundLaneCount: 0,
          societyLaneCount: 1,
          directLaneCount: 0,
          fullOrganismLaneMix: false,
        },
        organCoverage: {
          coveredNodeCount: 1,
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 0,
          fullStackOrganCoverage: false,
        },
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Lane mix is partial");
    expect(JSON.stringify(out.nextActions)).toContain("background and direct lane evidence");
    expect(JSON.stringify(out.nextActions)).toContain("Organ coverage is partial");
    expect(JSON.stringify(out.nextActions)).toContain("do not claim full-stack Omega organism coverage");
    expect(JSON.stringify(out.nextActions)).toContain("runtime organs");
  });

  it("keeps incomplete organism_status preflight audits visible in immediate drive receipts", async () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => nodes.map((node) => taskForNode(node, "done", `${node.id} done`)),
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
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
        missingStatusOrgans: ["framework_status"],
        missingCoreTools: ["drive_task_tree"],
        nextActions: [
          "Do not claim full Omega organism integration until these status organs are visible: framework_status.",
        ],
      },
      initialStatus: {
        preflightAudit: {
          clean: false,
          fullCapabilityVisible: "no",
        },
      },
      finalStatus: {
        preflightAudit: {
          clean: false,
          fullCapabilityVisible: "no",
        },
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("organism_status preflight audit is incomplete");
    expect(JSON.stringify(out.nextActions)).toContain("Next action: Do not claim full Omega organism integration until these status organs are visible: framework_status.");
    expect(JSON.stringify(out.nextActions)).toContain("Do not claim full Omega organism readiness");
  });

  it("keeps organism workstream contracts visible in drive next actions", async () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => nodes.map((node) => taskForNode(node, "done", `${node.id} done`)),
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ dispatch: workstreamDispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      stopReason: "complete",
      planningContext: {
        workstreamContract: {
          protocol: "omega-chat-organism-workstream-contract/v0",
        },
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("workstream contract");
    expect(JSON.stringify(out.nextActions)).toContain("roadmap-workstream+benchmark-workstream");
    expect(JSON.stringify(out.nextActions)).toContain("no benchmark modules");
  });

  it("returns complete when the final allowed step completes the tree", async () => {
    const integrate = { ...nodes[2]!, dependsOn: [] };
    const oneStepDispatch: JsonObject = {
      ...dispatchReceipt,
      nodes: [{
        id: integrate.id,
        title: integrate.title,
        objective: integrate.objective,
        role: integrate.role,
        lane: integrate.lane,
        dependsOn: [],
        successCriteria: [...integrate.successCriteria],
        expectedEvidence: [...integrate.expectedEvidence],
      }],
    };
    const liveTasks: ChatBackgroundTask[] = [];
    const tool = createTaskTreeDriveTool({
      getTasks: () => liveTasks,
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "integrated on final step", deliverable: true }),
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        liveTasks.push(taskForNode(artifact.node, "done", "integrated on final step", "bg-integrate"));
        return { ok: true, taskId: "bg-integrate", artifactId: "artifact-bg-integrate", inspectCommand: "/task bg-integrate" };
      },
    });

    await expect(tool.execute({ dispatch: oneStepDispatch, maxSteps: 1 }, {} as never)).resolves.toMatchObject({
      ok: true,
      complete: true,
      stopReason: "complete",
      stepCount: 1,
      finalStatus: { counts: { total: 1, done: 1, remaining: 0 } },
    });
  });

  it("stops as merge_pending when only coder merge review remains", async () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => nodes.map((node) =>
        taskForNode(
          node,
          "done",
          `${node.id} done`,
          `bg-${node.id}`,
          node.lane === "coder" ? worktreeForTask(`bg-${node.id}`) : undefined,
        )
      ),
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      complete: false,
      stopReason: "merge_pending",
      stepCount: 0,
      finalStatus: {
        counts: { total: 4, done: 2, mergePending: 2, remaining: 2 },
        mergePending: ["implement", "publish"],
        mergePendingTasks: ["bg-implement", "bg-publish"],
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("request_background_merge");
    expect(JSON.stringify(out.nextActions)).toContain("mergePendingTasks");
  });

  it("surfaces the environmental artifact-only degradation instead of claiming complete", async () => {
    const tool = createTaskTreeDriveTool({
      getTasks: () => nodes.map((node) =>
        node.lane === "coder"
          ? {
              ...taskForNode(node, "done", `${node.id} artifact`),
              artifactOnly: true,
              worktreeUnavailableReason: "not_git_workspace",
            }
          : taskForNode(node, "done", `${node.id} done`)
      ),
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as JsonObject;

    expect(out).toMatchObject({
      ok: true,
      complete: false,
      stopReason: "merge_pending",
      finalStatus: {
        pendingMerge: 2,
        artifactOnlyPending: 2,
        worktreeUnavailableReason: "not_git_workspace",
        mergePending: ["implement", "publish"],
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("file writes were unavailable (not_git_workspace)");
    expect(JSON.stringify(out.nextActions)).toContain("git init");
    const finalStatus = out.finalStatus as JsonObject;
    expect(finalStatus.nodes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "implement",
        state: "merge_pending",
        reason: "artifact_only_pending_merge",
        artifactOnly: true,
        worktreeUnavailableReason: "not_git_workspace",
      }),
    ]));
  });

  it("resolves the latest durable receipt by default before driving", async () => {
    const liveTasks: ChatBackgroundTask[] = [];
    const waits: number[] = [];
    const tool = createTaskTreeDriveTool({
      getTasks: () => liveTasks,
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      resolveDispatch: (selector) => {
        expect(selector).toEqual({ latest: true });
        return dispatchReceipt;
      },
      start: (spec) => {
        liveTasks.push(taskForNode(nodes[0]!, "running", "inspection running", "bg-inspect"));
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    await expect(tool.execute({ waitMs: 15, maxSteps: 1 }, {} as never)).resolves.toMatchObject({
      ok: true,
      selector: { latest: true },
      stopReason: "background_started",
      stepCount: 1,
      finalStatus: { running: ["inspect"] },
    });
    expect(waits).toEqual([15]);
  });
});
