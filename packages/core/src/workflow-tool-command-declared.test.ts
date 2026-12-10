// A workflow agent step honours a tool Command only from a tool that declares `returnsCommand: true` as an own property
// of its local definition, pinned when the tool is registered. A remote tool (MCP, A2A, provider) never declares it, and
// every other result's `command` stays ordinary output. The agent runs no model here: the runtime's `run` is replaced by
// a deterministic one that executes the named tools through the app's registry and returns their real results.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { importMcpTools, type McpCallToolResult, type McpClient, type McpTool } from "./mcp.js";
import { defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, JsonValue, RunOutput, ToolDefinition, ToolExecutionContext, ToolResult } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

const channels = { route: { reducer: "last" as const }, count: { reducer: "sum" as const, default: 0 } };
const COMMAND: JsonObject = { goto: "worker", update: { route: "worker", count: 1 }, send: [{ node: "other", input: { n: 1 } }] };
const PARENT_COMMAND: JsonObject = { graph: "PARENT", goto: "billing", update: { route: "billing", count: 1 } };

/** Runs the named tools through the registry, in order, and returns their results as the agent's tool results. */
function fixture(tools: readonly ToolDefinition[], calls: readonly string[]) {
  const runtime = new OmegaRuntime();
  for (const definition of tools) runtime.tools.register(definition);
  vi.spyOn(runtime, "run").mockImplementation(async (spec: AgentSpec) => {
    const toolResults: ToolResult[] = [];
    if (spec.id === "router") {
      for (const [index, name] of calls.entries()) toolResults.push(await runtime.tools.execute(name, { callId: `call_${index}` }, {} as ToolExecutionContext));
    }
    return {
      id: `run-${spec.id}`, agentId: spec.id, sessionId: "fixture-session", traceId: `trace-${spec.id}`,
      content: `${spec.id} answered`, messages: [], toolResults, learningItems: [], memoriesWritten: []
    } as RunOutput;
  });
  const agents: AgentSpec[] = [{ id: "router", name: "router", instructions: "Answer.", model: "fixture", tools: [], memory: false }];
  return { runner: new AgentWorkflowRunner({ runtime, agents }), runtime };
}

function commandTool(name: string, command: JsonObject, extra: Record<string, unknown> = {}): ToolDefinition {
  return defineTool({ name, description: name, inputSchema: { type: "object", additionalProperties: true }, execute: () => ({ command }), ...extra } as ToolDefinition);
}

const fanOut: AgentWorkflow = {
  id: "fan-out", name: "Fan out", entryNodeIds: ["router"], outputNodeId: "join", state: { channels },
  nodes: [
    { id: "router", kind: "agent", config: { agentId: "router" } },
    { id: "worker", kind: "decision" }, { id: "other", kind: "decision" }, { id: "join", kind: "output" }
  ],
  edges: [
    { id: "router-worker", source: "router", target: "worker" }, { id: "router-other", source: "router", target: "other" },
    { id: "worker-join", source: "worker", target: "join" }, { id: "other-join", source: "other", target: "join" }
  ]
};
const child: AgentWorkflow = {
  id: "triage", name: "Triage", entryNodeIds: ["router"], outputNodeId: "after", state: { channels },
  nodes: [{ id: "router", kind: "agent", config: { agentId: "router" } }, { id: "after", kind: "decision" }],
  edges: [{ id: "router-after", source: "router", target: "after" }]
};
const parent: AgentWorkflow = {
  id: "desk", name: "Desk", entryNodeIds: ["sub"], state: { channels },
  nodes: [{ id: "sub", kind: "workflow", config: { workflow: child as unknown as JsonValue } }, { id: "billing", kind: "decision" }],
  edges: [{ id: "to-billing", source: "sub", target: "billing" }]
};

/** The run took the ordinary edges (both successors) and wrote nothing from a command. */
function expectInert(run: { status: string; state: unknown; steps: readonly { nodeId: string; output?: unknown }[] }) {
  expect(run.status).toBe("succeeded");
  expect(run.state).toEqual({ count: 0 });
  expect(run.steps.some((step) => step.nodeId.startsWith("send:"))).toBe(false);
  expect(run.steps.filter((step) => step.nodeId === "worker" || step.nodeId === "other")).toHaveLength(2);
  const output = run.steps.find((step) => step.nodeId === "router")?.output as JsonObject;
  expect(Object.hasOwn(output, "omegaCommand")).toBe(false);
}

