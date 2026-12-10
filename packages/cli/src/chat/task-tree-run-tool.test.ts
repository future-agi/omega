import { describe, expect, it } from "vitest";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "@omega/core";
import type { ChatBackgroundTask } from "./background-tasks.js";
import type { BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import type { ChatTaskPlanNode } from "./task-tree-tool.js";
import { originForTaskPlanNode } from "./task-tree-dispatch/receipts.js";
import {
  OMEGA_CHAT_TASK_TREE_RUN_PROTOCOL,
  createTaskTreeRunTool,
} from "./task-tree-run-tool.js";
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

function fakeModel(responseText: string): ModelProvider {
  return {
    id: "fake-run-planner",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: responseText };
    },
  };
}

function throwingModel(): ModelProvider {
  return {
    id: "throwing-run-planner",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      throw new Error("planner unavailable");
    },
  };
}

const backgroundFirst = JSON.stringify({
  mode: "tree",
  rationale: "Start with research.",
  nodes: [
    {
      id: "inspect",
      title: "Inspect organs",
      objective: "Inspect memory, society, and tool surfaces.",
      role: "researcher",
      dependsOn: [],
      successCriteria: ["Reusable seams are identified."],
      expectedEvidence: ["file references"],
    },
    {
      id: "integrate",
      title: "Integrate artifacts",
      objective: "Integrate completed lane evidence.",
      role: "integrator",
      dependsOn: ["inspect"],
      successCriteria: ["Integrated result is grounded in receipts."],
      expectedEvidence: ["society artifact"],
    },
  ],
});

const societyFirst = JSON.stringify({
  mode: "tree",
  rationale: "Integrate policy first, then publish.",
  nodes: [
    {
      id: "integrate",
      title: "Integrate policy",
      objective: "Integrate the orchestration policy.",
      role: "integrator",
      dependsOn: [],
      successCriteria: ["Policy is integrated."],
      expectedEvidence: ["society artifact"],
    },
    {
      id: "publish",
      title: "Publish result",
      objective: "Prepare the integrated result for review.",
      role: "coder",
      dependsOn: ["integrate"],
      successCriteria: ["Reviewable result exists."],
      expectedEvidence: ["publish diff"],
    },
  ],
});

const societyCoderDirect = JSON.stringify({
  mode: "tree",
  rationale: "Integrate policy, publish evidence, then coordinate the direct decision.",
  nodes: [
    {
      id: "integrate",
      title: "Integrate policy",
      objective: "Integrate the orchestration policy.",
      role: "integrator",
      lane: "society",
      dependsOn: [],
      successCriteria: ["Policy is integrated."],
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
    {
      id: "coordinate",
      title: "Coordinate direct decision",
      objective: "Coordinate the final direct decision from the lane evidence.",
      role: "owner",
      lane: "direct",
      dependsOn: ["publish"],
      successCriteria: ["Direct coordination is receipt-visible."],
      expectedEvidence: ["direct decision artifact"],
    },
  ],
});

const directFirst = JSON.stringify({
  mode: "tree",
  rationale: "Make a receipt-visible coordinator decision, then publish.",
  nodes: [
    {
      id: "answer",
      title: "Answer user",
      objective: "Answer from the gathered coordinator context.",
      role: "owner",
      lane: "direct",
      dependsOn: [],
      successCriteria: ["The answer is grounded in available evidence."],
      expectedEvidence: ["direct answer artifact"],
    },
    {
      id: "publish",
      title: "Publish result",
      objective: "Prepare the direct decision for review.",
      role: "coder",
      dependsOn: ["answer"],
      successCriteria: ["Reviewable result exists."],
      expectedEvidence: ["publish diff"],
    },
  ],
});

const thinFrontierTree = JSON.stringify({
  mode: "tree",
  rationale: "Inspect and implement the chat runtime.",
  nodes: [
    {
      id: "inspect",
      title: "Inspect",
      objective: "Inspect the current chat runtime.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["Context is identified."],
      expectedEvidence: ["file references"],
    },
    {
      id: "implement",
      title: "Implement",
      objective: "Implement the needed bridge.",
      role: "coder",
      lane: "coder",
      dependsOn: ["inspect"],
      successCriteria: ["Bridge is implemented."],
      expectedEvidence: ["diff and tests"],
    },
  ],
});

const partialOrganTree = JSON.stringify({
  mode: "tree",
  rationale: "Gather external context before final synthesis.",
  nodes: [
    {
      id: "external-research",
      title: "Gather external research",
      objective: "Gather current external context for the organism run.",
      role: "integrator",
      lane: "society",
      dependsOn: [],
      successCriteria: ["External context is captured."],
      expectedEvidence: ["web_search notes"],
    },
    {
      id: "synthesize",
      title: "Synthesize evidence",
      objective: "Synthesize the gathered context into a receipt-visible result.",
      role: "integrator",
      lane: "society",
      dependsOn: ["external-research"],
      successCriteria: ["Synthesis is captured."],
      expectedEvidence: ["synthesis artifact"],
    },
  ],
});

const partialOrganBackgroundTree = JSON.stringify({
  mode: "tree",
  rationale: "Gather external context, then synthesize.",
  nodes: [
    {
      id: "external-research",
      title: "Gather external research",
      objective: "Gather current external context for the organism run.",
      role: "researcher",
      lane: "researcher",
      dependsOn: [],
      successCriteria: ["External context is captured."],
      expectedEvidence: ["web_search notes"],
    },
    {
      id: "synthesize",
      title: "Synthesize evidence",
      objective: "Synthesize the gathered context into a receipt-visible result.",
      role: "integrator",
      lane: "society",
      dependsOn: ["external-research"],
      successCriteria: ["Synthesis is captured."],
      expectedEvidence: ["synthesis artifact"],
    },
  ],
});

function node(
  id: string,
  lane: ChatTaskPlanNode["lane"],
  role: ChatTaskPlanNode["role"],
  dependsOn: readonly string[] = [],
): ChatTaskPlanNode {
  return {
    id,
    title: id,
    objective: `${id} objective`,
    role,
    lane,
    dependsOn,
    successCriteria: [`${id} done`],
    expectedEvidence: [`${id} evidence`],
  };
}

function taskForNode(
  planNode: ChatTaskPlanNode,
  status: ChatBackgroundTask["status"],
  result: string,
  id = `bg-${planNode.id}`,
): ChatBackgroundTask {
  const origin = originForTaskPlanNode(ROOT_TASK, planNode);
  return {
    id,
    target: planNode.lane,
    task: planNode.objective,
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
        agent: planNode.lane,
        scope: planNode.lane === "coder" ? "all" : "read-only",
        task: planNode.objective,
        result,
        createdAt: "2026-06-29T00:00:01.000Z",
        carriedTurns: 1,
        origin,
      },
    } : {}),
  };
}

function routeSchemaDescription(tool: ReturnType<typeof createTaskTreeRunTool>): string {
  const schema = tool.inputSchema as JsonObject;
  const properties = schema.properties as Record<string, JsonObject>;
  return String(properties.route?.description ?? "");
}

function routeSchemaEnum(tool: ReturnType<typeof createTaskTreeRunTool>): readonly unknown[] {
  const schema = tool.inputSchema as JsonObject;
  const properties = schema.properties as Record<string, JsonObject>;
  return Array.isArray(properties.route?.enum) ? properties.route.enum : [];
}

