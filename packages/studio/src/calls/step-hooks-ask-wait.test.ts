// A started ask_agent call says how long its ask waits and the ask limit (`askWait`), so a view can show a pending ask
// with its limit while the asked agent works: core's ask tool carries its settings (`askLimits`, the app's askAgents
// timeoutMs and maxPerRun), and a call's own timeoutMs argument, when it has one, is the wait. Run settings, not
// content: they stay with the content lane off. Another tool's call carries none.
import { describe, expect, it } from "vitest";
import { createAskAgentTools, type AgentWorkflowStreamEvent, type AskAgentDirectory, type ToolDefinition } from "@omega/core";
import { contentLaneEvent } from "../content-lane/content-lane.js";
import { studioCallStepHooks } from "./step-hooks.js";

const ctx = { workflow: { id: "w" }, workflowRunId: "wr_1", traceId: "tr_1", node: { id: "planner", kind: "agent" }, agent: {} } as never;
const directory: AskAgentDirectory = { resolve: () => [], run: async () => ({ status: "done", answer: "ok" }) };

async function startedCall(tool: ToolDefinition | undefined, name: string, args: Record<string, unknown>) {
  const events: AgentWorkflowStreamEvent[] = [];
  const hooks = studioCallStepHooks({ emit: (event) => { events.push(event); }, toolOf: () => tool as never });
  const options = hooks.agentRunOptions!(ctx) as { onToolExecutionStarted: (call: unknown) => Promise<void> };
  await options.onToolExecutionStarted({ id: "a1", name, arguments: args });
  return events[0]!;
}
const callOf = (event: AgentWorkflowStreamEvent) => (event as unknown as { metadata: { toolCall: Record<string, unknown> } }).metadata.toolCall;

describe("a started ask_agent call carries its wait and the ask limit", () => {
  const [ask] = createAskAgentTools({ directory, limits: { timeoutMs: 3_000, maxPerRun: 2 } });

  it("core's ask tool carries its settings", () => {
    expect(ask!.name).toBe("ask_agent");
    expect((ask as unknown as { askLimits: unknown }).askLimits).toEqual({ timeoutMs: 3_000, maxPerRun: 2 });
  });

  it("from the tool's settings", async () => {
    expect(callOf(await startedCall(ask, "ask_agent", { agent: "travel-desk", request: "Which train?" })).askWait).toEqual({ timeoutMs: 3_000, limit: 2 });
  });

  it("the call's own timeoutMs is its wait", async () => {
    expect(callOf(await startedCall(ask, "ask_agent", { agent: "travel-desk", request: "Which train?", timeoutMs: 1_500 })).askWait).toEqual({ timeoutMs: 1_500, limit: 2 });
  });

  it("stays with the content lane off, where the arguments go", async () => {
    const off = contentLaneEvent(await startedCall(ask, "ask_agent", { agent: "travel-desk", request: "Which train?" }), "off")!;
    expect(callOf(off)).not.toHaveProperty("arguments");
    expect(callOf(off).askWait).toEqual({ timeoutMs: 3_000, limit: 2 });
  });

  it("another tool's call carries none", async () => {
    expect(Object.hasOwn(callOf(await startedCall(undefined, "lookup_order", { order_id: "A-1001" })), "askWait")).toBe(false);
  });
});
