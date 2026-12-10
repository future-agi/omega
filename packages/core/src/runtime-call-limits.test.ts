import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner } from "./workflow.js";
import { OmegaRunLimitExceededError, type RuntimeMiddleware } from "./runtime-middleware.js";
import { OMEGA_HANDOFF_TOOL_NAME, agent, createOmega } from "./index.js";
import type { AgentSpec, AgentWorkflow, JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./index.js";

// A scripted provider: each request gets the next scripted response (the last one repeats), and
// every request it received is kept so a test can count what was sent.
function scripted(responses: readonly ModelResponse[], id = "mw-model"): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id,
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const call = (id: string, name: string, args: JsonObject): ToolCall => ({ id, name, arguments: args });

// Two tools that record the arguments of every call that ran.
function recordingTool(name: string, field: string, calls: JsonObject[]) {
  return defineTool({
    name,
    description: `Look up a ${field}.`,
    inputSchema: {
      type: "object",
      properties: { [field]: { type: "string" } },
      required: [field],
      additionalProperties: false
    },
    async execute(input: JsonObject) {
      const { callId: _callId, ...rest } = input;
      calls.push({ tool: name, ...rest });
      return { [field]: String(input[field]), status: "shipped" };
    }
  });
}

const supportAgent: AgentSpec = {
  id: "support",
  name: "Support",
  instructions: "Help with orders.",
  model: "mw-model",
  tools: ["lookup_order", "track_parcel"],
  sandbox: { mode: "none" }
};

function runtimeWith(provider: ModelProvider, calls: JsonObject[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true })
      .register(recordingTool("lookup_order", "orderId", calls))
      .register(recordingTool("track_parcel", "parcelId", calls)),
    trace,
    ...extra
  });
  return { runtime, trace };
}

