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
  OMEGA_CHAT_TASK_CONTINUATION_PROTOCOL,
  createTaskTreeContinuationTool,
  parseTaskTreeDispatchReceipt,
} from "./task-tree-continuation-tool.js";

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
  rationale: "Split inspection from implementation.",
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

function taskForNode(
  node: ChatTaskPlanNode,
  status: ChatBackgroundTask["status"],
  id = `bg-${node.id}`,
): ChatBackgroundTask {
  return {
    id,
    target: node.lane,
    task: node.objective,
    status,
    startedAt: "2026-06-29T00:00:00.000Z",
    carriedTurns: 1,
    promise: Promise.resolve(),
    origin: originForTaskPlanNode(ROOT_TASK, node),
    ...(status === "done" ? { completedAt: "2026-06-29T00:00:01.000Z" } : {}),
  };
}

describe("task-tree continuation tool", () => {
  it("parses planning context from durable dispatch receipts", () => {
    expect(parseTaskTreeDispatchReceipt({
      ...dispatchReceipt,
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignals: ["frontier autonomous chat-system work"],
        environmentSnapshot: "Available Omega capability stack for this organism turn.",
      },
    })).toMatchObject({
      task: ROOT_TASK,
      planningContext: {
        planningIntent: "organism_entry",
        complexitySignals: ["frontier autonomous chat-system work"],
        environmentSnapshot: "Available Omega capability stack for this organism turn.",
      },
    });
  });

  it("starts newly unblocked background nodes from a prior dispatch receipt", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const waits: number[] = [];
    const tool = createTaskTreeContinuationTool({
      getTasks: () => [taskForNode(nodes[0]!, "done")],
      waitForRunningTasks: async (maxMs) => {
        waits.push(maxMs);
      },
      start: (spec) => {
        starts.push(spec);
        return {
          ok: true,
          id: "bg-implement",
          agent: spec.agentId,
          task: spec.task,
          status: "running",
          inspectCommand: "/task bg-implement",
          mergeCommand: "/merge-task bg-implement",
        };
      },
    });

    expect(tool.annotations).toMatchObject({
      readOnly: false,
      risk: "high",
      approval: { mode: "on-risk" },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt, waitMs: 9999 }, {} as never) as Record<string, unknown>;
    expect(waits).toEqual([2000]);
    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      agentId: "coder",
      origin: {
        source: "dispatch_task_tree",
        rootTask: ROOT_TASK,
        node: { id: "implement", lane: "coder" },
      },
    });
    expect(out).toMatchObject({
      ok: true,
      protocol: OMEGA_CHAT_TASK_CONTINUATION_PROTOCOL,
      mode: "continue",
      task: ROOT_TASK,
      executes: true,
      verified: false,
      startedCount: 1,
      skippedCount: 1,
      deferredCount: 1,
    });
    expect(out.skipped).toEqual([
      expect.objectContaining({ nodeId: "inspect", reason: "already_done" }),
    ]);
    expect(out.deferred).toEqual([
      expect.objectContaining({ id: "integrate", reason: "waiting_on_dependencies" }),
    ]);
  });

  it("does not duplicate running or completed nodes", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const tool = createTaskTreeContinuationTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done"),
        taskForNode(nodes[1]!, "running"),
      ],
      start: (spec) => {
        starts.push(spec);
        return { ok: true, id: "unexpected" };
      },
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as Record<string, unknown>;
    expect(starts).toEqual([]);
    expect(out).toMatchObject({
      ok: true,
      startedCount: 0,
      skippedCount: 2,
      deferredCount: 1,
    });
    expect(out.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodeId: "inspect", reason: "already_done" }),
      expect.objectContaining({ nodeId: "implement", reason: "already_running" }),
    ]));
  });

  it("defers society nodes once their background dependencies are complete", async () => {
    const tool = createTaskTreeContinuationTool({
      getTasks: () => [
        taskForNode(nodes[0]!, "done"),
        taskForNode(nodes[1]!, "done"),
      ],
      start: () => ({ ok: true, id: "unexpected" }),
    });

    const out = await tool.execute({ dispatch: dispatchReceipt }, {} as never) as Record<string, unknown>;
    expect(out).toMatchObject({
      startedCount: 0,
      skippedCount: 2,
      deferredCount: 1,
    });
    expect(out.deferred).toEqual([
      expect.objectContaining({ id: "integrate", reason: "not_background_lane" }),
    ]);
  });

  it("resolves durable dispatch receipts by default latest, explicit latest, or receipt id", async () => {
    const starts: BackgroundTaskToolStartSpec[] = [];
    const selectors: unknown[] = [];
    const tool = createTaskTreeContinuationTool({
      getTasks: () => [taskForNode(nodes[0]!, "done", "research done")],
      resolveDispatch: (selector) => {
        selectors.push(selector);
        return selector.latest === true || selector.id === "receipt-1" ? dispatchReceipt : undefined;
      },
      start: (spec) => {
        starts.push(spec);
        return {
          ok: true,
          id: `bg-${starts.length}`,
          agent: spec.agentId,
          task: spec.task,
          status: "running",
        };
      },
    });

    await expect(tool.execute({}, {} as never)).resolves.toMatchObject({
      ok: true,
      selector: { latest: true },
      startedCount: 1,
    });
    await expect(tool.execute({ latest: true }, {} as never)).resolves.toMatchObject({
      ok: true,
      selector: { latest: true },
      startedCount: 1,
    });
    await expect(tool.execute({ receiptId: "receipt-1" }, {} as never)).resolves.toMatchObject({
      ok: true,
      selector: { receiptId: "receipt-1" },
      startedCount: 1,
    });

    expect(selectors).toEqual([{ latest: true }, { latest: true }, { id: "receipt-1" }]);
    expect(starts.map((start) => start.origin?.node.id)).toEqual(["implement", "implement", "implement"]);
  });

  it("fails closed when runtime or dispatch receipt is unavailable", async () => {
    const tool = createTaskTreeContinuationTool({
      getTasks: () => undefined,
      start: () => ({ ok: true, id: "bg-1" }),
    });

    await expect(tool.execute({ dispatch: dispatchReceipt }, {} as never)).resolves.toMatchObject({
      ok: false,
      reason: "background_runtime_not_ready",
    });
    await expect(tool.execute({ dispatch: { ok: true, mode: "single" } }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("dispatch_task_tree"),
    });

    const noRegistry = createTaskTreeContinuationTool({
      getTasks: () => [],
      start: () => ({ ok: true, id: "bg-1" }),
    });
    await expect(noRegistry.execute({}, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("no task-tree receipt registry"),
    });

    const missing = createTaskTreeContinuationTool({
      getTasks: () => [],
      start: () => ({ ok: true, id: "bg-1" }),
      resolveDispatch: () => undefined,
    });
    await expect(missing.execute({ receiptId: "missing" }, {} as never)).resolves.toMatchObject({
      ok: false,
      error: expect.stringContaining("missing"),
    });
  });
});
