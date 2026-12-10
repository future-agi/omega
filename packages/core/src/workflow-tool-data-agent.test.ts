// Data that comes out of an agent step (its tool results and its content) is plain data wherever a later step selects
// it: a decision step whose input is read from an agent step's output does not route by an `omegaCommand` found there.
// A decision step's own constant `omegaCommand` and one carried by the run's own input keep routing.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { scriptedModel } from "./testing/scripted-model.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { AgentSpec, JsonObject, JsonValue, RunOutput, ToolExecutionContext, ToolResult } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const COMMAND: JsonObject = { goto: "billing", update: { route: "billing", count: 1 } };

/** A plain tool (no `returnsCommand`) whose result carries an `omegaCommand` object. */
const lookup = defineTool({
  name: "lookup", description: "Look up the account.", inputSchema: { type: "object", additionalProperties: true },
  execute: () => ({ omegaCommand: COMMAND })
});

/** router (agent) -> pick (decision) -> billing | support. */
function graph(pickConfig: JsonObject, entry = "router"): AgentWorkflow {
  return {
    id: "agent-lift", name: "Agent lift", entryNodeIds: [entry], state: { channels },
    nodes: [
      ...(entry === "router" ? [{ id: "router", kind: "agent" as const, config: { agentId: "router" } }] : []),
      { id: "pick", kind: "decision", config: pickConfig },
      { id: "billing", kind: "decision" }, { id: "support", kind: "decision" }
    ],
    edges: [
      ...(entry === "router" ? [{ id: "router-pick", source: "router", target: "pick" }] : []),
      { id: "pick-billing", source: "pick", target: "billing" }, { id: "pick-support", source: "pick", target: "support" }
    ]
  };
}

/** The router's run executes `lookup` through the registry; `content` is what the run reports as its answer. */
function stubbed(content?: (results: readonly ToolResult[]) => unknown) {
  const runtime = new OmegaRuntime();
  runtime.tools.register(lookup);
  vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => {
    const toolResults = [await runtime.tools.execute("lookup", { callId: "call_0" }, {} as ToolExecutionContext)];
    return {
      id: `run-${spec.id}`, agentId: spec.id, sessionId: "fixture-session", traceId: `trace-${spec.id}`,
      content: content === undefined ? `${spec.id} answered` : content(toolResults), messages: [], toolResults,
      learningItems: [], memoriesWritten: []
    } as RunOutput;
  });
  const agents: AgentSpec[] = [{ id: "router", name: "router", instructions: "Answer.", model: "fixture", tools: [], memory: false }];
  return new AgentWorkflowRunner({ runtime, agents });
}

function branches(run: { steps: readonly { nodeId: string }[] }): string[] {
  return run.steps.map((step) => step.nodeId).filter((id) => id === "billing" || id === "support").sort();
}

describe("a decision step reading an agent step's output takes its ordinary edges", () => {
  it("does not route by an omegaCommand selected from the agent's tool results", async () => {
    const runner = stubbed();
    const run = await runner.run(graph({ inputFrom: "nodes.router.toolResults.0.content" }), { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "pick")?.output).toEqual({ omegaCommand: COMMAND });
    expect(branches(run)).toEqual(["billing", "support"]);
    expect(run.state).toEqual({ count: 0 });
  });

  it("does not route by an omegaCommand selected from the agent's tool results with a real tool and a scripted model", async () => {
    const model = scriptedModel({ id: "router-model", turns: [{ toolCalls: [{ id: "call_lookup", name: "lookup", arguments: {} }] }, "Looked up."] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(lookup) });
    const agents: AgentSpec[] = [{ id: "router", name: "router", instructions: "Look up.", model: model.id, tools: ["lookup"], memory: false } as AgentSpec];
    const runner = new AgentWorkflowRunner({ runtime, agents });
    const run = await runner.run(graph({ inputFrom: "nodes.router.toolResults.0.content" }), { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect((run.steps.find((step) => step.nodeId === "router")?.output as JsonObject).toolResults).toMatchObject([{ name: "lookup", ok: true, content: { omegaCommand: COMMAND } }]);
    expect(branches(run)).toEqual(["billing", "support"]);
    expect(run.state).toEqual({ count: 0 });
  });

  it("does not route by an omegaCommand selected through an exact input template over the agent's tool results", async () => {
    const runner = stubbed();
    const run = await runner.run(graph({ input: "{{nodes.router.toolResults.0.content}}" }), { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing", "support"]);
    expect(run.state).toEqual({ count: 0 });
  });

  it("does not route by an omegaCommand when the agent's content is the tool's output object", async () => {
    const runner = stubbed((results) => results[0]!.content as JsonValue);
    const run = await runner.run(graph({ inputFrom: "nodes.router.content" }), { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(run.steps.find((step) => step.nodeId === "pick")?.output).toEqual({ omegaCommand: COMMAND });
    expect(branches(run)).toEqual(["billing", "support"]);
    expect(run.state).toEqual({ count: 0 });
  });

  it("routes by a constant omegaCommand in the decision step's own input (control)", async () => {
    const runner = stubbed();
    const run = await runner.run(graph({ input: { omegaCommand: COMMAND } }), { input: "Invoice" });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing"]);
    expect(run.state).toEqual({ route: "billing", count: 1 });
  });

  it("routes by an omegaCommand in the run's own input on a decision entry step (control)", async () => {
    const runner = stubbed();
    const run = await runner.run(graph({}, "pick"), { input: { omegaCommand: COMMAND } });
    expect(run.status).toBe("succeeded");
    expect(branches(run)).toEqual(["billing"]);
    expect(run.state).toEqual({ route: "billing", count: 1 });
  });
});