describe("run call limits", () => {
  it("maxModelCalls ends the run with OMEGA_MODEL_CALL_LIMIT before the request past the limit is sent", async () => {
    const provider = scripted([{ content: "", toolCalls: [call("c", "lookup_order", { orderId: "A-1" })] }]);
    const { runtime, trace } = runtimeWith(provider, [], { maxModelCalls: 2 });
    const error = await runtime.run(supportAgent, { input: "Loop." }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 2, attempted: 3, turn: 2 });
    expect(provider.seen).toHaveLength(2);
    const failed = (await trace.list()).find((event) => event.kind === "run.failed");
    expect(failed?.data).toMatchObject({ errorClass: "OmegaRunLimitExceededError", errorCode: "OMEGA_MODEL_CALL_LIMIT" });
  });

  it("maxModelCalls counts the final tool-free request", async () => {
    const script: ModelResponse[] = [
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "It shipped." }
    ];
    const exact = runtimeWith(scripted(script), [], { maxModelCalls: 2 });
    await expect(exact.runtime.run(supportAgent, { input: "Where?" })).resolves.toMatchObject({ content: "It shipped." });
    const tooFew = runtimeWith(scripted(script), [], { maxModelCalls: 1 });
    await expect(tooFew.runtime.run(supportAgent, { input: "Where?" })).rejects.toMatchObject({
      code: "OMEGA_MODEL_CALL_LIMIT",
      limit: 1,
      attempted: 2
    });
  });

  it("maxModelCalls counts a dualProcess escalation as a second request, and refuses it before the slow call", async () => {
    let fast = 0;
    let slow = 0;
    const dualProcess = {
      fast: () => { fast += 1; return { content: "fast draft" }; },
      slow: () => { slow += 1; return { content: "slow answer" }; },
      verify: () => false, // every fast answer is escalated
      deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" as const, metacognitiveCheckAvailable: true })
    };
    const capped = runtimeWith(scripted([{ content: "unused" }]), [], { maxModelCalls: 1, dualProcess });
    await expect(capped.runtime.run(supportAgent, { input: "Where?" })).rejects.toMatchObject({
      code: "OMEGA_MODEL_CALL_LIMIT",
      limit: 1,
      attempted: 2,
      turn: 0
    });
    expect({ fast, slow }).toEqual({ fast: 1, slow: 0 });

    const enough = runtimeWith(scripted([{ content: "unused" }]), [], { maxModelCalls: 2, dualProcess });
    await expect(enough.runtime.run(supportAgent, { input: "Where?" })).resolves.toMatchObject({ content: "slow answer" });
    expect({ fast, slow }).toEqual({ fast: 2, slow: 1 });
  });

  it("toolCallLimits ends the run with OMEGA_TOOL_CALL_LIMIT, and no call of the offending turn runs", async () => {
    const calls: JsonObject[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "", toolCalls: [call("c2", "lookup_order", { orderId: "A-2" }), call("c3", "lookup_order", { orderId: "A-3" })] },
      { content: "Done." }
    ]);
    const planned: string[] = [];
    const { runtime } = runtimeWith(provider, calls, { toolCallLimits: { lookup_order: 2 } });
    const error = await runtime
      .run(supportAgent, { input: "Check three orders." }, { onToolPlan: (plan) => { planned.push(plan.map((c) => c.id).join(",")); } })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "lookup_order", limit: 2, attempted: 3, turn: 1 });
    expect(calls).toEqual([{ tool: "lookup_order", orderId: "A-1" }]);
    expect(planned).toEqual(["c1"]); // the refused plan never reached onToolPlan
  });

  it("a tool not named in toolCallLimits has no limit, and 0 forbids a tool", async () => {
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "It shipped." }
    ]);
    const other = runtimeWith(provider, [], { toolCallLimits: { send_email: 0 } });
    await expect(other.runtime.run(supportAgent, { input: "Where?" })).resolves.toMatchObject({ content: "It shipped." });
    const forbidden = runtimeWith(scripted([{ content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] }]), [], {
      toolCallLimits: { lookup_order: 0 }
    });
    await expect(forbidden.runtime.run(supportAgent, { input: "Where?" })).rejects.toMatchObject({
      code: "OMEGA_TOOL_CALL_LIMIT",
      limit: 0,
      attempted: 1
    });
  });

  it("toolCallLimits['*'] limits all tools together, across turns and tools", async () => {
    const calls: JsonObject[] = [];
    const provider = scripted([
      { content: "", toolCalls: [call("c1", "lookup_order", { orderId: "A-1" })] },
      { content: "", toolCalls: [call("c2", "track_parcel", { parcelId: "P-1" })] },
      { content: "", toolCalls: [call("c3", "lookup_order", { orderId: "A-2" })] },
      { content: "Done." }
    ]);
    const { runtime, trace } = runtimeWith(provider, calls, { toolCallLimits: { "*": 2 } });
    const error = await runtime.run(supportAgent, { input: "Check everything." }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "*", limit: 2, attempted: 3, turn: 2 });
    expect((error as Error).message).toBe(
      "Run reached its limit of 2 tool calls in all (toolCallLimits['*']); the model asked for call 3, and no call of that turn ran."
    );
    expect(calls).toEqual([{ tool: "lookup_order", orderId: "A-1" }, { tool: "track_parcel", parcelId: "P-1" }]);
    const failed = (await trace.list()).find((event) => event.kind === "run.failed");
    expect(failed?.data).toMatchObject({ errorCode: "OMEGA_TOOL_CALL_LIMIT" });
  });

  it("a plan that would pass the total runs none of its calls; a tool's own limit is checked first", async () => {
    const calls: JsonObject[] = [];
    const planned: string[] = [];
    const plan = [
      call("c1", "lookup_order", { orderId: "A-1" }),
      call("c2", "track_parcel", { parcelId: "P-1" }),
      call("c3", "lookup_order", { orderId: "A-2" })
    ];
    const total = runtimeWith(scripted([{ content: "", toolCalls: plan }]), calls, { toolCallLimits: { "*": 2, lookup_order: 5 } });
    await expect(
      total.runtime.run(supportAgent, { input: "Check everything." }, { onToolPlan: (p) => { planned.push(p.map((c) => c.id).join(",")); } })
    ).rejects.toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "*", limit: 2, attempted: 3, turn: 0 });
    expect(calls).toEqual([]);
    expect(planned).toEqual([]);

    // The third call passes both limits; the tool's own limit is the one reported.
    const both = runtimeWith(scripted([{ content: "", toolCalls: plan }]), calls, { toolCallLimits: { "*": 2, lookup_order: 1 } });
    await expect(both.runtime.run(supportAgent, { input: "Check everything." })).rejects.toMatchObject({
      toolName: "lookup_order",
      limit: 1,
      attempted: 2
    });
    expect(calls).toEqual([]);
  });

  it("toolCallLimits counts the runtime's own tools: a handoff call is one call, and the routed hop counts from 0", async () => {
    const ran: JsonObject[] = [];
    // Each desk gets its own model, which keeps the id of the agent behind every request it receives.
    const deskWith = (toolCallLimits: Record<string, number>) => {
      const asked: string[] = [];
      const model: ModelProvider = {
        id: "desk-model",
        supports: ["text"],
        async generate(request: ModelRequest): Promise<ModelResponse> {
          asked.push(request.agent.id);
          if (request.agent.id === "triage") {
            return { content: "", toolCalls: [call("h1", OMEGA_HANDOFF_TOOL_NAME, { agent: "billing", reason: "A charge question." })] };
          }
          const first = asked.filter((id) => id === "billing").length === 1;
          return first ? { content: "", toolCalls: [call("b1", "lookup_order", { orderId: "A-1" })] } : { content: "Refunded A-1." };
        }
      };
      const app = createOmega({
        providers: [model],
        tools: [recordingTool("lookup_order", "orderId", ran)],
        toolCallLimits,
        agents: [
          agent({ id: "triage", name: "Triage", instructions: "Route.", model: "desk-model", handoffs: ["billing"] }),
          agent({ id: "billing", name: "Billing", instructions: "Fix billing.", model: "desk-model", tools: ["lookup_order"] })
        ],
        defaultAgent: "triage"
      });
      return { asked, run: () => app.run("I was charged twice.", { maxHandoffs: 1 }) };
    };

    // The handoff call itself passes "*": 0, so the run ends in triage and billing is never asked.
    const none = deskWith({ "*": 0 });
    await expect(none.run()).rejects.toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT", toolName: "*", limit: 0, attempted: 1, turn: 0 });
    expect(none.asked).toEqual(["triage"]);
    const noHandoffs = deskWith({ [OMEGA_HANDOFF_TOOL_NAME]: 0 });
    await expect(noHandoffs.run()).rejects.toMatchObject({ toolName: OMEGA_HANDOFF_TOOL_NAME, limit: 0 });
    expect(noHandoffs.asked).toEqual(["triage"]);
    expect(ran).toEqual([]);

    // With room for the handoff call, the hop it starts counts from 0, so billing's own call runs.
    const one = deskWith({ "*": 1 });
    await expect(one.run()).resolves.toMatchObject({ agentId: "billing", content: "Refunded A-1." });
    expect(one.asked).toEqual(["triage", "billing", "billing"]);
    expect(ran).toEqual([{ tool: "lookup_order", orderId: "A-1" }]);
  });

  it("a workflow step that reaches a limit fails once: a node's retry does not run it again", async () => {
    const provider = scripted([{ content: "", toolCalls: [call("c", "lookup_order", { orderId: "A-1" })] }]);
    const calls: JsonObject[] = [];
    const { runtime } = runtimeWith(provider, calls, { maxModelCalls: 1 });
    const workflow: AgentWorkflow = {
      id: "limited-flow",
      name: "Limited flow",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "support", kind: "agent", config: { agentId: "support", retry: { maxAttempts: 3, backoffMs: 0 } } },
        { id: "final", kind: "output", config: { inputFrom: "nodes.support.content" } }
      ],
      edges: [
        { id: "input-support", source: "input", target: "support" },
        { id: "support-final", source: "support", target: "final" }
      ]
    };
    const result = await new AgentWorkflowRunner({ runtime, agents: [supportAgent] }).run(workflow, { input: "Where is A-1?" });

    expect(result.status).toBe("failed");
    const step = result.steps.find((item) => item.nodeId === "support");
    expect(step).toMatchObject({ status: "failed", attempts: 1 });
    expect(step?.error).toContain("maxModelCalls");
    expect(provider.seen).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("checks the options when the runtime is built", () => {
    expect(() => new OmegaRuntime({ maxModelCalls: 0 })).toThrow(RangeError);
    expect(() => new OmegaRuntime({ maxModelCalls: 1.5 })).toThrow(RangeError);
    expect(() => new OmegaRuntime({ toolCallLimits: { search: -1 } })).toThrow(RangeError);
    expect(() => new OmegaRuntime({ toolCallLimits: { "*": 1.5 } })).toThrow("toolCallLimits['*'] must be a non-negative safe integer");
    expect(() => new OmegaRuntime({ middleware: [{ name: "" }] })).toThrow("needs a non-empty name");
    expect(() => new OmegaRuntime({ middleware: [{ name: "x", afterTool: "no" } as unknown as RuntimeMiddleware] })).toThrow(
      "Middleware 'x': afterTool must be a function."
    );
    expect(
      () =>
        new OmegaRuntime({
          middleware: [{ name: "x", beforeModel: () => undefined }],
          dualProcess: {
            fast: () => ({ content: "" }),
            slow: () => ({ content: "" }),
            deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" })
          }
        })
    ).toThrow("cannot be combined with dualProcess");
  });
});
