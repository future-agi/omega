// Known issue 48: a workflow or map step whose child reached a model or tool call limit is not retried.
// The model is a local loop that always asks for a tool; nothing reaches the network.
import { describe, expect, it, vi } from "vitest";
import { agent, AgentWorkflowRunner, defineTool, OmegaRuntime, ProviderRegistry, ToolRegistry } from "./index.js";
import type { ModelProvider } from "./types.js";
import type { AgentWorkflow } from "./workflow.js";

function fixture(limit: { maxModelCalls?: number; toolCallLimits?: Record<string, number> }) {
  let modelCalls = 0;
  const execute = vi.fn(async () => ({ ok: true }));
  const provider: ModelProvider = {
    id: "child-limit-model", supports: ["text"],
    async generate() {
      modelCalls += 1;
      return { content: "", toolCalls: [{ id: `call-${modelCalls}`, name: "lookup", arguments: {} }] };
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Local fixture", inputSchema: { type: "object", properties: {} }, execute
    })),
    ...limit
  });
  const keeper = agent({ id: "keeper", name: "Keeper", instructions: "Use lookup", model: provider.id, tools: ["lookup"], sandbox: { mode: "none" } });
  const child: AgentWorkflow = {
    id: "limited-child", name: "Limited child",
    nodes: [{ id: "answer", kind: "agent", config: { agentId: keeper.spec.id } }], edges: []
  };
  const retry = { maxAttempts: 3, backoffMs: 0 };
  const run = (node: AgentWorkflow["nodes"][number], input: unknown) => {
    const events: string[] = [];
    const workflow: AgentWorkflow = { id: "parent", name: "Parent", nodes: [node], edges: [] };
    return new AgentWorkflowRunner({ runtime, agents: [keeper.spec], onEvent: (event) => { events.push(event.kind); } })
      .run(workflow, { input: input as never }).then((result) => ({ result, events }));
  };
  return { run, child, retry, calls: () => modelCalls, execute };
}

describe("a child that reached a call limit is not run again by the enclosing step (known issue 48)", () => {
  it("a workflow step with retry runs a child that hit maxModelCalls once", async () => {
    const f = fixture({ maxModelCalls: 1 });
    const { result, events } = await f.run({ id: "sub", kind: "workflow", config: { workflow: f.child as never, retry: f.retry } }, "go");
    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.nodeId === "sub")).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "run_limit_exceeded" } });
    expect(f.calls()).toBe(1);
    expect(events.filter((event) => event === "workflow.step.retrying")).toHaveLength(0);
  });

  it("a workflow step with retry runs a child that hit a toolCallLimits limit once", async () => {
    const f = fixture({ toolCallLimits: { lookup: 1 } });
    const { result } = await f.run({ id: "sub", kind: "workflow", config: { workflow: f.child as never, retry: f.retry } }, "go");
    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.nodeId === "sub")).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "run_limit_exceeded" } });
    expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it("a map step with retry runs an item whose child hit a limit once", async () => {
    const f = fixture({ maxModelCalls: 1 });
    const { result } = await f.run({ id: "each", kind: "map", config: { workflow: f.child as never, retry: f.retry } }, ["one"]);
    expect(result.status).toBe("failed");
    expect(result.steps.find((step) => step.nodeId === "each")).toMatchObject({ status: "failed", attempts: 1, metadata: { failure: "run_limit_exceeded" } });
    expect(f.calls()).toBe(1);
  });

  it("a grandchild's limit stops the retries of both enclosing steps", async () => {
    const f = fixture({ maxModelCalls: 1 });
    const middle: AgentWorkflow = { id: "middle", name: "Middle", nodes: [{ id: "inner", kind: "workflow", config: { workflow: f.child as never, retry: f.retry } }], edges: [] };
    const { result } = await f.run({ id: "outer", kind: "workflow", config: { workflow: middle as never, retry: f.retry } }, "go");
    expect(result.steps.find((step) => step.nodeId === "outer")).toMatchObject({ status: "failed", attempts: 1 });
    expect(f.calls()).toBe(1);
  });

  it("an ordinary child failure is still retried", async () => {
    const f = fixture({});
    const broken: AgentWorkflow = { id: "broken", name: "Broken", nodes: [{ id: "x", kind: "agent", config: { agentId: "missing-agent" } }], edges: [] };
    const { result } = await f.run({ id: "sub", kind: "workflow", config: { workflow: broken as never, retry: f.retry } }, "go");
    expect(result.steps.find((step) => step.nodeId === "sub")).toMatchObject({ status: "failed", attempts: 3 });
  });
});
