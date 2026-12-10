// Deterministic, real nested runner; no live models. A fork into a shareState child's checkpoint, and the node cache on such a step.
import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { JsonObject, JsonValue } from "./types.js";
import { planWorkflowFork } from "./workflow-fork.js";
import { validateAgentWorkflow } from "./workflow-validation.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowChildRun, type AgentWorkflowCheckpoint } from "./workflow.js";

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const channels = { notes: { reducer: "append" as const, default: [] }, total: { reducer: "sum" as const, default: 0 }, mode: { reducer: "last" as const, default: "none" } };

const child: AgentWorkflow = {
  id: "child", name: "Child", entryNodeIds: ["in"], outputNodeId: "cout", state: { channels },
  nodes: [
    { id: "in", kind: "input" },
    { id: "w1", kind: "tool", config: { tool: "child_one" } },
    { id: "w2", kind: "tool", config: { tool: "child_two" } },
    { id: "cout", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "in-w1", source: "in", target: "w1" }, { id: "w1-w2", source: "w1", target: "w2" }, { id: "w2-cout", source: "w2", target: "cout" }]
};

const parent = (config: JsonObject = {}): AgentWorkflow => ({
  id: "parent", name: "Parent", entryNodeIds: ["start"], outputNodeId: "out", state: { channels },
  nodes: [
    { id: "start", kind: "input" },
    { id: "seed", kind: "tool", config: { tool: "parent_seed" } },
    { id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue, shareState: ["notes", "total", "mode"], ...config } },
    { id: "out", kind: "output", config: { inputFrom: "state" } }
  ],
  edges: [{ id: "s-seed", source: "start", target: "seed" }, { id: "seed-sub", source: "seed", target: "sub" }, { id: "sub-out", source: "sub", target: "out" }]
});

function runner(seedTotal = 3, nodeCache?: { get(key: string): Promise<JsonValue | undefined>; set(key: string, value: JsonValue): Promise<void> }) {
  const tools = new ToolRegistry();
  tools.register(defineTool({ name: "parent_seed", description: "Parent values.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["p"], total: seedTotal, mode: "parent" } } }) }));
  tools.register(defineTool({ name: "child_one", description: "Child first write.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["a"], total: 1, mode: "child" } } }) }));
  tools.register(defineTool({ name: "child_two", description: "Child second write.", inputSchema: { type: "object" }, returnsCommand: true,
    execute: () => ({ omegaCommand: { update: { notes: ["b"], total: 1 } } }) }));
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools }), ...(nodeCache === undefined ? {} : { nodeCache }) });
}

const checkpointsOf = (run: AgentWorkflowChildRun): readonly AgentWorkflowCheckpoint[] => run.checkpoints ?? [];

describe("a fork into a shareState child's checkpoint", () => {
  it("keeps the child's shared-state writes: the parent ends where the original run did", async () => {
    const r = runner();
    const workflow = parent();
    const input = { input: "x" };
    const original = clone(await r.run(workflow, input));
    expect(original.status).toBe("succeeded");
    expect(original.output).toEqual({ notes: ["p", "a", "b"], total: 5, mode: "child" });
    const childRun = original.steps.find((step) => step.nodeId === "sub")!.childRuns![0]!;
    // The finished child's record keeps the seed it started from (the declared `sharedSeed` member).
    expect((childRun as AgentWorkflowChildRun).sharedSeed).toEqual({ notes: ["p"], total: 3, mode: "parent" });
    const at = checkpointsOf(childRun).find((cp) => cp.phase === "after_superstep" && cp.completedNodeIds.includes("w1") && !cp.completedNodeIds.includes("w2"));
    expect(at, "the completed child keeps its checkpoint after w1").toBeDefined();
    const plan = planWorkflowFork({
      source: { workflow, input, steps: original.steps, checkpoints: original.checkpoints }, workflow, checkpointId: at!.id, child: { nodeId: "sub" }
    });
    const forked = await r.resume(workflow, plan.input, {
      checkpoint: clone(plan.checkpoint), previousSteps: clone(plan.previousSteps), previousCheckpoints: clone(plan.previousCheckpoints)
    });
    expect(forked.status).toBe("succeeded");
    expect(forked.output).toEqual({ notes: ["p", "a", "b"], total: 5, mode: "child" });
  });
});

describe("the node cache on a shareState step", () => {
  it("is refused by validation, because the step's state update depends on the parent's shared values", () => {
    const issues = validateAgentWorkflow({ ...parent(), nodes: parent().nodes.map((node) => node.id === "sub" ? { ...node, cache: {} } : node) });
    expect(issues.some((issue) => issue.severity === "error" && issue.nodeId === "sub" && /cache/i.test(issue.message))).toBe(true);
  });

  it("is not run: a cached update would replay against another parent state", async () => {
    const entries = new Map<string, JsonValue>();
    const nodeCache = { get: async (key: string) => entries.get(key), set: async (key: string, value: JsonValue) => { entries.set(key, clone(value)); } };
    const workflow: AgentWorkflow = { ...parent(), nodes: parent().nodes.map((node) => node.id === "sub" ? { ...node, cache: {} } : node) };
    const run = await runner(3, nodeCache).run(workflow, { input: "x" }).then((value) => value.status, () => "refused");
    expect(run).not.toBe("succeeded");
    expect(entries.size).toBe(0);
  });
});
