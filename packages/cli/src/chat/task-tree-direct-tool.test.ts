import { describe, expect, it } from "vitest";
import type {
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelResponse,
} from "@omega/core";
import {
  OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  type ChatTaskPlanNode,
} from "./task-tree-tool.js";
import { organismEntryWorkstreamContract } from "./task-tree-planning-intent.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
  createTaskTreeDirectTool,
} from "./task-tree-direct-tool.js";
import type { TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";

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
    id: "answer",
    title: "Answer user",
    objective: "Answer from completed inspection evidence.",
    role: "owner",
    lane: "direct",
    dependsOn: ["inspect"],
    successCriteria: ["Answer is grounded in the inspection evidence."],
    expectedEvidence: ["receipt-visible direct answer"],
  },
];

const dispatchReceipt: JsonObject = {
  ok: true,
  protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL,
  mode: "tree",
  task: ROOT_TASK,
  rationale: "Inspect first, then answer directly.",
  planningContext: {
    planningIntent: "organism_entry",
    complexitySignals: ["full Omega capability", "direct coordinator"],
    environmentSnapshot: [
      "Available Omega capability stack for this organism turn:",
      "- society/direct synthesis: direct coordinator, elastic fork-join, or delegated society execution. Tools: run_task_tree_direct, run_task_tree_elastic.",
      "- memory: recall and write durable context. Tools: recall, remember.",
    ].join("\n"),
    workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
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

function providerWithText(text: string, seen: string[]): ModelProvider {
  return {
    id: "fixture-direct-provider",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      seen.push(String(request.messages.at(-1)?.content ?? ""));
      return {
        content: JSON.stringify({
          protocol: "omega-chat-direct-decision/v1", status: "complete", decision: text,
          evidenceUsed: [{ nodeId: "inspect", summary: "Found reusable memory and tool seams." }],
          remainingRisks: [], nextActions: [],
        }),
        usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
      };
    },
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
        scope: "read-only",
        task: node.objective,
        result,
        createdAt: "2026-06-29T00:00:01.000Z",
        carriedTurns: 1,
        origin,
      },
    } : {}),
  };
}

describe("task-tree direct tool", () => {
  it("runs a ready direct coordinator node through the active model provider", async () => {
    const prompts: string[] = [];
    const artifactRecords: TaskTreeNodeArtifactInput[] = [];
    const waits: number[] = [];
    const tool = createTaskTreeDirectTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "Found reusable memory and tool seams.")],
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      provider: providerWithText("direct coordinator artifact", prompts),
      recordArtifact: (input) => {
        artifactRecords.push(input);
        return { ok: true, taskId: "bg-direct", artifactId: "artifact-bg-direct", inspectCommand: "/task bg-direct" };
      },
    });

    const out = await tool.execute({
      dispatch: dispatchReceipt,
      nodeId: "answer",
      waitMs: 9999,
    }, {} as never) as Record<string, unknown>;

    expect(waits).toEqual([2000]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("Task-tree direct node answer");
    expect(prompts[0]).toContain("Planning context:");
    expect(prompts[0]).toContain("planning intent: organism_entry");
    expect(prompts[0]).toContain("full Omega capability, direct coordinator");
    expect(prompts[0]).toContain("run_task_tree_direct, run_task_tree_elastic");
    expect(prompts[0]).toContain("workstream contract:");
    expect(prompts[0]).toContain("no benchmark modules");
    expect(prompts[0]).toContain("Found reusable memory and tool seams.");
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
      mode: "direct",
      executes: true,
      verified: false,
      planningContext: {
        planningIntent: "organism_entry",
        workstreamContract: {
          protocol: "omega-chat-organism-workstream-contract/v0",
        },
      },
      node: { id: "answer", lane: "direct" },
      directResult: {
        completion: "complete", decision: { decision: "direct coordinator artifact" },
        usage: { totalTokens: 18 },
      },
      nodeArtifact: {
        taskId: "bg-direct",
        artifactId: "artifact-bg-direct",
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("workstream contract");
    expect(JSON.stringify(out.nextActions)).toContain("roadmap-workstream+benchmark-workstream");
    expect(JSON.stringify(out.nextActions)).toContain("no benchmark modules");
    expect(artifactRecords).toHaveLength(1);
    expect(artifactRecords[0]).toMatchObject({
      source: "task_tree_direct",
      rootTask: ROOT_TASK,
      node: { id: "answer" },
    });
  });

  it("fails closed when a ready direct node cannot record durable artifact evidence", async () => {
    const prompts: string[] = [];
    const tool = createTaskTreeDirectTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "Found reusable memory and tool seams.")],
      provider: providerWithText("direct coordinator artifact", prompts),
    });

    const out = await tool.execute({
      dispatch: dispatchReceipt,
      nodeId: "answer",
    }, {} as never) as Record<string, unknown>;

    expect(prompts).toHaveLength(1);
    expect(out).toMatchObject({
      ok: false,
      protocol: OMEGA_CHAT_TASK_DIRECT_PROTOCOL,
      mode: "direct",
      executes: true,
      node: { id: "answer", lane: "direct" },
      directResult: { completion: "complete", decision: { decision: "direct coordinator artifact" } },
      nodeArtifact: {
        ok: false,
        reason: "artifact_recorder_not_attached",
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Task-tree node artifact was not recorded");
  });

  it("defers direct execution until dependencies are done", async () => {
    const prompts: string[] = [];
    const tool = createTaskTreeDirectTool({
      getTasks: () => [taskForNode(nodes[0]!, "running", "still running")],
      provider: providerWithText("unexpected", prompts),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, nodeId: "answer" }, {} as never) as Record<string, unknown>;

    expect(prompts).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      executes: false,
      deferredCount: 2,
    });
    expect(out.deferred).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "answer", reason: "waiting_on_dependencies" }),
    ]));
  });
});
