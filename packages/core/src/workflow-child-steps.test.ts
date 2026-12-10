import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner, EchoModelProvider, OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool,
  type AgentWorkflow, type AgentWorkflowChildRun, type JsonObject
} from "./index.js";

const child: AgentWorkflow = {
  id: "child", name: "Child", entryNodeIds: ["in"], outputNodeId: "out",
  nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "output" }],
  edges: [{ id: "in-out", source: "in", target: "out" }]
};
const compact = [{ nodeId: "in", status: "succeeded" }, { nodeId: "out", status: "succeeded" }];
function parentOf(nested: AgentWorkflow, kind: "workflow" | "map" = "workflow"): AgentWorkflow {
  return {
    id: "parent", name: "Parent", entryNodeIds: ["nested"], outputNodeId: "nested",
    nodes: [{ id: "nested", kind, config: { workflow: nested as unknown as JsonObject, maxConcurrency: 1 } }], edges: []
  };
}
function runner(tools = new ToolRegistry()): AgentWorkflowRunner {
  return new AgentWorkflowRunner({ runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(new EchoModelProvider()), tools }) });
}

function evidenceSize(run: AgentWorkflowChildRun): number {
  return (run.steps ?? []).reduce((total, step) => total + 1
    + (step.childRuns ?? []).reduce((sum, nested) => sum + evidenceSize(nested), 0), 0);
}

