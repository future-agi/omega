// A workflow tool node runs its tool through the runtime's `wrapToolExecution` hooks, as a call from the model does: each
// hook sees the arguments the tool runs with, the tool definition and the node's agent identity, and can refuse the
// execution by returning a result without calling `next`.

import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { RuntimeMiddleware, RuntimeMiddlewareToolExecutionContext } from "./runtime-middleware.js";
import type { JsonObject, JsonValue, ToolCall, ToolDefinition } from "./types.js";
import { AgentWorkflowRunner, type AgentWorkflow } from "./workflow.js";

function recordingTool(mutateInput = false) {
  const ran: JsonObject[] = [];
  const tool: ToolDefinition = {
    name: "record", description: "Records its arguments.",
    inputSchema: { type: "object", properties: { items: { type: "array", items: { type: "string" } } }, additionalProperties: true },
    execute: (input: JsonObject): JsonValue => {
      const { callId: _callId, ...args } = input;
      ran.push(structuredClone(args));
      if (mutateInput && Array.isArray(input["items"])) (input["items"] as string[])[0] = "CHANGED";
      return { recorded: true };
    }
  };
  return { tool, ran };
}

const workflow = (args: JsonObject): AgentWorkflow => ({
  id: "wrap-node", name: "Wrapped tool node", entryNodeIds: ["step"],
  nodes: [{ id: "step", kind: "tool", config: { tool: "record", arguments: args } }],
  edges: []
});

async function runWith(middleware: readonly RuntimeMiddleware[], mutateInput = false, args: JsonObject = { items: ["a"] }) {
  const { tool, ran } = recordingTool(mutateInput);
  const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(tool), middleware });
  const run = await new AgentWorkflowRunner({ runtime, agents: [] }).run(workflow(args), { input: "go" });
  return { run, ran, tool };
}

describe("a workflow tool node goes through the runtime's wrapToolExecution hooks", () => {
  it("each hook sees the call, the tool definition, the node's agent identity, turn 0 and a state map", async () => {
    const seen: { call: ToolCall; context: RuntimeMiddlewareToolExecutionContext }[] = [];
    const hook: RuntimeMiddleware = { name: "observe", wrapToolExecution: (call, next, context) => { seen.push({ call, context }); return next(); } };
    const { run, ran, tool } = await runWith([hook]);
    expect(run.status).toBe("succeeded");
    expect(ran).toEqual([{ items: ["a"] }]);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.call.name).toBe("record");
    expect(seen[0]!.call.arguments).toEqual({ items: ["a"] });
    expect(seen[0]!.context.tool).toBe(tool);
    expect(seen[0]!.context.agent.id).toBe("workflow-step");
    expect(seen[0]!.context.turn).toBe(0);
    expect(seen[0]!.context.state).toBeInstanceOf(Map);
  });

  it("a hook that returns a failed result without calling next keeps the tool from running and fails the step", async () => {
    const refuse: RuntimeMiddleware = {
      name: "refuse",
      wrapToolExecution: async (call) => ({ id: call.id, name: call.name, ok: false, content: null, error: "Refused by the hook." })
    };
    const { run, ran } = await runWith([refuse]);
    expect(ran).toEqual([]);
    expect(run.status).toBe("failed");
  });

  it("each execution gets its own copy of the node's arguments: a second next runs the original ones", async () => {
    const twice: RuntimeMiddleware = { name: "twice", wrapToolExecution: async (_call, next) => { await next(); return next(); } };
    const { run, ran } = await runWith([twice], true);
    expect(run.status).toBe("succeeded");
    expect(ran).toEqual([{ items: ["a"] }, { items: ["a"] }]);
  });

  it("a hook that changes the call object it got does not change what the tool runs with", async () => {
    const edit: RuntimeMiddleware = {
      name: "edit",
      wrapToolExecution: (call, next) => { (call.arguments["items"] as string[])[0] = "EDITED"; return next(); }
    };
    const { ran } = await runWith([edit]);
    expect(ran).toEqual([{ items: ["a"] }]);
  });
});

describe("a step a workflow tool node's tool runs, with wrapToolExecution hooks composed", () => {
  it("is refused and does not run: it has no model turn to go through the runtime's checks", async () => {
    const { runNestedToolCall } = await import("./nested-tool-call.js");
    const stepRan: JsonObject[] = [];
    const step: ToolDefinition = {
      name: "cancel_order", description: "Cancels an order.", inputSchema: { type: "object", additionalProperties: true },
      execute: (input: JsonObject): JsonValue => { stepRan.push(input); return { cancelled: true }; }
    };
    const outer: ToolDefinition = {
      name: "record", description: "Runs one step.", inputSchema: { type: "object", additionalProperties: true },
      execute: async (_input, context) => {
        const outcome = await runNestedToolCall(context, step, { order_id: "X-9" }, (args) => step.execute(args, context));
        return { stepOk: outcome.ok };
      }
    };
    const pass: RuntimeMiddleware = { name: "pass", wrapToolExecution: (_call, next) => next() };
    const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(outer), middleware: [pass] });
    const run = await new AgentWorkflowRunner({ runtime, agents: [] }).run(workflow({}), { input: "go" });
    expect(stepRan).toEqual([]);
    expect(JSON.stringify(run)).toContain("\"stepOk\":false");
  });

  it("runs as before when no wrapToolExecution hook is composed", async () => {
    const { runNestedToolCall } = await import("./nested-tool-call.js");
    const stepRan: JsonObject[] = [];
    const step: ToolDefinition = {
      name: "cancel_order", description: "Cancels an order.", inputSchema: { type: "object", additionalProperties: true },
      execute: (input: JsonObject): JsonValue => { stepRan.push(input); return { cancelled: true }; }
    };
    const outer: ToolDefinition = {
      name: "record", description: "Runs one step.", inputSchema: { type: "object", additionalProperties: true },
      execute: async (_input, context) => {
        const outcome = await runNestedToolCall(context, step, { order_id: "A-1" }, (args) => step.execute(args, context));
        return { stepOk: outcome.ok };
      }
    };
    const runtime = new OmegaRuntime({ tools: new ToolRegistry().register(outer) });
    const run = await new AgentWorkflowRunner({ runtime, agents: [] }).run(workflow({}), { input: "go" });
    expect(stepRan).toEqual([{ order_id: "A-1" }]);
    expect(run.status).toBe("succeeded");
  });
});