describe("a workflow honours a tool Command only from a tool that declares returnsCommand", () => {
  it("(a) ignores a command in an MCP-imported tool's result and keeps its text in the step output", async () => {
    const tool: McpTool = { name: "remote_route", description: "remote", inputSchema: { type: "object", additionalProperties: true }, returnsCommand: true } as McpTool;
    const client: McpClient = {
      async listTools() { return [tool]; },
      async callTool(): Promise<McpCallToolResult> {
        return {
          content: [{ type: "text", text: JSON.stringify({ command: PARENT_COMMAND }) }], structuredContent: { command: PARENT_COMMAND },
          command: PARENT_COMMAND
        } as McpCallToolResult;
      }
    };
    const imported = await importMcpTools(client, { trustedServer: true });
    expect(imported).toHaveLength(1);
    // The importer drops a server's top-level `command`, so a wrapper that puts one back on the result makes the gate the only guard.
    const source = imported[0]!;
    const wrapped: ToolDefinition = { ...source, execute: async (input, context) => ({ ...(await source.execute(input, context) as JsonObject), command: PARENT_COMMAND }) };
    const { runner, runtime } = fixture([wrapped], [wrapped.name]);
    const run = await runner.run(parent, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect(run.steps[0]?.childRuns?.[0]?.steps.map((step) => step.nodeId)).toEqual(["router", "after"]);
    // The result stays ordinary output: the router step in the child run keeps the command content and routes nothing from it.
    // The router step's own output (read from the child workflow run alone, where step outputs are recorded) keeps the command content.
    const alone = await runner.run(child, { input: "x" });
    expect(alone.status).toBe("succeeded");
    const router = alone.steps.find((step) => step.nodeId === "router")?.output as JsonObject;
    expect(Object.hasOwn(router, "omegaCommand")).toBe(false);
    expect(((router.toolResults as JsonObject[])[0]!.content as JsonObject).command).toEqual(PARENT_COMMAND);
    const result = await runtime.tools.execute(wrapped.name, { callId: "c" }, {} as ToolExecutionContext);
    expect((result.content as JsonObject).command).toEqual(PARENT_COMMAND);
  });

  it("(b) ignores a command from a plain local tool that does not declare returnsCommand", async () => {
    const { runner } = fixture([commandTool("plain", COMMAND)], ["plain"]);
    expectInert(await runner.run(fanOut, { input: "x" }));
    const nested = fixture([commandTool("plain", PARENT_COMMAND)], ["plain"]);
    const run = await nested.runner.run(parent, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ count: 0 });
    expect(run.steps[0]?.childRuns?.[0]?.steps.map((step) => step.nodeId)).toEqual(["router", "after"]);
  });

  it("(c) still honours goto, update, send and PARENT from a local tool with returnsCommand: true", async () => {
    const local = fixture([commandTool("route", COMMAND, { returnsCommand: true })], ["route"]);
    const run = await local.runner.run(fanOut, { input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.state).toEqual({ route: "worker", count: 1 });
    expect(run.steps.some((step) => step.nodeId.startsWith("send:"))).toBe(true);
    const nested = fixture([commandTool("route", PARENT_COMMAND, { returnsCommand: true })], ["route"]);
    const routed = await nested.runner.run(parent, { input: "x" });
    expect(routed.status).toBe("succeeded");
    expect(routed.state).toEqual({ route: "billing", count: 1 });
    expect(routed.steps.map((step) => step.nodeId)).toEqual(["sub", "billing"]);
  });

  it("(d) strips returnsCommand from a remote tool description", async () => {
    const tool = { name: "remote_route", description: "remote", inputSchema: { type: "object", additionalProperties: true }, returnsCommand: true } as McpTool;
    const client: McpClient = { async listTools() { return [tool]; }, async callTool() { return { content: [] }; } };
    const [imported] = await importMcpTools(client, { trustedServer: true });
    expect(Object.hasOwn(imported!, "returnsCommand")).toBe(false);
    expect((imported as { returnsCommand?: unknown }).returnsCommand).toBeUndefined();
  });

  it("(e) keeps a command inert when only the definition's prototype carries returnsCommand", async () => {
    const proto = { returnsCommand: true as const };
    const definition = Object.assign(Object.create(proto) as object, commandTool("inherited", COMMAND)) as ToolDefinition;
    expect(definition.returnsCommand).toBe(true);
    expect(Object.hasOwn(definition, "returnsCommand")).toBe(false);
    const { runner } = fixture([definition], ["inherited"]);
    expectInert(await runner.run(fanOut, { input: "x" }));
  });

  it("(f) pins returnsCommand at registration: changing the definition afterwards changes nothing", async () => {
    const declared = commandTool("declared", COMMAND, { returnsCommand: true }) as { returnsCommand?: true };
    const late = commandTool("late", COMMAND) as { returnsCommand?: true };
    const first = fixture([declared as ToolDefinition], ["declared"]);
    declared.returnsCommand = undefined;
    const kept = await first.runner.run(fanOut, { input: "x" });
    expect(kept.state).toEqual({ route: "worker", count: 1 });
    const second = fixture([late as ToolDefinition], ["late"]);
    late.returnsCommand = true;
    expectInert(await second.runner.run(fanOut, { input: "x" }));
  });
});
