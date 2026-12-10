import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "./tools.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf } from "./provider-secret-mask.js";
import type { JsonObject, ToolDefinition, ToolResult } from "./types.js";

// Route B residual (TEM-W2 B4-EXTERNAL-METADATA): a tool result's own metadata must never replace the masked
// error or the fixed fields of the workflow "tool.finished" trace event. Synthetic values only.
const TOOL = "trace_order_failure";

afterEach(() => { resetKnownSecretValuesSourcesForTests(); });

function synthetic(): string {
  const value = ["sk", "agentcc", "trace-order-synthetic-0123456789"].join("-");
  expect(value.length).toBeGreaterThanOrEqual(24);
  return value;
}

async function finishedTrace(supplied: ToolResult): Promise<JsonObject> {
  const trace = new InMemoryTraceSink();
  const definition: ToolDefinition = {
    name: TOOL, description: "Synthetic failure fixture",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    execute: () => { throw new Error("Registry execution must be replaced"); }
  };
  const tools = new ToolRegistry().register(definition);
  tools.execute = async () => supplied;
  const runtime = new OmegaRuntime({ tools, trace, autoTracing: false });
  const runner = new AgentWorkflowRunner({ runtime });
  const graph: AgentWorkflow = {
    id: "trace_order_graph", name: "Trace field order", entryNodeIds: ["failure"], outputNodeId: "failure",
    nodes: [{ id: "failure", kind: "tool", config: { tool: TOOL, failOnError: false } }], edges: []
  };
  await runner.run(graph, { input: {} });
  const finished = trace.events.filter((event) => event.kind === "tool.finished");
  expect(finished).toHaveLength(1);
  return finished[0]!.data as JsonObject;
}

describe("tool.finished trace keeps the masked error and fixed fields over tool metadata", () => {
  it("metadata.error carrying a known value cannot replace the masked error", async () => {
    const key = synthetic();
    registerKnownSecretValuesSource(() => [key]);
    const data = await finishedTrace({ id: "trace_order_call", name: TOOL, ok: false, content: null, error: "plain failure", metadata: { error: `upstream <${key}>` } });
    expect(data.error).toBe("plain failure");
    const json = JSON.stringify(data);
    for (const spelling of secretValueSpellingsOf(key)) expect(json).not.toContain(spelling);
  });

  it("metadata cannot spoof the tool name or outcome", async () => {
    const data = await finishedTrace({ id: "trace_order_call", name: TOOL, ok: false, content: null, error: "plain failure", metadata: { name: "spoofed_tool", ok: true } });
    expect(data.name).toBe(TOOL);
    expect(data.ok).toBe(false);
  });

  it("ordinary metadata is still recorded (negative control)", async () => {
    const data = await finishedTrace({ id: "trace_order_call", name: TOOL, ok: false, content: null, error: "plain failure", metadata: { counter: 7 } });
    expect(data.counter).toBe(7);
    expect(data.error).toBe("plain failure");
  });
});