describe("run_task_tree tool", () => {
  it("documents elastic as the default and society as the fixed-team route", () => {
    const tool = createTaskTreeRunTool({
      provider: fakeModel(backgroundFirst),
      getTasks: () => [],
      start: () => ({ ok: true, id: "unused", agent: "researcher", task: "unused", status: "running" }),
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

  it("a stop after a lane started says which lanes keep running, instead of implying nothing is", async () => {
    const controller = new AbortController();
    const tool = createTaskTreeRunTool({
      provider: fakeModel(backgroundFirst),
      getTasks: () => [],
      start: (spec) => {
        controller.abort(); // Esc right after the first lane launched
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });
    const stopped = tool.execute({ task: ROOT_TASK }, { signal: controller.signal } as never);
    await expect(stopped).rejects.toMatchObject({ name: "AbortError", startedTaskIds: ["bg-inspect"] });
    await expect(stopped).rejects.toThrow(
      /1 lane that had already started keeps running in the background \(bg-inspect\) — see \/tasks, or stop it with \/cancel-task <id>/,
    );
  });

  it("plans and dispatches a background-first tree in one call", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(backgroundFirst),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ task: ROOT_TASK }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "researcher", origin: { node: { id: "inspect" } } });
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_TREE_RUN_PROTOCOL,
      mode: "run",
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: { mode: "tree", startedCount: 1 },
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

  it("keeps partial organ coverage visible when one-call run parks after dispatch", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(partialOrganBackgroundTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-external-research", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ task: ROOT_TASK }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 1,
        laneMix: {
          nodeCount: 2,
          backgroundLaneCount: 1,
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
    expect(JSON.stringify(out.nextActions)).toContain("direct lane evidence");
    expect(JSON.stringify(out.nextActions)).toContain("Organ coverage is partial");
    expect(JSON.stringify(out.nextActions)).toContain("do not claim full-stack Omega organism coverage");
    expect(JSON.stringify(out.nextActions)).toContain("runtime organs");
  });

  it("waits after a fast background wave and drives the tree to completion", async () => {
    const inspect = node("inspect", "researcher", "researcher");
    const integrate = node("integrate", "society", "integrator", ["inspect"]);
    const liveTasks: ChatBackgroundTask[] = [];
    const waits: number[] = [];
    const elasticPrompts: string[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(backgroundFirst),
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
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
        liveTasks.splice(0, liveTasks.length, taskForNode(inspect, "done", "inspection done", "bg-inspect"));
      },
      start: (spec) => {
        liveTasks.push(taskForNode(inspect, "running", "inspection running", "bg-inspect"));
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: (input) => {
        elasticPrompts.push(input.text);
        return { deliverable: true, text: "integrated by elastic" };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        expect(artifact.node.id).toBe(integrate.id);
        liveTasks.push(taskForNode(integrate, "done", "integrated by elastic", "bg-integrate"));
        return { ok: true, taskId: "bg-integrate", artifactId: "artifact-bg-integrate", inspectCommand: "/task bg-integrate" };
      },
    });

    const out = await tool.execute({ task: ROOT_TASK, waitMs: 25, maxSteps: 3 }, {} as never) as Record<string, unknown>;

    expect(waits).toEqual([25]);
    expect(elasticPrompts).toHaveLength(1);
    expect(out).toMatchObject({
      ok: true,
      phase: "drive",
      stopReason: "drive_complete",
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
      dispatch: { mode: "tree", startedCount: 1 },
      drive: {
        complete: true,
        stepCount: 1,
        finalStatus: {
          counts: { total: 2, done: 2, remaining: 0 },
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
    });
  });

  it("keeps partial organ coverage visible through one-call drive completion", async () => {
    const liveTasks: ChatBackgroundTask[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(partialOrganTree),
      getTasks: () => liveTasks,
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ deliverable: true, text: "external research complete" }),
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        liveTasks.push(taskForNode(artifact.node, "done", "external research complete", "bg-external-research"));
        return {
          ok: true,
          taskId: "bg-external-research",
          artifactId: "artifact-bg-external-research",
          inspectCommand: "/task bg-external-research",
        };
      },
    });

    const out = await tool.execute({ task: ROOT_TASK, maxSteps: 2 }, {} as never) as Record<string, unknown>;

    expect(out).toMatchObject({
      ok: true,
      phase: "drive",
      stopReason: "drive_complete",
      drive: {
        complete: true,
        finalStatus: {
          laneMix: {
            nodeCount: 2,
            backgroundLaneCount: 0,
            societyLaneCount: 2,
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
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Lane mix is partial");
    expect(JSON.stringify(out.nextActions)).toContain("background and direct lane evidence");
    expect(JSON.stringify(out.nextActions)).toContain("Organ coverage is partial");
    expect(JSON.stringify(out.nextActions)).toContain("do not claim full-stack Omega organism coverage");
    expect(JSON.stringify(out.nextActions)).toContain("runtime organs");
  });

  it("drives a society-first tree into the next unblocked background lane", async () => {
    const integrate = node("integrate", "society", "integrator");
    const publish = node("publish", "coder", "coder", ["integrate"]);
    const liveTasks: ChatBackgroundTask[] = [];
    const starts: BackgroundTaskToolStartSpec[] = [];
    const elasticPrompts: string[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(societyFirst),
      getTasks: () => liveTasks,
      start: (spec) => {
        starts.push(spec);
        liveTasks.push(taskForNode(publish, "running", "publishing", "bg-publish"));
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: (input) => {
        elasticPrompts.push(input.text);
        return { deliverable: true, text: "integrated by elastic" };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        liveTasks.push(taskForNode(integrate, "done", "integrated by elastic", "bg-integrate"));
        return { ok: true, taskId: "bg-integrate", artifactId: "artifact-bg-integrate", inspectCommand: "/task bg-integrate" };
      },
    });

    const out = await tool.execute({ task: ROOT_TASK, maxSteps: 3 }, {} as never) as Record<string, unknown>;

    expect(elasticPrompts).toHaveLength(1);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "coder", origin: { node: { id: "publish" } } });
    expect(out).toMatchObject({
      ok: true,
      phase: "drive",
      stopReason: "drive_background_started",
      dispatch: { mode: "tree", startedCount: 0 },
      drive: {
        stepCount: 2,
        finalStatus: {
          counts: { total: 2, done: 1, running: 1 },
          running: ["publish"],
        },
      },
    });
  });

  it("waits after a drive-started background lane and continues quick direct nodes", async () => {
    const publish = node("publish", "coder", "coder", ["integrate"]);
    const liveTasks: ChatBackgroundTask[] = [];
    const starts: BackgroundTaskToolStartSpec[] = [];
    const waits: number[] = [];
    const elasticPrompts: string[] = [];
    const directPrompts: string[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(societyCoderDirect),
      getTasks: () => liveTasks,
      waitForRunningTasks: async (ms) => {
        waits.push(ms);
        const index = liveTasks.findIndex((task) => task.id === "bg-publish");
        if (index >= 0) {
          liveTasks.splice(index, 1, taskForNode(publish, "done", "published quickly", "bg-publish"));
        }
      },
      start: (spec) => {
        starts.push(spec);
        liveTasks.push(taskForNode(publish, "running", "publishing", "bg-publish"));
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: (input) => {
        elasticPrompts.push(input.text);
        return { deliverable: true, text: "integrated by elastic" };
      },
      runDirect: (input) => {
        directPrompts.push(input.task);
        return { completion: "complete", text: JSON.stringify({ protocol: "omega-chat-direct-decision/v1", status: "complete", decision: "coordinated directly",
          evidenceUsed: input.node.dependsOn.map((nodeId) => ({ nodeId, summary: "Completed dependency artifact." })), remainingRisks: [], nextActions: [] }) };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        const result = artifact.node.id === "coordinate" ? "coordinated directly" : "integrated by elastic";
        liveTasks.push(taskForNode(artifact.node, "done", result, `bg-${artifact.node.id}`));
        return { ok: true, taskId: `bg-${artifact.node.id}`, artifactId: `artifact-bg-${artifact.node.id}`, inspectCommand: `/task bg-${artifact.node.id}` };
      },
    });

    const out = await tool.execute({ task: ROOT_TASK, waitMs: 25, maxSteps: 4 }, {} as never) as Record<string, unknown>;

    expect(waits).toEqual([25]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "coder", origin: { node: { id: "publish" } } });
    expect(elasticPrompts).toHaveLength(1);
    expect(directPrompts).toHaveLength(1);
    expect(directPrompts[0]).toContain("Task-tree direct node coordinate");
    expect(out).toMatchObject({
      ok: true,
      phase: "drive",
      stopReason: "drive_complete",
      dispatch: {
        mode: "tree",
        startedCount: 0,
        nodes: [
          { id: "integrate", lane: "society", dependsOn: [] },
          { id: "publish", lane: "coder", dependsOn: ["integrate"] },
          { id: "coordinate", lane: "direct", dependsOn: ["publish"] },
        ],
      },
      drive: {
        complete: true,
        stepCount: 3,
        steps: [
          { index: 1, phase: "elastic", result: { result: { node: { id: "integrate", lane: "society" } } } },
          { index: 2, phase: "background", result: { result: { started: [{ nodeId: "publish", lane: "coder" }] } } },
          { index: 3, phase: "direct", result: { result: { node: { id: "coordinate", lane: "direct" } } } },
        ],
        finalStatus: {
          counts: { total: 3, done: 3, remaining: 0 },
        },
      },
    });
  });

  it("preserves and drives a direct-first tree through the one-call organism path", async () => {
    const answer = node("answer", "direct", "owner");
    const publish = node("publish", "coder", "coder", ["answer"]);
    const liveTasks: ChatBackgroundTask[] = [];
    const starts: BackgroundTaskToolStartSpec[] = [];
    const directPrompts: string[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(directFirst),
      getTasks: () => liveTasks,
      start: (spec) => {
        starts.push(spec);
        liveTasks.push(taskForNode(publish, "running", "publishing", "bg-publish"));
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      runDirect: (input) => {
        directPrompts.push(input.task);
        return { completion: "complete", text: JSON.stringify({ protocol: "omega-chat-direct-decision/v1", status: "complete", decision: "direct answer artifact",
          evidenceUsed: input.node.dependsOn.map((nodeId) => ({ nodeId, summary: "Completed dependency artifact." })), remainingRisks: [], nextActions: [] }) };
      },
      delegate: () => ({ ok: true }),
      recordArtifact: (artifact) => {
        expect(artifact.node.id).toBe("answer");
        expect(artifact.node.lane).toBe("direct");
        liveTasks.push(taskForNode(answer, "done", "direct answer artifact", "bg-answer"));
        return { ok: true, taskId: "bg-answer", artifactId: "artifact-bg-answer", inspectCommand: "/task bg-answer" };
      },
    });

    const out = await tool.execute({ task: ROOT_TASK, maxSteps: 3 }, {} as never) as Record<string, unknown>;

    expect(directPrompts).toHaveLength(1);
    expect(directPrompts[0]).toContain("Task-tree direct node answer");
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({ agentId: "coder", origin: { node: { id: "publish" } } });
    expect(out).toMatchObject({
      ok: true,
      phase: "drive",
      stopReason: "drive_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 0,
        nodes: [
          { id: "answer", role: "owner", lane: "direct", dependsOn: [] },
          { id: "publish", role: "coder", lane: "coder", dependsOn: ["answer"] },
        ],
      },
      drive: {
        stepCount: 2,
        steps: [
          { phase: "direct", result: { result: { node: { id: "answer", lane: "direct" } } } },
          { phase: "background", result: { result: { started: [{ nodeId: "publish", lane: "coder" }] } } },
        ],
        finalStatus: {
          counts: { total: 2, done: 1, running: 1 },
          running: ["publish"],
        },
      },
    });
  });

  it("surfaces nested direct-runner-unavailable actions from one-call runs", async () => {
    const elasticPrompts: string[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(directFirst),
      getTasks: () => [],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: (input) => {
        elasticPrompts.push(input.text);
        return { text: "unexpected" };
      },
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({ task: ROOT_TASK, maxSteps: 2 }, {} as never) as JsonObject;

    expect(elasticPrompts).toEqual([]);
    expect(out).toMatchObject({
      ok: false,
      phase: "drive",
      stopReason: "drive_step_failed",
      drive: {
        stopReason: "step_failed",
        steps: [
          {
            phase: "idle",
            result: {
              result: {
                reason: "direct_runner_not_available",
              },
            },
          },
        ],
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("Attach run_task_tree_direct support");
    expect(JSON.stringify(out.nextActions)).toContain("Do not route direct coordinator nodes through run_task_tree_elastic");
  });

  it("uses organism-entry planning intent to avoid a single-path collapse", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One summary should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Explore all local Omega chat features and produce an integration map.",
      planningIntent: "organism_entry",
      complexitySignals: ["local feature/component inventory"],
      workstreamContract: organismEntryWorkstreamContract() as unknown as JsonObject,
    }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      agentId: "researcher",
      origin: { node: { id: "inspect", lane: "researcher" } },
    });
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 1,
        deferredCount: 2,
        planningContext: {
          workstreamContract: expect.objectContaining({
            protocol: "omega-chat-organism-workstream-contract/v0",
            parallelRoadmapRun: expect.objectContaining({
              roadmapNodeId: "roadmap-workstream",
              runStatusNodeId: "benchmark-workstream",
            }),
          }),
        },
      },
      continuationHint: {
        eventNames: ["task-tree:background:done", "background:done"],
      },
    });
    expect(JSON.stringify(out.nextActions)).toContain("workstream contract");
    expect(JSON.stringify(out.nextActions)).toContain("roadmap-workstream+benchmark-workstream");
    expect(JSON.stringify(out.nextActions)).toContain("no benchmark modules");
  });

  it("recovers organism-entry planning from cyclic provider trees before dispatch", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const cyclicTree = JSON.stringify({
      mode: "tree",
      rationale: "Explore and map capabilities, but with bad dependencies.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: ["capabilities"],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(cyclicTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Explore all local Omega chat features and produce an integration map.",
      planningIntent: "organism_entry",
      complexitySignals: ["local feature/component inventory"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
        readonly waves?: readonly (readonly string[])[];
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["integrate", "integrator", "society", ["capabilities"]],
    ]);
  });

  it("preserves augmented frontier lane mix in one-call run_task_tree dispatch", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(thinFrontierTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 1,
        deferredCount: 4,
        rationale: expect.stringContaining("frontier organism-entry lane mix"),
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "implement", role: "coder", lane: "coder", dependsOn: ["inspect"] },
          { id: "review", role: "reviewer", lane: "coder", dependsOn: ["implement"] },
          { id: "coordinate", role: "owner", lane: "direct", dependsOn: ["review"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["coordinate"] },
        ],
      },
    });
  });

  it("uses organism-entry environment snapshots when fallback has no explicit capability signal", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One response should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Use the active Omega capability stack to handle this.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
      ].join("\n"),
    }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      dispatch: {
        mode: "tree",
        startedCount: 1,
        deferredCount: 2,
        planningContext: {
          planningIntent: "organism_entry",
          environmentSnapshot: expect.stringContaining("Available Omega capability stack"),
        },
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "capabilities", role: "memory_steward", lane: "society", dependsOn: ["inspect"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["capabilities"] },
        ],
      },
    });
  });

  it("preserves incomplete organism_status preflight audit constraints in dispatch nodes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One response should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const environmentSnapshot = [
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

    const out = await tool.execute({
      task: "Use the active Omega capability stack to handle this.",
      planningIntent: "organism_entry",
      environmentSnapshot,
    }, {} as never) as {
      readonly preflightAudit?: {
        readonly clean?: boolean;
        readonly fullCapabilityVisible?: string;
        readonly statusOrgansReady?: string;
        readonly missingStatusOrgans?: readonly string[];
        readonly nextActions?: readonly string[];
      };
      readonly nextActions?: readonly string[];
      readonly dispatch?: {
        readonly preflightAudit?: {
          readonly clean?: boolean;
          readonly fullCapabilityVisible?: string;
        };
        readonly nodes?: Array<{
          readonly id?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
        readonly planningContext?: { readonly environmentSnapshot?: string };
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.preflightAudit).toMatchObject({
      clean: false,
      fullCapabilityVisible: "no",
      statusOrgansReady: "no",
      missingStatusOrgans: ["realtime_status"],
      nextActions: [
        "Do not claim full Omega organism integration until these status organs are visible: realtime_status.",
      ],
    });
    expect(out.dispatch?.preflightAudit).toMatchObject({
      clean: false,
      fullCapabilityVisible: "no",
    });
    expect(JSON.stringify(out.nextActions)).toContain("organism_status preflight audit is incomplete");
    expect(JSON.stringify(out.nextActions)).toContain("Next action: Do not claim full Omega organism integration until these status organs are visible: realtime_status.");
    expect(JSON.stringify(out.nextActions)).toContain("Do not claim full Omega organism readiness");
    expect(out.dispatch?.planningContext?.environmentSnapshot).toContain("Latest organism_status preflight audit");
    const capabilityNode = out.dispatch?.nodes?.find((node) => node.id === "capabilities");
    expect(capabilityNode?.objective).toContain("organism_status preflight audit constraints");
    expect(capabilityNode?.objective).toContain("full capability visible: no");
    expect(capabilityNode?.objective).toContain("status organs ready: no; missing: realtime_status");
    expect(capabilityNode?.objective).toContain("three-lane tools ready: unknown");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("False, unknown, or missing organism_status preflight fields");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("organism_status preflight audit constraints");
  });

  it("preserves latest workflow organism evidence in dispatch capability nodes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One response should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const environmentSnapshot = [
      "Latest workflow organism evidence for this organism turn:",
      "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence yes.",
    ].join("\n");

    const out = await tool.execute({
      task: "Use prior organism evidence and continue only the remaining gaps.",
      planningIntent: "organism_entry",
      environmentSnapshot,
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
        readonly planningContext?: { readonly environmentSnapshot?: string };
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.planningContext?.environmentSnapshot).toContain("Latest workflow organism evidence");
    const capabilityNode = out.dispatch?.nodes?.find((node) => node.id === "capabilities");
    expect(capabilityNode?.objective).toContain("Reuse latest workflow organism evidence");
    expect(capabilityNode?.objective).toContain("connector apps mapped 1");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Latest workflow organism evidence is reused");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("latest workflow organism evidence reuse summary");
  });

  it("dispatches thin tree plans with missing final synthesis coverage added", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const thinTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect the connected request and implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the connected app request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Use the connected app context.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(thinTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Use connected GitHub and Drive tools to triage Omega's project context.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: github (github-mcp_search_repos); google-drive (google_drive_search).",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect", "capabilities"]],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const coordinateNode = out.dispatch?.nodes?.find((node) => node.id === "coordinate");
    const integrateNode = out.dispatch?.nodes?.find((node) => node.id === "integrate");
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("github (github-mcp_search_repos); google-drive (google_drive_search)");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis preserves connector app-tool evidence");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response connector app-tool evidence summary");
    }
  });

  it("dispatches capped parsed trees with final synthesis coverage added beyond the planner cap", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const cappedTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, fan out, review, and publish.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the connected capability stack.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "research-a",
          title: "Research A",
          objective: "Gather local project context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: ["capabilities"],
        },
        {
          id: "research-b",
          title: "Research B",
          objective: "Gather connected app context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: ["capabilities"],
        },
        {
          id: "implement-a",
          title: "Implement A",
          objective: "Implement the local wiring.",
          role: "coder",
          lane: "coder",
          dependsOn: ["research-a"],
        },
        {
          id: "implement-b",
          title: "Implement B",
          objective: "Implement the connected app wiring.",
          role: "coder",
          lane: "coder",
          dependsOn: ["research-b"],
        },
        {
          id: "review",
          title: "Review",
          objective: "Review implementation evidence.",
          role: "reviewer",
          lane: "coder",
          dependsOn: ["implement-a", "implement-b"],
        },
        {
          id: "publish",
          title: "Publish",
          objective: "Prepare the final user-visible result.",
          role: "coder",
          lane: "coder",
          dependsOn: ["review"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(cappedTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Use connected GitHub and Drive tools with the full Omega work breakdown.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: github (github-mcp_search_repos); google-drive (google_drive_search).",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.nodes?.map((node) => node.id)).toEqual([
      "inspect",
      "capabilities",
      "research-a",
      "research-b",
      "implement-a",
      "implement-b",
      "review",
      "publish",
      "coordinate",
      "integrate",
    ]);
    const coordinateNode = out.dispatch?.nodes?.find((node) => node.id === "coordinate");
    const integrateNode = out.dispatch?.nodes?.find((node) => node.id === "integrate");
    expect(coordinateNode?.dependsOn).toEqual(["publish"]);
    expect(integrateNode?.dependsOn).toEqual(["coordinate"]);
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("github (github-mcp_search_repos); google-drive (google_drive_search)");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response connector app-tool evidence summary");
    }
  });

  it("dispatches model-authored capability nodes with augmented environment evidence", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithCapabilityNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect context, map capabilities, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the evidence.",
          role: "integrator",
          lane: "society",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithCapabilityNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Continue Omega using the current organism evidence.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: github (github-mcp_search_repos).",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence yes.",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.nodes?.map((node) => node.id)).toEqual(["inspect", "capabilities", "coordinate", "integrate"]);
    const coordinateNode = out.dispatch?.nodes?.find((node) => node.id === "coordinate");
    const integrateNode = out.dispatch?.nodes?.find((node) => node.id === "integrate");
    expect(coordinateNode?.dependsOn).toEqual(["capabilities"]);
    expect(integrateNode?.dependsOn).toEqual(["coordinate"]);
    const capabilityNode = out.dispatch?.nodes?.find((node) => node.id === "capabilities");
    expect(capabilityNode?.objective).toContain("connector app-tool mapping");
    expect(capabilityNode?.objective).toContain("github (github-mcp_search_repos)");
    expect(capabilityNode?.objective).toContain("Reuse latest workflow organism evidence");
    expect(capabilityNode?.objective).toContain("connector apps mapped 1");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Visible app-specific connector tools");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Latest workflow organism evidence is reused");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("connector app-tool map");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("latest workflow organism evidence reuse summary");
  });

  it("dispatches model-authored capability nodes with augmented orchestration lane evidence", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithCapabilityNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect context, map capabilities, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the evidence.",
          role: "integrator",
          lane: "society",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithCapabilityNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Use all Omega lanes, memory, task-tree, and society synthesis for this chat task.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree, task_tree_receipts.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task, inspect_background_tasks.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic, delegate_to_society.",
        "- memory: recall and write durable context. Tools: recall, remember, forget.",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    const capabilityNode = out.dispatch?.nodes?.find((node) => node.id === "capabilities");
    expect(capabilityNode?.objective).toContain("organism control-plane evidence");
    expect(capabilityNode?.objective).toContain("organism_status");
    expect(capabilityNode?.objective).toContain("task-tree orchestration evidence");
    expect(capabilityNode?.objective).toContain("run_task_tree, drive_task_tree, task_tree_receipts");
    expect(capabilityNode?.objective).toContain("background-lane evidence");
    expect(capabilityNode?.objective).toContain("start_background_task, inspect_background_tasks");
    expect(capabilityNode?.objective).toContain("society/direct synthesis evidence");
    expect(capabilityNode?.objective).toContain("run_task_tree_elastic, delegate_to_society");
    expect(capabilityNode?.objective).toContain("memory evidence");
    expect(capabilityNode?.objective).toContain("recall, remember, forget");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Visible task-tree orchestration tools");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Visible background-lane tools");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Visible society/direct synthesis tools");
    expect(capabilityNode?.successCriteria?.join(" ")).toContain("Visible memory tools");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("task-tree orchestration map");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("background-lane distribution map");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("society/direct synthesis map");
    expect(capabilityNode?.expectedEvidence?.join(" ")).toContain("memory capability map");
  });

  it("dispatches final coordinator and integrator nodes with organism readiness evidence", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithFinalNodes = JSON.stringify({
      mode: "tree",
      rationale: "Inspect context, map capabilities, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final direct decision.",
          role: "owner",
          lane: "direct",
          dependsOn: ["capabilities"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithFinalNodes),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Finalize the Omega chat organism answer without overclaiming readiness.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
        "- workspace evidence: inspect files, search code, run commands, and gather local proof before editing or claiming progress. Tools: file_search, read_file, terminal_exec.",
        "- tool discovery and MCP/platform: discover available tools and use connected MCP/platform surfaces. Tools: tooling_status, tool_search, mcp_list.",
        "- browser driver: open pages, inspect DOM/text/screenshots, and perform governed click/type/navigation workflows. Tools: browser_open, browser_screenshot.",
        "- task-tree orchestration: run_task_tree, run_task_tree_plan, task_tree_status, task_tree_receipts, drive_task_tree.",
        "- background lanes: start_background_task, inspect_background_task, merge_background_task for researcher/coder team distribution.",
        "- society/direct synthesis: elastic fork-join and delegated society lanes. Tools: run_task_tree_elastic, delegate_to_society.",
        "- memory: durable context, recall, write, and forget controls. Tools: recall, remember, forget.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
        "- component/release audit: inspect local component wiring and release proof. Tools: component_status.",
        "- scheduling and safety: continuation, approval, and sandbox checks. Tools: safety_status, schedule_task.",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes full; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence yes.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
        "- three-lane tools ready: unknown.",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    const nodes = out.dispatch?.nodes ?? [];
    const coordinate = nodes.find((node) => node.id === "coordinate");
    const integrate = nodes.find((node) => node.id === "integrate");
    for (const node of [coordinate, integrate]) {
      expect(node?.objective).toContain("Carry latest workflow organism evidence into final synthesis");
      expect(node?.objective).toContain("connector apps mapped 1");
      expect(node?.objective).toContain("Carry organism_status preflight constraints into final synthesis");
      expect(node?.objective).toContain("status organs ready: no; missing: safety_status");
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("slack (slack_post_message)");
      expect(node?.objective).toContain("Carry workspace evidence into final synthesis");
      expect(node?.objective).toContain("file_search, read_file, terminal_exec");
      expect(node?.objective).toContain("Carry tool-discovery/MCP evidence into final synthesis");
      expect(node?.objective).toContain("tooling_status, tool_search, mcp_list");
      expect(node?.objective).toContain("Carry browser-driver evidence into final synthesis");
      expect(node?.objective).toContain("browser_open, browser_screenshot");
      expect(node?.objective).toContain("Carry task-tree orchestration evidence into final synthesis");
      expect(node?.objective).toContain("run_task_tree, run_task_tree_plan");
      expect(node?.objective).toContain("Carry background-lane distribution evidence into final synthesis");
      expect(node?.objective).toContain("start_background_task");
      expect(node?.objective).toContain("Carry society/direct synthesis evidence into final synthesis");
      expect(node?.objective).toContain("run_task_tree_elastic, delegate_to_society");
      expect(node?.objective).toContain("Carry memory evidence into final synthesis");
      expect(node?.objective).toContain("recall, remember, forget");
      expect(node?.objective).toContain("Carry framework/tool-forge evidence into final synthesis");
      expect(node?.objective).toContain("framework_status, forge_tool");
      expect(node?.objective).toContain("Carry realtime/session-continuity evidence into final synthesis");
      expect(node?.objective).toContain("realtime_status");
      expect(node?.objective).toContain("Carry component/release-audit evidence into final synthesis");
      expect(node?.objective).toContain("component_status");
      expect(node?.objective).toContain("Carry scheduling/safety evidence into final synthesis");
      expect(node?.objective).toContain("safety_status, schedule_task");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis reuses latest workflow organism evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names unresolved preflight constraints");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis preserves connector app-tool evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names workspace inspection evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names tool-discovery/MCP evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names browser-driver evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names task-tree planning");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names background-lane evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names society/direct synthesis evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names memory recall");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names framework/tool-forge evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names realtime/session-continuity evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names component/release-audit evidence");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names scheduling/safety evidence");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response organism-evidence summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response preflight constraint summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response connector app-tool evidence summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response workspace evidence summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response tool-discovery/MCP summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response browser-driver summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response task-tree orchestration summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response background-lane distribution summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response society/direct synthesis summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response memory evidence summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response framework/tool-forge summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response realtime/session-continuity summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response component/release-audit summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response scheduling/safety summary");
    }
  });

  it("dispatches model-authored final coordinators on the direct lane when lane is omitted", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithFinalOwnerWithoutLane = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithFinalOwnerWithoutLane),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so final coordination uses the direct lane.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct final lane repair");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches model-authored final integrators on the society lane when lane is wrong", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithFinalIntegratorOnCoderLane = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "coder",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithFinalIntegratorOnCoderLane),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so final society synthesis stays in the society lane.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("society final lane repair");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches missing society integration when parsed trees only have direct final synthesis", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const directOnlyFinalTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, then coordinate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the connected capability stack.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final direct decision.",
          role: "owner",
          lane: "direct",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(directOnlyFinalTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Use connected Slack tools and finish with full Omega synthesis.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["coordinate", "owner", "direct", ["capabilities"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const coordinate = out.dispatch?.nodes?.find((node) => node.id === "coordinate");
    const integrate = out.dispatch?.nodes?.find((node) => node.id === "integrate");
    for (const node of [coordinate, integrate]) {
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.objective).toContain("slack (slack_post_message)");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response connector app-tool evidence summary");
    }
  });

  it("dispatches review nodes with concrete readiness and safety guardrails", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithReviewNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, review, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current request.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the required runtime change.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "review",
          title: "Review",
          objective: "Review verification evidence.",
          role: "reviewer",
          lane: "coder",
          dependsOn: ["implement"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["review"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithReviewNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Review Omega readiness before claiming the chat organism is complete.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes partial; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence no.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    const reviewNode = out.dispatch?.nodes?.find((node) => node.id === "review");
    expect(reviewNode?.objective).toContain("Check latest workflow organism evidence");
    expect(reviewNode?.objective).toContain("full organism evidence no");
    expect(reviewNode?.objective).toContain("Check organism_status preflight constraints");
    expect(reviewNode?.objective).toContain("status organs ready: no; missing: safety_status");
    expect(reviewNode?.objective).toContain("Check connector app-tool evidence");
    expect(reviewNode?.objective).toContain("slack (slack_post_message)");
    expect(reviewNode?.objective).toContain("Check scheduling/safety evidence");
    expect(reviewNode?.objective).toContain("schedule_task, safety_status");
    expect(reviewNode?.objective).toContain("Check component/release audit evidence");
    expect(reviewNode?.objective).toContain("component_status");
    expect(reviewNode?.successCriteria?.join(" ")).toContain("Review compares completion claims");
    expect(reviewNode?.successCriteria?.join(" ")).toContain("Review blocks full-readiness claims");
    expect(reviewNode?.successCriteria?.join(" ")).toContain("Review confirms scheduling");
    expect(reviewNode?.expectedEvidence?.join(" ")).toContain("review organism-evidence comparison");
    expect(reviewNode?.expectedEvidence?.join(" ")).toContain("review preflight-constraint finding");
    expect(reviewNode?.expectedEvidence?.join(" ")).toContain("review component/release audit finding");
  });

  it("dispatches parallel roadmap and benchmark fallback with organism evidence guardrails", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One status note should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Can we have 2 things in parallel, working on the Omega roadmap and the terminal bench run without overclaiming parser progress.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- workspace evidence: inspect files, search code, run commands, and gather local proof before editing or claiming progress. Tools: file_search, read_file, terminal_exec.",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message).",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "Latest workflow organism evidence for this organism turn:",
        "- latest workflow organism evidence: lanes partial; organs full; control plane yes; society evidence yes; connector apps mapped 1; full organism evidence no.",
        "Latest organism_status preflight audit for this organism turn:",
        "- full capability visible: no.",
        "- status organs ready: no; missing: safety_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    const nodes = out.dispatch?.nodes ?? [];
    const inspectNode = nodes.find((node) => node.id === "inspect");
    const reviewNode = nodes.find((node) => node.id === "review");
    const coordinateNode = nodes.find((node) => node.id === "coordinate");
    const integrateNode = nodes.find((node) => node.id === "integrate");
    expect(inspectNode?.objective).toContain("Include workspace evidence");
    expect(inspectNode?.objective).toContain("file_search, read_file, terminal_exec");
    expect(reviewNode?.objective).toContain("Check latest workflow organism evidence");
    expect(reviewNode?.objective).toContain("full organism evidence no");
    expect(reviewNode?.objective).toContain("Check scheduling/safety evidence");
    expect(reviewNode?.objective).toContain("schedule_task, safety_status");
    expect(reviewNode?.objective).toContain("Check component/release audit evidence");
    expect(reviewNode?.objective).toContain("component_status");
    expect(reviewNode?.successCriteria?.join(" ")).toContain("Review blocks full-readiness claims");
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry latest workflow organism evidence into final synthesis");
      expect(node?.objective).toContain("connector apps mapped 1");
      expect(node?.objective).toContain("Carry organism_status preflight constraints into final synthesis");
      expect(node?.objective).toContain("status organs ready: no; missing: safety_status");
      expect(node?.objective).toContain("Carry connector app-tool evidence into final synthesis");
      expect(node?.successCriteria?.join(" ")).toContain("Final synthesis names unresolved preflight constraints");
    }
  });

  it("dispatches thin parallel roadmap and benchmark trees as workstream lanes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const thinParallelTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and update the parallel work.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current roadmap and run state.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the requested parallel update.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(thinParallelTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Can we have 2 things in parallel, working on the Omega roadmap and the terminal bench run without overclaiming parser progress.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly dependsOn?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("thin tree");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities", "roadmap-workstream", "benchmark-workstream"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    const nodes = out.dispatch?.nodes ?? [];
    const roadmapNode = nodes.find((node) => node.id === "roadmap-workstream");
    const benchmarkNode = nodes.find((node) => node.id === "benchmark-workstream");
    const reviewNode = nodes.find((node) => node.id === "review");
    expect(roadmapNode?.dependsOn).toEqual(["inspect"]);
    expect(benchmarkNode?.dependsOn).toEqual(["inspect"]);
    expect(benchmarkNode?.objective).toContain("not benchmark-specific decomposition modules");
    expect(benchmarkNode?.expectedEvidence?.join(" ")).toContain("command output");
    expect(reviewNode?.dependsOn).toEqual(["roadmap-workstream", "benchmark-workstream", "capabilities"]);
  });

  it("dispatches parallel roadmap and benchmark fallback through runtime organs when visible", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One parallel update should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Can we have 2 things in parallel, working on the Omega roadmap and the benchmark run while checking realtime and framework organs.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "parallel roadmap and benchmark workstreams",
        "roadmap, handoff, or acceptance-proof work",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly dependsOn?: readonly string[];
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["runtime-organs"],
      ["roadmap-workstream", "benchmark-workstream"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    const nodes = out.dispatch?.nodes ?? [];
    const runtimeNode = nodes.find((node) => node.id === "runtime-organs");
    const roadmapNode = nodes.find((node) => node.id === "roadmap-workstream");
    const benchmarkNode = nodes.find((node) => node.id === "benchmark-workstream");
    const reviewNode = nodes.find((node) => node.id === "review");
    expect(runtimeNode?.objective).toContain("framework/tool-forge evidence");
    expect(runtimeNode?.objective).toContain("framework_status, forge_tool, improve_tool");
    expect(runtimeNode?.objective).toContain("realtime/session-continuity evidence");
    expect(runtimeNode?.objective).toContain("realtime_status");
    expect(roadmapNode?.dependsOn).toEqual(["runtime-organs"]);
    expect(benchmarkNode?.dependsOn).toEqual(["runtime-organs"]);
    expect(reviewNode?.dependsOn).toEqual(["roadmap-workstream", "benchmark-workstream", "capabilities", "runtime-organs"]);
  });

  it("dispatches model-authored inspect nodes with augmented inspection evidence", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithInspectNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect the request, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect context",
          objective: "Inspect the current Omega chat context.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed chat runtime change.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithInspectNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Audit the full Omega chat setup before claiming it can do any task.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- workspace evidence: inspect files, search code, run commands, and gather local proof before editing or claiming progress. Tools: file_search, read_file, terminal_exec.",
        "- tool discovery and MCP/platform: discover available tools and use connected MCP/platform surfaces when current external context is needed. Tools: tooling_status, tool_search, mcp_list.",
        "- browser driver: open pages, inspect DOM/text/screenshots, and perform governed click/type/navigation workflows. Tools: browser_open, browser_screenshot.",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.nodes?.map((node) => node.id)).toEqual(expect.arrayContaining(["inspect", "implement"]));
    const inspectNode = out.dispatch?.nodes?.find((node) => node.id === "inspect");
    expect(inspectNode?.objective).toContain("workspace evidence");
    expect(inspectNode?.objective).toContain("file_search, read_file, terminal_exec");
    expect(inspectNode?.objective).toContain("tool-discovery/MCP evidence");
    expect(inspectNode?.objective).toContain("tooling_status, tool_search, mcp_list");
    expect(inspectNode?.objective).toContain("browser-driver evidence");
    expect(inspectNode?.objective).toContain("browser_open, browser_screenshot");
    expect(inspectNode?.objective).toContain("component/release-audit evidence");
    expect(inspectNode?.objective).toContain("component_status");
    expect(inspectNode?.objective).toContain("scheduling/safety evidence");
    expect(inspectNode?.objective).toContain("schedule_task, safety_status");
    expect(inspectNode?.successCriteria?.join(" ")).toContain("Visible workspace inspection tools");
    expect(inspectNode?.successCriteria?.join(" ")).toContain("Visible browser-driver tools");
    expect(inspectNode?.successCriteria?.join(" ")).toContain("Visible scheduling and safety tools");
    expect(inspectNode?.expectedEvidence?.join(" ")).toContain("workspace evidence map");
    expect(inspectNode?.expectedEvidence?.join(" ")).toContain("browser-driver evidence map");
    expect(inspectNode?.expectedEvidence?.join(" ")).toContain("scheduling/safety evidence");
  });

  it("dispatches model-authored runtime nodes with augmented runtime organ evidence", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithRuntimeNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capability/runtime surfaces, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capability stack",
          objective: "Map the organism_status control plane for this request.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "runtime-organs",
          title: "Map runtime organs",
          objective: "Map runtime organs for the chat runtime.",
          role: "critic",
          lane: "society",
          dependsOn: ["capabilities"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the runtime wiring.",
          role: "coder",
          lane: "coder",
          dependsOn: ["runtime-organs"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithRuntimeNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Wire framework forge and realtime session continuity into Omega chat runtime.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts).toHaveLength(1);
    expect(out.dispatch?.nodes?.map((node) => node.id)).toEqual([
      "inspect",
      "capabilities",
      "runtime-organs",
      "implement",
      "coordinate",
      "integrate",
    ]);
    const runtimeNode = out.dispatch?.nodes?.find((node) => node.id === "runtime-organs");
    expect(runtimeNode?.objective).toContain("framework/tool-forge evidence");
    expect(runtimeNode?.objective).toContain("framework_status, forge_tool, improve_tool");
    expect(runtimeNode?.objective).toContain("realtime/session-continuity evidence");
    expect(runtimeNode?.objective).toContain("realtime_status");
    expect(runtimeNode?.successCriteria?.join(" ")).toContain("Visible framework/tool-forge tools");
    expect(runtimeNode?.successCriteria?.join(" ")).toContain("Visible realtime/session-continuity tools");
    expect(runtimeNode?.expectedEvidence?.join(" ")).toContain("framework/tool-forge organ map");
    expect(runtimeNode?.expectedEvidence?.join(" ")).toContain("realtime/session-continuity organ map");
    const coordinateNode = out.dispatch?.nodes?.find((node) => node.id === "coordinate");
    const integrateNode = out.dispatch?.nodes?.find((node) => node.id === "integrate");
    for (const node of [coordinateNode, integrateNode]) {
      expect(node?.objective).toContain("Carry framework/tool-forge evidence into final synthesis");
      expect(node?.objective).toContain("framework_status, forge_tool, improve_tool");
      expect(node?.objective).toContain("Carry realtime/session-continuity evidence into final synthesis");
      expect(node?.objective).toContain("realtime_status");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response framework/tool-forge summary");
      expect(node?.expectedEvidence?.join(" ")).toContain("final response realtime/session-continuity summary");
    }
  });

  it("runs frontier organism-entry fallback with capability, implementation, review, direct coordination, and integration nodes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One response should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "bg-inspect", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it uses memory, tools, society, safety, and task distribution for any task.",
      planningIntent: "organism_entry",
      complexitySignals: [
        "frontier autonomous chat-system work",
        "memory, tool, MCP, platform, or society integration",
        "tests, verification, or review",
      ],
    }, {} as never) as Record<string, unknown>;

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      agentId: "researcher",
      origin: { node: { id: "inspect", lane: "researcher" } },
    });
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 1,
        deferredCount: 5,
        waves: [
          ["inspect"],
          ["capabilities"],
          ["implement"],
          ["review"],
          ["coordinate"],
          ["integrate"],
        ],
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "capabilities", role: "memory_steward", lane: "society", dependsOn: ["inspect"] },
          { id: "implement", role: "coder", lane: "coder", dependsOn: ["capabilities"] },
          { id: "review", role: "reviewer", lane: "coder", dependsOn: ["implement"] },
          { id: "coordinate", role: "owner", lane: "direct", dependsOn: ["review"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["coordinate"] },
        ],
      },
    });
  });

  it("dispatches distributed subagent worktree requests as component workstream teams", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One team plan should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across Omega's roadmap, memory, realtime, and framework.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "dependent steps or phased rollout",
        "long-running or safety-gated work",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly dependsOn?: readonly string[];
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["roadmap-workstream", "memory-workstream", "runtime-workstream"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    const nodes = out.dispatch?.nodes ?? [];
    const roadmap = nodes.find((node) => node.id === "roadmap-workstream");
    const memory = nodes.find((node) => node.id === "memory-workstream");
    const runtime = nodes.find((node) => node.id === "runtime-workstream");
    const review = nodes.find((node) => node.id === "review");
    expect(roadmap?.objective).toContain("dedicated isolated team slice to roadmap");
    expect(roadmap?.objective).toContain("task-tree orchestration workstream evidence");
    expect(roadmap?.objective).toContain("run_task_tree, drive_task_tree");
    expect(roadmap?.objective).toContain("background-lane workstream evidence");
    expect(roadmap?.objective).toContain("start_background_task");
    expect(roadmap?.objective).toContain("society/direct synthesis workstream evidence");
    expect(roadmap?.objective).toContain("run_task_tree_elastic");
    expect(roadmap?.successCriteria?.join(" ")).toContain("Visible task-tree orchestration tools");
    expect(roadmap?.successCriteria?.join(" ")).toContain("Visible background-lane tools");
    expect(roadmap?.successCriteria?.join(" ")).toContain("Visible society/direct synthesis tools");
    expect(roadmap?.expectedEvidence?.join(" ")).toContain("distribution workstream task-tree map");
    expect(roadmap?.expectedEvidence?.join(" ")).toContain("distribution workstream society/direct map");
    expect(memory?.objective).toContain("dedicated isolated team slice to memory");
    expect(memory?.objective).toContain("memory workstream evidence");
    expect(memory?.objective).toContain("recall, remember");
    expect(memory?.successCriteria?.join(" ")).toContain("Visible memory tools");
    expect(memory?.expectedEvidence?.join(" ")).toContain("memory workstream map");
    expect(runtime?.objective).toContain("dedicated isolated team slice to framework/tool-forge, realtime");
    expect(runtime?.objective).toContain("framework/tool-forge evidence");
    expect(runtime?.objective).toContain("framework_status, forge_tool, improve_tool");
    expect(runtime?.objective).toContain("realtime/session-continuity evidence");
    expect(runtime?.objective).toContain("realtime_status");
    expect(review?.dependsOn).toEqual(["roadmap-workstream", "memory-workstream", "runtime-workstream"]);
    expect(review?.expectedEvidence?.join(" ")).toContain("unmerged-worktree gap list");
  });

  it("dispatches thin distributed subagent trees as component workstream teams", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const thinDistributedTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and implement the team setup.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current team setup.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the distributed subagent setup.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(thinDistributedTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Create subagents as teams, give each a small goal on its own git tree, then merge incremental pieces across Omega's roadmap, memory, realtime, and framework.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "dependent steps or phased rollout",
        "long-running or safety-gated work",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly dependsOn?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("thin tree");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["roadmap-workstream", "memory-workstream", "runtime-workstream"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    const nodes = out.dispatch?.nodes ?? [];
    const roadmap = nodes.find((node) => node.id === "roadmap-workstream");
    const memory = nodes.find((node) => node.id === "memory-workstream");
    const runtime = nodes.find((node) => node.id === "runtime-workstream");
    const review = nodes.find((node) => node.id === "review");
    expect(roadmap?.objective).toContain("dedicated isolated team slice to roadmap");
    expect(memory?.objective).toContain("dedicated isolated team slice to memory");
    expect(runtime?.objective).toContain("dedicated isolated team slice to framework/tool-forge, realtime");
    expect(review?.dependsOn).toEqual(["roadmap-workstream", "memory-workstream", "runtime-workstream"]);
    expect(review?.expectedEvidence?.join(" ")).toContain("unmerged-worktree gap list");
  });

  it("dispatches connector component and safety evidence into distributed component teams", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One team plan should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Create subagent teams on isolated worktrees for Omega's connector tools, component safety, memory, realtime, and framework integration.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- connector app tools: app-specific MCP tools visible for connected app workflows. Connectors: slack (slack_post_message); gmail (gmail_search).",
        "- component/release audit: inspect local component wiring, visible routes, backend boundaries, and release proof before claiming full-stack chat integration. Tools: component_status.",
        "- scheduling and safety: resume parked task trees from completion events while preserving approval, sandbox, and merge gates. Tools: schedule_task, safety_status.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "memory, tool, MCP, platform, or society integration",
        "long-running or safety-gated work",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly successCriteria?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["component-workstream", "memory-workstream", "runtime-workstream"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    const component = out.dispatch?.nodes?.find((node) => node.id === "component-workstream");
    expect(component?.objective).toContain("connector app-tool workstream evidence");
    expect(component?.objective).toContain("slack (slack_post_message); gmail (gmail_search)");
    expect(component?.objective).toContain("component/release-audit workstream evidence");
    expect(component?.objective).toContain("component_status");
    expect(component?.objective).toContain("scheduling/safety workstream evidence");
    expect(component?.objective).toContain("schedule_task, safety_status");
    expect(component?.successCriteria?.join(" ")).toContain("Visible connector app tools");
    expect(component?.successCriteria?.join(" ")).toContain("Visible component/release audit tools");
    expect(component?.successCriteria?.join(" ")).toContain("Visible scheduling and safety tools");
    expect(component?.expectedEvidence?.join(" ")).toContain("component workstream connector app-tool map");
    expect(component?.expectedEvidence?.join(" ")).toContain("component workstream release-audit map");
    expect(component?.expectedEvidence?.join(" ")).toContain("component workstream scheduling/safety map");
  });

  it("dispatches external research lanes in distributed component team plans", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One team plan should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Create subagent teams on isolated worktrees and research online current docs for Omega's connector tools, memory, realtime, and framework integration.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "parallel/backgroundable lanes",
        "distributed subagent team/worktree workflow",
        "research plus coding",
        "memory, tool, MCP, platform, or society integration",
      ],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly objective?: string;
          readonly dependsOn?: readonly string[];
          readonly expectedEvidence?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
      ["researcher", "external-research"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect", "external-research"],
      ["capabilities"],
      ["component-workstream", "memory-workstream", "runtime-workstream"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    const external = out.dispatch?.nodes?.find((node) => node.id === "external-research");
    const capabilities = out.dispatch?.nodes?.find((node) => node.id === "capabilities");
    expect(external?.objective).toContain("current docs");
    expect(external?.expectedEvidence?.join(" ")).toContain("web_search/web_fetch");
    expect(capabilities?.dependsOn).toEqual(["inspect", "external-research"]);
  });

  it("dispatches full-stack organism fallback with parallel local and external research lanes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One response should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it uses all components, research, forge, realtime, and task distribution.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "frontier autonomous chat-system work",
        "memory, tool, MCP, platform, or society integration",
        "tests, verification, or review",
      ],
    }, {} as never) as Record<string, unknown>;

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
      ["researcher", "external-research"],
    ]);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 2,
        deferredCount: 6,
        waves: [
          ["inspect", "external-research"],
          ["capabilities"],
          ["runtime-organs"],
          ["implement"],
          ["review"],
          ["coordinate"],
          ["integrate"],
        ],
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "external-research", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "capabilities", role: "memory_steward", lane: "society", dependsOn: ["inspect", "external-research"] },
          { id: "runtime-organs", role: "critic", lane: "society", dependsOn: ["capabilities"] },
          { id: "implement", role: "coder", lane: "coder", dependsOn: ["runtime-organs"] },
          { id: "review", role: "reviewer", lane: "coder", dependsOn: ["implement"] },
          { id: "coordinate", role: "owner", lane: "direct", dependsOn: ["review"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["coordinate"] },
        ],
      },
    });
  });

  it("expands typo-heavy owner chat-OS goals into full organism fallback lanes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single", rationale: "One response should be enough." })),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task:
        "problem with chat is, it has not intergted all the compoenets, all three based breadkdown and " +
        "socity in a good way. prefect the chat os so it can do any task using the full capability of omega, " +
        "with elastic socity and all the tasks distirbution in place. it becomes tter than any hermes / claw-bot / codex",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- background lanes: parallel researcher/coder work. Tools: start_background_task.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: [
        "multi-file or cross-component implementation",
        "parallel/backgroundable lanes",
        "memory, tool, MCP, platform, or society integration",
        "frontier autonomous chat-system work",
      ],
    }, {} as never) as Record<string, unknown>;

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
      ["researcher", "external-research"],
    ]);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 2,
        deferredCount: 6,
        waves: [
          ["inspect", "external-research"],
          ["capabilities"],
          ["runtime-organs"],
          ["implement"],
          ["review"],
          ["coordinate"],
          ["integrate"],
        ],
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "external-research", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "capabilities", role: "memory_steward", lane: "society", dependsOn: ["inspect", "external-research"] },
          { id: "runtime-organs", role: "critic", lane: "society", dependsOn: ["capabilities"] },
          { id: "implement", role: "coder", lane: "coder", dependsOn: ["runtime-organs"] },
          { id: "review", role: "reviewer", lane: "coder", dependsOn: ["implement"] },
          { id: "coordinate", role: "owner", lane: "direct", dependsOn: ["review"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["coordinate"] },
        ],
      },
    });
  });

  it("dispatches final society integration when frontier trees only have capability society lanes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const capabilityOnlySocietyTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, and implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(capabilityOnlySocietyTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches missing implementation before review and final synthesis in capability-only frontier trees", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const capabilityOnlyTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and map capabilities before final synthesis.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, task-tree, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(capabilityOnlyTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("implementation coverage");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["implement"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement", "coder", "coder", ["capabilities"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches direct coordination before existing frontier society integration", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const societyOnlyFinalTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["capabilities"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(societyOnlyFinalTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["coordinate", "owner", "direct", ["capabilities"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches inserted frontier direct coordination with all society integration dependencies", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const multiIntegratorTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, map capabilities, implement in parallel, then integrate both streams.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "capabilities",
          title: "Map capabilities",
          objective: "Map memory, society, and tool capability seams.",
          role: "memory_steward",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "implement-a",
          title: "Implement memory bridge",
          objective: "Implement the memory bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["capabilities"],
        },
        {
          id: "implement-b",
          title: "Implement tool bridge",
          objective: "Implement the tool bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["capabilities"],
        },
        {
          id: "integrate-a",
          title: "Integrate memory result",
          objective: "Integrate the final memory result.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement-a"],
        },
        {
          id: "integrate-b",
          title: "Integrate tool result",
          objective: "Integrate the final tool result.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement-b"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(multiIntegratorTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["implement-a", "coder", "coder", ["capabilities"]],
      ["implement-b", "coder", "coder", ["capabilities"]],
      ["coordinate", "owner", "direct", ["implement-a", "implement-b"]],
      ["integrate-a", "integrator", "society", ["coordinate"]],
      ["integrate-b", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches chained society integration without coordinator cycles", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const chainedIntegratorTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, integrate memory, then integrate tools.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the shared bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate-a",
          title: "Integrate memory result",
          objective: "Integrate the final memory result.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
        {
          id: "integrate-b",
          title: "Integrate tool result",
          objective: "Integrate the final tool result after memory synthesis.",
          role: "integrator",
          lane: "society",
          dependsOn: ["integrate-a"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(chainedIntegratorTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so chained society final synthesis stays acyclic.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["implement"],
      ["coordinate"],
      ["integrate-a"],
      ["integrate-b"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate-a", "integrator", "society", ["coordinate"]],
      ["integrate-b", "integrator", "society", ["coordinate", "integrate-a"]],
    ]);
  });

  it("dispatches inserted runtime organ coverage before existing frontier society integration", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithExistingSocietyFinal = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithExistingSocietyFinal),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can use all runtime organs and society synthesis.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["runtime-organs"],
      ["implement"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect", "runtime-organs"]],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["inspect", "capabilities"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    const runtimeNode = out.dispatch?.nodes?.find((node) => node.id === "runtime-organs");
    expect(runtimeNode?.objective).toContain("framework/tool-forge evidence");
    expect(runtimeNode?.objective).toContain("realtime/session-continuity evidence");
  });

  it("dispatches inserted runtime evidence upstream of existing final coordinator nodes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithExistingFinalPair = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate, then integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithExistingFinalPair),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so final synthesis uses runtime organs before claiming readiness.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["capabilities"],
      ["runtime-organs"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["capabilities", "memory_steward", "society", ["inspect"]],
      ["runtime-organs", "critic", "society", ["inspect", "capabilities"]],
      ["coordinate", "owner", "direct", ["inspect", "runtime-organs"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches existing final society nodes after existing direct coordination", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithIndependentFinalPair = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, coordinate, and integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["implement"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithIndependentFinalPair),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so society synthesis follows direct coordination.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["implement"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["coordinate", "owner", "direct", ["implement"]],
      ["integrate", "integrator", "society", ["implement", "coordinate"]],
    ]);
  });

  it("dispatches inverted final dependencies as direct before society synthesis", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithInvertedFinalPair = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, integrate, then coordinate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["implement"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["integrate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithInvertedFinalPair),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so direct coordination precedes society synthesis even when provider inverted them.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct-before-society dependency repair");
    expect(out.dispatch?.rationale).toContain("direct-to-society final ordering");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["implement"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["integrate", "integrator", "society", ["implement", "coordinate"]],
      ["coordinate", "owner", "direct", ["implement"]],
    ]);
  });

  it("dispatches existing final coordinators after terminal review work", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithEarlyFinalCoordinator = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, implement, review, coordinate, and integrate.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
        {
          id: "review",
          title: "Review",
          objective: "Review the implementation evidence.",
          role: "reviewer",
          lane: "coder",
          dependsOn: ["implement"],
        },
        {
          id: "coordinate",
          title: "Coordinate",
          objective: "Coordinate the final Omega response.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "integrate",
          title: "Integrate",
          objective: "Integrate the final Omega response.",
          role: "integrator",
          lane: "society",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithEarlyFinalCoordinator),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so final coordination waits for implementation and review evidence.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("final terminal dependencies");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["implement"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["implement", "coder", "coder", ["inspect"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["inspect", "review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches early society integrators separately from final synthesis", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithEarlySocietyIntegrator = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, integrate policy, publish, then finish.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "integrate",
          title: "Integrate policy",
          objective: "Integrate the orchestration policy before implementation evidence is published.",
          role: "integrator",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "publish",
          title: "Publish result",
          objective: "Prepare the implemented result for review.",
          role: "coder",
          lane: "coder",
          dependsOn: ["integrate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithEarlySocietyIntegrator),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ deliverable: true, text: "policy integrated" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so early society policy work does not satisfy final synthesis.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct coordinator");
    expect(out.dispatch?.rationale).toContain("society integration");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["integrate"],
      ["publish"],
      ["review"],
      ["coordinate"],
      ["integrate-2"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["integrate", "integrator", "society", ["inspect"]],
      ["publish", "coder", "coder", ["integrate"]],
      ["review", "reviewer", "coder", ["publish"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate-2", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches final-looking society nodes with downstream work before final synthesis", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithUpstreamFinalLookingSocietyNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, integrate response policy, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "integrate",
          title: "Integrate response policy",
          objective: "Integrate final response policy before implementation evidence is published.",
          role: "integrator",
          lane: "society",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge after the policy integration step.",
          role: "coder",
          lane: "coder",
          dependsOn: ["integrate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithUpstreamFinalLookingSocietyNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ deliverable: true, text: "response policy integrated" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so final-looking society work with downstream implementation stays upstream.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct coordinator");
    expect(out.dispatch?.rationale).toContain("society integration");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["integrate"],
      ["implement"],
      ["review"],
      ["coordinate"],
      ["integrate-2"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["integrate", "integrator", "society", ["inspect"]],
      ["implement", "coder", "coder", ["integrate"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate-2", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches early direct coordinate steps separately from final coordination", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithEarlyDirectCoordinate = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate architecture, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate architecture",
          objective: "Coordinate the architecture plan before implementation work starts.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithEarlyDirectCoordinate),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ deliverable: true, text: "architecture coordinated" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so early direct coordination does not satisfy final synthesis.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct coordinator");
    expect(out.dispatch?.rationale).toContain("society integration");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["coordinate"],
      ["implement"],
      ["review"],
      ["coordinate-2"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["coordinate"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate-2", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate-2"]],
    ]);
  });

  it("dispatches final-looking direct nodes with downstream work before final coordination", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithUpstreamFinalLookingDirectNode = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, coordinate response architecture, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "coordinate",
          title: "Coordinate final response architecture",
          objective: "Coordinate the final response architecture before implementation work starts.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["coordinate"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithUpstreamFinalLookingDirectNode),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ deliverable: true, text: "response architecture coordinated" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so final-looking direct work with downstream implementation stays upstream.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct coordinator");
    expect(out.dispatch?.rationale).toContain("society integration");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["coordinate"],
      ["implement"],
      ["review"],
      ["coordinate-2"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["coordinate", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["coordinate"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate-2", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate-2"]],
    ]);
  });

  it("dispatches early coordinator-decision wording separately from final coordination", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithEarlyCoordinatorDecision = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, decide coordination policy, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "decide",
          title: "Coordinator decision",
          objective: "Make a coordinator decision about architecture before implementation work starts.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["decide"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithEarlyCoordinatorDecision),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ deliverable: true, text: "coordination policy decided" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so early coordinator decisions do not satisfy final synthesis.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly rationale?: string;
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
          readonly objective?: string;
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.rationale).toContain("direct coordinator");
    expect(out.dispatch?.rationale).toContain("society integration");
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["decide"],
      ["implement"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["decide", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["decide"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
    expect(out.dispatch?.nodes?.find((node) => node.id === "coordinate")?.objective).toContain("final coordinator decision");
  });

  it("dispatches early direct owner decisions separately from final coordination", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const treeWithEarlyDirectDecision = JSON.stringify({
      mode: "tree",
      rationale: "Inspect, make an owner decision, then implement.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "decide",
          title: "Choose architecture path",
          objective: "Choose which internal architecture path to use before implementation.",
          role: "owner",
          lane: "direct",
          dependsOn: ["inspect"],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the chosen bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["decide"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(treeWithEarlyDirectDecision),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it can do any task using full capability.",
      planningIntent: "organism_entry",
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as {
      readonly dispatch?: {
        readonly waves?: readonly (readonly string[])[];
        readonly nodes?: Array<{
          readonly id?: string;
          readonly role?: string;
          readonly lane?: string;
          readonly dependsOn?: readonly string[];
        }>;
      };
    };

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out.dispatch?.waves).toEqual([
      ["inspect"],
      ["decide"],
      ["implement"],
      ["review"],
      ["coordinate"],
      ["integrate"],
    ]);
    expect(out.dispatch?.nodes?.map((node) => [node.id, node.role, node.lane, node.dependsOn])).toEqual([
      ["inspect", "researcher", "researcher", []],
      ["decide", "owner", "direct", ["inspect"]],
      ["implement", "coder", "coder", ["decide"]],
      ["review", "reviewer", "coder", ["implement"]],
      ["coordinate", "owner", "direct", ["review"]],
      ["integrate", "integrator", "society", ["coordinate"]],
    ]);
  });

  it("dispatches thin frontier tree replies with added full-stack organ coverage", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const thinTree = JSON.stringify({
      mode: "tree",
      rationale: "Inspect and implement the chat runtime.",
      nodes: [
        {
          id: "inspect",
          title: "Inspect",
          objective: "Inspect the current chat runtime.",
          role: "researcher",
          lane: "researcher",
          dependsOn: [],
        },
        {
          id: "implement",
          title: "Implement",
          objective: "Implement the needed bridge.",
          role: "coder",
          lane: "coder",
          dependsOn: ["inspect"],
        },
      ],
    });
    const tool = createTaskTreeRunTool({
      provider: fakeModel(thinTree),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS so it uses all components, research, forge, realtime, and task distribution.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- external research: search or fetch current external context. Tools: web_search, web_fetch.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as Record<string, unknown>;

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
      ["researcher", "external-research"],
    ]);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        startedCount: 2,
        deferredCount: 6,
        rationale: expect.stringContaining("capability map"),
        waves: [
          ["inspect", "external-research"],
          ["capabilities"],
          ["runtime-organs"],
          ["implement"],
          ["review"],
          ["coordinate"],
          ["integrate"],
        ],
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "implement", role: "coder", lane: "coder", dependsOn: ["inspect", "runtime-organs"] },
          { id: "external-research", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "capabilities", role: "memory_steward", lane: "society", dependsOn: ["inspect", "external-research"] },
          { id: "runtime-organs", role: "critic", lane: "society", dependsOn: ["inspect", "external-research", "capabilities"] },
          { id: "review", role: "reviewer", lane: "coder", dependsOn: ["implement"] },
          { id: "coordinate", role: "owner", lane: "direct", dependsOn: ["review"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["coordinate"] },
        ],
      },
    });
  });

  it("recovers organism-entry task-tree dispatch when the planner provider fails", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeRunTool({
      provider: throwingModel(),
      getTasks: () => [],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: `bg-${spec.origin?.node?.id ?? starts.length}`, agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    const out = await tool.execute({
      task: "Perfect the Omega chat OS using all components, society, task distribution, memory, realtime, and framework organs.",
      planningIntent: "organism_entry",
      environmentSnapshot: [
        "Available Omega capability stack for this organism turn:",
        "- organism control plane: inspect full Omega organism integration posture. Tools: organism_status.",
        "- task-tree orchestration: dependency planning and durable receipts. Tools: run_task_tree, drive_task_tree.",
        "- society/direct synthesis: elastic fork-join for ready nodes. Tools: run_task_tree_elastic.",
        "- memory: recall and write durable context. Tools: recall, remember.",
        "- framework/tool-forge organs: adapt runtime tools. Tools: framework_status, forge_tool, improve_tool.",
        "- realtime/session continuity: inspect realtime attachments. Tools: realtime_status.",
      ].join("\n"),
      complexitySignals: ["frontier autonomous chat-system work"],
    }, {} as never) as Record<string, unknown>;

    expect(starts.map((start) => [start.agentId, start.origin?.node?.id])).toEqual([
      ["researcher", "inspect"],
    ]);
    expect(out).toMatchObject({
      ok: true,
      phase: "dispatch",
      stopReason: "dispatch_background_started",
      dispatch: {
        mode: "tree",
        rationale: expect.stringContaining("Planner model failed"),
        startedCount: 1,
        waves: [
          ["inspect"],
          ["capabilities"],
          ["runtime-organs"],
          ["implement"],
          ["review"],
          ["coordinate"],
          ["integrate"],
        ],
        nodes: [
          { id: "inspect", role: "researcher", lane: "researcher", dependsOn: [] },
          { id: "capabilities", role: "memory_steward", lane: "society", dependsOn: ["inspect"] },
          { id: "runtime-organs", role: "critic", lane: "society", dependsOn: ["capabilities"] },
          { id: "implement", role: "coder", lane: "coder", dependsOn: ["runtime-organs"] },
          { id: "review", role: "reviewer", lane: "coder", dependsOn: ["implement"] },
          { id: "coordinate", role: "owner", lane: "direct", dependsOn: ["review"] },
          { id: "integrate", role: "integrator", lane: "society", dependsOn: ["coordinate"] },
        ],
      },
    });
  });

  it("rejects an empty task", async () => {
    const tool = createTaskTreeRunTool({
      provider: fakeModel(JSON.stringify({ mode: "single" })),
      getTasks: () => [],
      start: () => ({ ok: true, id: "unexpected" }),
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => ({ ok: true }),
    });

    await expect(tool.execute({ task: " " }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("non-empty"),
    });
  });
});


describe("DX8-B-002 society-first cancellation", () => {
  it("does not admit the newly unblocked coder after the society delegate returns from a stop", async () => {
    const abort = new AbortController();
    const tasks: ChatBackgroundTask[] = [];
    const starts: BackgroundTaskToolStartSpec[] = [];
    let delegates = 0;
    const tool = createTaskTreeRunTool({
      provider: fakeModel(societyFirst), getTasks: () => tasks,
      start: (spec) => {
        starts.push(spec);
        tasks.push(taskForNode(node("publish", "coder", "coder", ["integrate"]), "running", "publishing"));
        return { ok: true, id: "bg-publish", agent: spec.agentId, task: spec.task, status: "running" };
      },
      runElastic: () => ({ text: "unexpected" }),
      delegate: () => { delegates += 1; abort.abort(); return { ok: true, deliverable: true, text: "review complete" }; },
      recordArtifact: (artifact) => {
        const task = taskForNode(artifact.node, "done", "review complete");
        tasks.push({ ...task, artifact: { ...task.artifact!, executionStatus: "done" } });
        return { ok: true, taskId: task.id, artifactId: task.artifact!.id, inspectCommand: `/task ${task.id}` };
      },
    });
    let caught: unknown;
    try { await tool.execute({ task: ROOT_TASK, route: "society", maxSteps: 3 }, { signal: abort.signal } as never); }
    catch (error) { caught = error; }
    expect(delegates).toBe(1);
    expect.soft(starts).toEqual([]);
    expect(caught).toMatchObject({ name: "AbortError" });
  });
});
