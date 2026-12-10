import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JsonObject } from "@omega/core";
import { createChatAutonomyTools } from "./chat-autonomy-tools.js";
import { createTaskTreeElasticTool } from "./task-tree-elastic-tool.js";
import { createTaskTreeSocietyTool } from "./task-tree-society-tool.js";
import type { TaskTreeNodeArtifactInput } from "./task-tree-node-artifacts.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "./task-tree-dispatch-tool.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL } from "./task-tree-tool.js";

const engines = vi.hoisted(() => ({ elastic: vi.fn(), society: vi.fn() }));
vi.mock("../society/elastic-turn.js", () => ({ runElasticSocietyChatTurn: engines.elastic }));
vi.mock("../society/society-turn.js", () => ({ runSocietyChatTurn: engines.society }));

const dispatch = { ok: true, protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL,
  planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL, mode: "tree", task: "Review evidence",
  rationale: "One integration node", nodes: [{ id: "integrate", title: "Integrate", role: "integrator",
    lane: "society", objective: "Integrate evidence", dependsOn: [],
    successCriteria: ["Complete decision"], expectedEvidence: ["Decision"] }] };

describe("society node completion authority", () => {
  beforeEach(() => { engines.elastic.mockReset(); engines.society.mockReset(); });

  it.each(["elastic", "society"] as const)("carries a stopped %s engine into a failed artifact through real chat composition", async (lane) => {
    engines[lane].mockResolvedValue({ text: "Useful partial evidence; engine stopped at deadline.",
      deliverable: false, tree: { totalAgents: 2, totalTools: 3 }, usage: { inputTokens: 8, outputTokens: 4 } });
    const records: TaskTreeNodeArtifactInput[] = [];
    const autonomy = createChatAutonomyTools({ provider: { id: "unused", supports: ["text"],
      generate: async () => { throw new Error("Engine fixture owns generation"); } } });
    autonomy.attachBackgroundRuntime({ getBackgroundTasks: () => [],
      startBackgroundTaskFromTool: async () => ({ ok: false }),
      waitForRunningBackgroundTasks: async () => {}, prepareMergeTask: () => ({ id: "missing" }),
      recordTaskTreeNodeArtifact: async (input) => {
        records.push(input);
        return { ok: true, status: input.status ?? "done", taskId: "bg-partial", artifactId: "partial" };
      } });
    const tool = autonomy.tools.find((entry) => entry.name === `run_task_tree_${lane}`)!;
    const result = await tool.execute({ dispatch }, {} as never) as JsonObject;
    expect(engines[lane]).toHaveBeenCalledOnce();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: "failed", error: "node_result_not_deliverable" });
    expect(JSON.stringify(records[0]?.result)).toContain("Useful partial evidence");
    expect(result).toMatchObject({ ok: false, executes: true, reason: "node_result_not_deliverable",
      nodeArtifact: { ok: true, status: "failed" } });
  });

  it.each(["elastic", "society"] as const)("requires an explicit usable completion from a custom %s runner", async (lane) => {
    for (const outcome of [{ text: "Plan only" }, { text: " ", deliverable: true },
      { text: "Partial", deliverable: false }, { text: "Complete decision", deliverable: true }]) {
      const records: TaskTreeNodeArtifactInput[] = [];
      const recordArtifact = (input: TaskTreeNodeArtifactInput) => {
        records.push(input);
        // A recorder cannot upgrade an incomplete execution by returning success.
        return { ok: true, status: "done" as const, taskId: "bg-fixture", artifactId: "fixture" };
      };
      const tool = lane === "elastic"
        ? createTaskTreeElasticTool({ getTasks: () => [], runElastic: () => outcome, recordArtifact })
        : createTaskTreeSocietyTool({ getTasks: () => [], delegate: () => ({ ok: true, ...outcome }), recordArtifact });
      const result = await tool.execute({ dispatch }, {} as never) as JsonObject;
      const complete = outcome.deliverable === true && outcome.text.trim().length > 0;
      expect(records[0]?.status).toBe(complete ? "done" : "failed");
      expect(result.ok).toBe(complete);
    }
  });
});
