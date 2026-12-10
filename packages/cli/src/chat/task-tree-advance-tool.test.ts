import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_ADVANCE_PROTOCOL,
  createTaskTreeAdvanceTool,
} from "./task-tree-advance-tool.js";
import { OMEGA_CHAT_TASK_DIRECT_PROTOCOL } from "./task-tree-direct-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";

const ROOT_TASK = "Wire all Omega organs into chat autonomy.";

const nodes: readonly ChatTaskPlanNode[] = [
  {
    id: "inspect",
    title: "Inspect seams",
    objective: "Inspect reusable memory, society, and tool seams.",
    role: "researcher",
    lane: "researcher",
    dependsOn: [],
    successCriteria: ["Reusable seams are identified."],
    expectedEvidence: ["file references"],
  },
  {
    id: "implement",
    title: "Implement bridge",
    objective: "Implement the reusable integration bridge.",
    role: "coder",
    lane: "coder",
    dependsOn: ["inspect"],
    successCriteria: ["Bridge is wired."],
    expectedEvidence: ["tests and diff"],
  },
  {
    id: "integrate",
    title: "Integrate results",
    objective: "Integrate lane results into the main turn.",
    role: "integrator",
    lane: "society",
    dependsOn: ["implement"],
    successCriteria: ["No completion claim without evidence."],
    expectedEvidence: ["background receipts"],
  },
];

const dispatchReceipt: JsonObject = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: ROOT_TASK,
  rationale: "Research, implement, then integrate.",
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

function dispatchFor(planNodes: readonly ChatTaskPlanNode[]): JsonObject {
  return {
    ok: true,
    protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
    planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
    mode: "tree",
    task: ROOT_TASK,
    rationale: "Custom test dispatch.",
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

function taskForNode(
  node: ChatTaskPlanNode,
  status: ChatBackgroundTask["status"],
  result: string,
  id = `bg-${node.id}`,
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
      },
    } : {}),
  };
}

function routeSchemaDescription(tool: ReturnType<typeof createTaskTreeAdvanceTool>): string {
  const schema = tool.inputSchema as JsonObject;
  const properties = schema.properties as Record<string, JsonObject>;
  return String(properties.route?.description ?? "");
}

function routeSchemaEnum(tool: ReturnType<typeof createTaskTreeAdvanceTool>): readonly unknown[] {
  const schema = tool.inputSchema as JsonObject;
  const properties = schema.properties as Record<string, JsonObject>;
  return Array.isArray(properties.route?.enum) ? properties.route.enum : [];
}