describe("compact child step evidence", () => {
  it("a succeeded two-level workflow retains nested compact steps without child payloads", async () => {
    const outer = { ...parentOf(child), id: "outer", name: "Outer" };
    const run = await runner().run(parentOf(outer), { input: { privatePayload: "not nested evidence" } });
    expect(run.status).toBe("succeeded");
    const record = run.steps[0]!.childRuns![0]!;
    expect(record.checkpoint).toBeUndefined();
    expect(record.steps).toEqual([{ nodeId: "nested", status: "succeeded", childRuns: [{
      workflowId: "child", runId: expect.any(String), traceId: expect.any(String), status: "succeeded", steps: compact
    }] }]);
    expect(evidenceSize(record)).toBe(3);
    const stored = run.checkpoints.at(-1)!.state.steps as unknown as { childRuns: AgentWorkflowChildRun[] }[];
    expect(stored[0]!.childRuns[0]!.steps).toEqual(record.steps);
  });

  it("nested map evidence shares one 200-step budget across all descendants", async () => {
    const lanes = Array.from({ length: 120 }, (_, i) => `lane-${i}`);
    const wide: AgentWorkflow = {
      ...child,
      nodes: [child.nodes[0]!, ...lanes.map((id) => ({ id, kind: "decision" as const })), child.nodes[1]!],
      edges: lanes.flatMap((id) => [{ id: `in-${id}`, source: "in", target: id }, { id: `${id}-out`, source: id, target: "out" }])
    };
    const outer = { ...parentOf(wide, "map"), id: "outer", name: "Outer" };
    const run = await runner().run(parentOf(outer), { input: [{ privatePayload: "first" }, { privatePayload: "second" }] });
    expect(run.status).toBe("succeeded");
    const record = run.steps[0]!.childRuns![0]!;
    const children = record.steps![0]!.childRuns!;
    expect(children).toHaveLength(2);
    expect(children.map((item) => item.index)).toEqual([0, 1]);
    expect(evidenceSize(record)).toBe(200);
    for (const item of children) {
      expect(item.steps!.length).toBeGreaterThan(0);
      expect(item.steps!.at(-1)).toEqual({ nodeId: "out", status: "succeeded" });
      expect(Object.keys(item).sort()).toEqual(["index", "runId", "status", "steps", "traceId", "workflowId"]);
      for (const row of item.steps!) expect(Object.keys(row).sort()).toEqual(["nodeId", "status"]);
    }
  });

  it("resuming a map preserves nested evidence for reused successful children and history", async () => {
    let failOnce = true;
    const calls: number[] = [];
    const tools = new ToolRegistry().register(defineTool({
      name: "nested-work", description: "Fail the second nested item once.", inputSchema: { type: "object" },
      execute(input) {
        const item = Number(input.item);
        calls.push(item);
        if (item === 1 && failOnce) { failOnce = false; throw new Error("retry nested item"); }
        return { item };
      }
    }));
    const perItem: AgentWorkflow = {
      ...child, nodes: [child.nodes[0]!, { id: "out", kind: "tool", config: { tool: "nested-work", arguments: { item: "{{input.item}}" } } }]
    };
    const outer = { ...parentOf(perItem), id: "outer", name: "Outer" };
    const workflow = parentOf(outer, "map");
    const input = { input: [{ item: 0 }, { item: 1 }] };
    const engine = runner(tools);
    const failed = await engine.run(workflow, input);
    expect(failed.status).toBe("failed");
    const first = failed.steps.at(-1)!.childRuns![0]!;
    expect(first.steps![0]!.childRuns![0]).toHaveProperty("steps", compact);
    const resumed = await engine.resume(workflow, input, { checkpoint: JSON.parse(JSON.stringify(failed.checkpoints.at(-1)!)) });
    expect(resumed.status).toBe("succeeded");
    expect(calls).toEqual([0, 1, 1]);
    const children = resumed.steps.at(-1)!.childRuns!;
    expect(children[0]).toMatchObject({ runId: first.runId, steps: first.steps });
    expect(children[1]!.steps!.at(-1)!.childRuns![0]).toHaveProperty("steps", [compact[0], { nodeId: "out", status: "failed" }, compact[1]]);
    expect(resumed.steps[0]!.childRuns![0]!.steps).toEqual(first.steps);
  });

  it("a succeeded workflow node's child run carries compact steps without outputs", async () => {
    const run = await runner().run(parentOf(child), { input: { privatePayload: "not step evidence" } });
    expect(run.status).toBe("succeeded");
    const record = run.steps[0]!.childRuns![0]!;
    expect(record).toHaveProperty("steps", compact);
    expect(record.checkpoint).toBeUndefined();
    const stored = run.checkpoints.at(-1)!.state.steps as unknown as { childRuns: unknown[] }[];
    expect(stored[0]!.childRuns[0]).toHaveProperty("steps", compact);
  });

  it("waiting and failed child runs also carry compact steps", async () => {
    const waiting: AgentWorkflow = {
      ...child, nodes: [{ id: "in", kind: "input" }, { id: "out", kind: "approval" }]
    };
    const parked = await runner().run(parentOf(waiting), { input: null });
    expect(parked.status).toBe("waiting");
    expect(parked.steps[0]!.childRuns![0]).toHaveProperty("steps", [compact[0], { nodeId: "out", status: "waiting" }]);
    const tools = new ToolRegistry().register(defineTool({
      name: "fail", description: "Fail the child.", inputSchema: { type: "object" },
      execute() { throw new Error("child failed"); }
    }));
    const failing: AgentWorkflow = { ...child, nodes: [child.nodes[0]!, { id: "out", kind: "tool", config: { tool: "fail", arguments: {} } }] };
    const failed = await runner(tools).run(parentOf(failing), { input: null });
    expect(failed.status).toBe("failed");
    expect(failed.steps[0]!.childRuns![0]).toHaveProperty("steps", [compact[0], { nodeId: "out", status: "failed" }]);
  });

  it("a child with more than 200 steps retains only the latest 200 compact rows", async () => {
    const lanes = Array.from({ length: 203 }, (_, i) => `lane-${i}`);
    const wide: AgentWorkflow = {
      ...child,
      nodes: [child.nodes[0]!, ...lanes.map((id) => ({ id, kind: "decision" as const })), child.nodes[1]!],
      edges: lanes.flatMap((id) => [{ id: `in-${id}`, source: "in", target: id }, { id: `${id}-out`, source: id, target: "out" }])
    };
    const run = await runner().run(parentOf(wide), { input: { privatePayload: "do not copy" } });
    expect(run.status).toBe("succeeded");
    expect(run.steps[0]!.childRuns![0]).toHaveProperty("steps", [
      ...lanes.slice(-199).map((nodeId) => ({ nodeId, status: "succeeded" })), { nodeId: "out", status: "succeeded" }
    ]);
  });

  it("a resumed map preserves successful sibling steps and records the retried child's steps", async () => {
    let failOnce = true;
    const calls: number[] = [];
    const tools = new ToolRegistry().register(defineTool({
      name: "work", description: "Fail the second item once.", inputSchema: { type: "object" },
      execute(input) {
        const item = Number(input.item);
        calls.push(item);
        if (item === 1 && failOnce) { failOnce = false; throw new Error("retry this item"); }
        return { item };
      }
    }));
    const perItem: AgentWorkflow = {
      ...child, nodes: [child.nodes[0]!, { id: "out", kind: "tool", config: { tool: "work", arguments: { item: "{{input.item}}" } } }]
    };
    const workflow = parentOf(perItem, "map");
    const input = { input: [{ item: 0 }, { item: 1 }] };
    const engine = runner(tools);
    const failed = await engine.run(workflow, input);
    expect(failed.status).toBe("failed");
    const first = failed.steps.at(-1)!.childRuns![0]!;
    expect(first).toHaveProperty("steps", compact);
    const resumed = await engine.resume(workflow, input, { checkpoint: JSON.parse(JSON.stringify(failed.checkpoints.at(-1)!)) });
    expect(resumed.status).toBe("succeeded");
    expect(calls).toEqual([0, 1, 1]);
    const children = resumed.steps.at(-1)!.childRuns!;
    expect(children[0]).toMatchObject({ runId: first.runId, status: "succeeded", steps: compact });
    expect(children[1]).toHaveProperty("steps", [compact[0], { nodeId: "out", status: "failed" }, compact[1]]);
    // The failed parent step reconstructed from checkpoint JSON keeps its own evidence as well.
    expect(resumed.steps[0]!.childRuns![0]).toHaveProperty("steps", compact);
  });
});
