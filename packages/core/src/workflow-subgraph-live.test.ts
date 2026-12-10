import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner, InMemoryTraceSink, OmegaRuntime, ToolRegistry, defineTool,
  type AgentWorkflow, type AgentWorkflowStreamEvent, type JsonObject
} from "./index.js";

// Characterization of the path Studio's subgraph tap already forwards to the parent's stream.
// The parent's onEvent also receives the child's events by default; `path` tells them apart: the run's own events carry
// [], forwarded ones the enclosing step's id (workflow-subgraph-events.test.ts; subgraphs: false in workflow-nested.test.ts).
describe("parent-linked live child traces", () => {
  it.each(["workflow", "map"] as const)("a running %s step exposes its child's start before the parent finishes", async (kind) => {
    let entered!: () => void;
    let release!: () => void;
    const began = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const trace = new InMemoryTraceSink();
    const tools = new ToolRegistry().register(defineTool({
      name: "hold_child", description: "Hold a child step until the test releases it.", inputSchema: { type: "object" },
      execute: async () => { entered(); await gate; return { done: true }; }
    }));
    const child: AgentWorkflow = {
      id: "child", name: "Child", entryNodeIds: ["work"], outputNodeId: "work",
      nodes: [{ id: "work", kind: "tool", config: { tool: "hold_child", arguments: {} } }], edges: []
    };
    const parent: AgentWorkflow = {
      id: "parent", name: "Parent", entryNodeIds: ["nested"], outputNodeId: "nested",
      nodes: [{ id: "nested", kind, config: { workflow: child as unknown as JsonObject, maxConcurrency: 1 } }], edges: []
    };
    const events: AgentWorkflowStreamEvent[] = [];
    const runner = new AgentWorkflowRunner({ runtime: new OmegaRuntime({ tools, trace }), onEvent: (event) => { events.push(event); } });
    const running = runner.run(parent, { input: kind === "map" ? [null, null] : null });
    try {
      await began;
      const started = events.find((event) => event.kind === "workflow.step.started" && event.nodeId === "nested")!;
      const childStart = trace.events.find((event) => event.kind === "workflow.started" && event.data.parentNodeId === "nested")!;
      expect(childStart.data).toMatchObject({ parentWorkflowId: "parent", parentWorkflowRunId: started.workflowRunId, parentNodeId: "nested" });
      expect(childStart.runId).not.toBe(started.workflowRunId);
      if (kind === "map") expect(childStart.data.itemIndex).toBe(0);
      expect(trace.events).toContainEqual(expect.objectContaining({
        kind: "workflow.step.started", runId: childStart.runId, data: expect.objectContaining({ nodeId: "work", superstep: 0 })
      }));
      expect(events.some((event) => event.kind === "workflow.step.finished" && event.nodeId === "nested")).toBe(false);
    } finally { release(); }
    const result = await running;
    expect(result.status).toBe("succeeded");
    for (const saved of result.steps[0]!.childRuns!) {
      expect(trace.events).toContainEqual(expect.objectContaining({
        kind: "workflow.step.finished", runId: saved.runId, data: expect.objectContaining({ nodeId: "work" })
      }));
    }
    // The run's own events still carry only its id; each forwarded one is a child run's, under the step's id.
    const own = events.filter((event) => event.path?.length === 0);
    const forwarded = events.filter((event) => (event.path?.length ?? 0) > 0);
    expect(own.length + forwarded.length).toBe(events.length);
    expect(new Set(own.map((event) => event.workflowRunId))).toEqual(new Set([result.id]));
    expect(forwarded.every((event) => event.path!.join("/") === "nested")).toBe(true);
    expect(new Set(forwarded.map((event) => event.workflowRunId))).toEqual(new Set(result.steps[0]!.childRuns!.map((saved) => saved.runId)));
  });
});