describe("task-tree advance tool", () => {
  it("documents elastic as the default and society as the fixed-team route", () => {
    const tool = createTaskTreeAdvanceTool({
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

  it("starts newly unblocked background lanes before society handoff", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const elasticCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-implement", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => ({
        ok: true,
        taskId: `bg-${artifact.node.id}`,
        artifactId: `artifact-bg-${artifact.node.id}`,
      }),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as Record<string, unknown>;
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "coder", origin: { node: { id: "implement" } } });
    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_ADVANCE_PROTOCOL,
      phase: "background",
      route: "elastic",
      executes: true,
      result: { mode: "continue", startedCount: 1 },
    });
  });

  it("runs ready society nodes through elastic by default when no background lane starts", async () => {
    const elasticCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "research done"),
        taskForNode(nodes[1]!, "done", "implementation done"),
      ],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { deliverable: true, text: "elastic integrated" };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => ({
        ok: true,
        taskId: `bg-${artifact.node.id}`,
        artifactId: `artifact-bg-${artifact.node.id}`,
      }),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as Record<string, unknown>;
    expect(elasticCalls).toHaveLength(1);
    expect(elasticCalls[0]).toContain("Task-tree node integrate");
    expect(out).toMatchObject({
      ok: true,
      phase: "elastic",
      route: "elastic",
      result: { mode: "elastic", elasticResult: { text: "elastic integrated" } },
    });
  });

  it("runs ready direct nodes through the direct coordinator path", async () => {
    const answer: ChatTaskPlanNode = {
      id: "answer",
      title: "Answer user",
      objective: "Answer the user from the completed inspection evidence.",
      role: "owner",
      lane: "direct",
      dependsOn: ["inspect"],
      successCriteria: ["The answer is grounded in inspection evidence."],
      expectedEvidence: ["receipt-visible direct answer"],
    };
    const directCalls: string[] = [];
    const elasticCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      start: () => ({ ok: true, id: "unexpected" }),
      runDirect: (input) => {
        directCalls.push(input.task);
        return { completion: "complete", text: JSON.stringify({ protocol: "omega-chat-direct-decision/v1", status: "complete", decision: "direct answer artifact",
          evidenceUsed: input.node.dependsOn.map((nodeId) => ({ nodeId, summary: "Completed dependency artifact." })), remainingRisks: [], nextActions: [] }) };
      },
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => ({
        ok: true,
        taskId: `bg-${artifact.node.id}`,
        artifactId: `artifact-bg-${artifact.node.id}`,
      }),
    });

    const out = await tool.execute({ dispatch: dispatchFor([nodes[0]!, answer]) }, {} as never) as Record<string, unknown>;

    expect(directCalls).toHaveLength(1);
    expect(directCalls[0]).toContain("Task-tree direct node answer");
    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: true,
      phase: "direct",
      route: "elastic",
      result: {
        protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
        mode: "direct",
        node: { id: "answer", lane: "direct" },
        directResult: { completion: "complete", decision: { decision: "direct answer artifact" } },
      },
    });
  });

  it("fails clearly instead of routing explicit direct nodes through elastic when direct support is absent", async () => {
    const answer: ChatTaskPlanNode = {
      id: "answer",
      title: "Answer user",
      objective: "Answer the user from the completed inspection evidence.",
      role: "owner",
      lane: "direct",
      dependsOn: ["inspect"],
      successCriteria: ["The answer is grounded in inspection evidence."],
      expectedEvidence: ["receipt-visible direct answer"],
    };
    const elasticCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      dispatch: dispatchFor([nodes[0]!, answer]),
      route: "direct",
      nodeId: "answer",
    }, {} as never) as Record<string, unknown>;

    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      phase: "idle",
      route: "direct",
      result: {
        protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
        mode: "direct",
        requestedNodeId: "answer",
        reason: "direct_runner_not_available",
      },
    });
  });

  it("fails clearly instead of routing auto-selected direct nodes through elastic when direct support is absent", async () => {
    const answer: ChatTaskPlanNode = {
      id: "answer",
      title: "Answer user",
      objective: "Answer the user from the completed inspection evidence.",
      role: "owner",
      lane: "direct",
      dependsOn: ["inspect"],
      successCriteria: ["The answer is grounded in inspection evidence."],
      expectedEvidence: ["receipt-visible direct answer"],
    };
    const elasticCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ dispatch: dispatchFor([nodes[0]!, answer]) }, {} as never) as Record<string, unknown>;

    expect(elasticCalls).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      phase: "idle",
      route: "elastic",
      result: {
        protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
        mode: "direct",
        reason: "direct_runner_not_available",
      },
    });
  });

  it("records society node artifacts so downstream background nodes can unblock", async () => {
    const publish: ChatTaskPlanNode = {
      id: "publish",
      title: "Publish integration",
      objective: "Publish the integrated result.",
      role: "coder",
      lane: "coder",
      dependsOn: ["integrate"],
      successCriteria: ["Published result is ready for review."],
      expectedEvidence: ["publish artifact"],
    };
    const dispatch = dispatchFor([...nodes, publish]);
    const liveTasks: ChatBackgroundTask[] = [
      taskForNode(nodes[0]!, "done", "research done"),
      taskForNode(nodes[1]!, "done", "implementation done"),
    ];
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => liveTasks,
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ deliverable: true, text: "integrated by elastic" }),
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        liveTasks.push(taskForNode(artifact.node, "done", "integrated by elastic", "bg-integrate"));
        return { ok: true, taskId: "bg-integrate", artifactId: "artifact-bg-integrate", inspectCommand: "/task bg-integrate" };
      },
    });

    await expect(tool.execute({ dispatch }, {} as never)).resolves.toMatchObject({
      ok: true,
      phase: "elastic",
      result: {
        node: { id: "integrate" },
        nodeArtifact: { taskId: "bg-integrate" },
      },
    });
    await expect(tool.execute({ dispatch, route: "background" }, {} as never)).resolves.toMatchObject({
      ok: true,
      phase: "background",
      result: { startedCount: 1 },
    });
    expect(starts[0]).toMatchObject({
      agentId: "coder",
      origin: { node: { id: "publish" } },
    });
  });

  it("can force the delegated society route", async () => {
    const delegateCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done", "research done"),
        taskForNode(nodes[1]!, "done", "implementation done"),
      ],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: (input) => {
        delegateCalls.push(input.task);
        return { ok: true, deliverable: true, text: "society integrated", mergedArtifact: "society integrated" };
      },
      recordArtifact: (artifact) => ({
        ok: true,
        taskId: `bg-${artifact.node.id}`,
        artifactId: `artifact-bg-${artifact.node.id}`,
      }),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, route: "society" }, {} as never) as Record<string, unknown>;
    expect(delegateCalls).toHaveLength(1);
    expect(out).toMatchObject({
      ok: true,
      phase: "society",
      route: "society",
      result: { mode: "society", delegateResult: { mergedArtifact: "society integrated" } },
    });
  });

  it("derives fixed-society parallel teams from organism workstream contracts", async () => {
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
        objective: "Advance memory and durable-context evidence as its own workstream.",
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
        // Teams fan out from the plan's own non-integrator society node over the workstreams it
        // depends on; an integrator joins once and never fans out (SURF-01).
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
    const dispatch = {
      ...dispatchFor(workstreamNodes),
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
      },
    };
    const delegateCalls: Array<{ task: string; parallelTeams?: readonly string[] }> = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [
        taskForNode(workstreamNodes[0]!, "done", "roadmap evidence"),
        taskForNode(workstreamNodes[1]!, "done", "memory evidence"),
        taskForNode(workstreamNodes[2]!, "done", "runtime evidence"),
      ],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: (input) => {
        delegateCalls.push({
          task: input.task,
          ...(input.parallelTeams !== undefined ? { parallelTeams: input.parallelTeams } : {}),
        });
        return { ok: true, deliverable: true, text: "society integrated workstreams", mergedArtifact: "society integrated workstreams" };
      },
      recordArtifact: (artifact) => ({
        ok: true,
        taskId: `bg-${artifact.node.id}`,
        artifactId: `artifact-bg-${artifact.node.id}`,
      }),
    });

    const out = await tool.execute({ dispatch, route: "society" }, {} as never) as Record<string, unknown>;

    expect(delegateCalls).toHaveLength(1);
    expect(delegateCalls[0]?.task).toContain("Review the parallel workstreams");
    expect(delegateCalls[0]?.parallelTeams).toEqual([
      "roadmap/component workstream evidence synthesis",
      "memory workstream evidence synthesis",
      "runtime/framework/realtime workstream evidence synthesis",
    ]);
    expect(out).toMatchObject({
      ok: true,
      phase: "society",
      route: "society",
      result: {
        parallelTeams: [
          "roadmap/component workstream evidence synthesis",
          "memory workstream evidence synthesis",
          "runtime/framework/realtime workstream evidence synthesis",
        ],
      },
    });
  });

  it("auto-routes a contracted workstream review through fixed society when parallel teams derive", async () => {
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
        objective: "Advance memory and durable-context evidence as its own workstream.",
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
        // Teams fan out from the plan's own non-integrator society node over the workstreams it
        // depends on; an integrator joins once and never fans out (SURF-01).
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
    const dispatch = {
      ...dispatchFor(workstreamNodes),
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
      },
    };
    const delegateCalls: Array<{ parallelTeams?: readonly string[] }> = [];
    const elasticCalls: string[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [
        taskForNode(workstreamNodes[0]!, "done", "roadmap evidence"),
        taskForNode(workstreamNodes[1]!, "done", "memory evidence"),
        taskForNode(workstreamNodes[2]!, "done", "runtime evidence"),
      ],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: (input) => {
        elasticCalls.push(input.text);
        return { text: "unexpected" };
      },
      delegate: (input) => {
        delegateCalls.push({
          ...(input.parallelTeams !== undefined ? { parallelTeams: input.parallelTeams } : {}),
        });
        return { ok: true, deliverable: true, text: "fixed society integrated workstreams", mergedArtifact: "fixed society integrated workstreams" };
      },
      recordArtifact: (artifact) => ({
        ok: true,
        taskId: `bg-${artifact.node.id}`,
        artifactId: `artifact-bg-${artifact.node.id}`,
      }),
    });

    const out = await tool.execute({ dispatch, route: "auto" }, {} as never) as Record<string, unknown>;

    expect(elasticCalls).toEqual([]);
    expect(delegateCalls).toEqual([{
      parallelTeams: [
        "roadmap/component workstream evidence synthesis",
        "memory workstream evidence synthesis",
        "runtime/framework/realtime workstream evidence synthesis",
      ],
    }]);
    expect(out).toMatchObject({
      ok: true,
      phase: "society",
      route: "auto",
      result: {
        mode: "society",
        node: { id: "review-workstreams" },
        delegateResult: { mergedArtifact: "fixed society integrated workstreams" },
      },
    });
  });

  it("resolves durable dispatch receipts by latest or receipt id before advancing", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const selectors: unknown[] = [];
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
      resolveDispatch: (selector) => {
        selectors.push(selector);
        return selector.latest === true || selector.id === "receipt-1" ? dispatchReceipt : undefined;
      },
    });

    await expect(tool.execute({ latest: true }, {} as never)).resolves.toMatchObject({
      ok: true,
      phase: "background",
      result: { startedCount: 1 },
    });
    await expect(tool.execute({ receiptId: "receipt-1", route: "background" }, {} as never)).resolves.toMatchObject({
      ok: true,
      phase: "background",
      result: { startedCount: 1 },
    });

    expect(selectors).toEqual([{ latest: true }, { id: "receipt-1" }]);
    expect(starts.map((start) => start.origin?.node.id)).toEqual(["implement", "implement"]);
  });

  it("fails closed when runtime or dispatch receipt is unavailable", async () => {
    const tool = createTaskTreeAdvanceTool({
      getTasks: () => undefined,
      start: () => ({ ok: true, id: "bg-1" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });
    await expect(tool.execute({ dispatch: { ok: true, mode: "single" } }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("dispatch_task_tree"),
    });

    const noRegistry = createTaskTreeAdvanceTool({
      getTasks: () => [],
      start: () => ({ ok: true, id: "bg-1" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });
    await expect(noRegistry.execute({ latest: true }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("no task-tree receipt registry"),
    });

    const missing = createTaskTreeAdvanceTool({
      getTasks: () => [],
      start: () => ({ ok: true, id: "bg-1" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
      resolveDispatch: () => undefined,
    });
    await expect(missing.execute({ receiptId: "missing" }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("missing"),
    });
  });
});
