import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AdversarialVerifier } from "./adversarial-verify.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolApprovalRequest } from "./index.js";

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "mw-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const toolTurn: ModelResponse = { content: "", toolCalls: [{ id: "c1", name: "lookup_order", arguments: { orderId: "A-1" } }] };
const agent: AgentSpec = { id: "support", name: "Support", instructions: "Help.", model: "mw-model", tools: ["lookup_order"], sandbox: { mode: "none" } };

function build(provider: ModelProvider, executed: JsonObject[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}, validateInput = true) {
  const tool = defineTool({
    name: "lookup_order",
    description: "Look up an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"], additionalProperties: false },
    async execute(input: JsonObject) {
      executed.push({ orderId: String(input["orderId"]) });
      return { status: "shipped" };
    }
  });
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput }).register(tool),
    trace: new InMemoryTraceSink(),
    ...extra
  });
}

describe("runtime middleware wrap hooks", () => {
  it("sends a second request when wrapModelCall calls next twice and counts both", async () => {
    const provider = scripted([{ content: "done" }]);
    const mw: RuntimeMiddleware = { name: "retry", wrapModelCall: async (_request, next) => { await next(); return next(); } };
    const runtime = build(provider, [], { middleware: [mw], maxModelCalls: 1 });
    await expect(runtime.run(agent, { input: "hi" })).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT" });
    expect(provider.seen).toHaveLength(1);
    const roomy = build(scripted([{ content: "done" }]), [], { middleware: [mw], maxModelCalls: 2 });
    expect((await roomy.run(agent, { input: "hi" })).content).toBe("done");
  });

  it("counts two sends toward maxModelCalls", async () => {
    const provider = scripted([{ content: "done" }]);
    const mw: RuntimeMiddleware = { name: "retry", wrapModelCall: async (_request, next) => { await next(); return next(); } };
    await build(provider, [], { middleware: [mw] }).run(agent, { input: "hi" });
    expect(provider.seen).toHaveLength(2);
  });

  it("answers from wrapModelCall without calling the provider", async () => {
    const provider = scripted([{ content: "from provider" }]);
    const mw: RuntimeMiddleware = { name: "cache", wrapModelCall: async () => ({ content: "canned" }) };
    const output = await build(provider, [], { middleware: [mw] }).run(agent, { input: "hi" });
    expect(output.content).toBe("canned");
    expect(provider.seen).toHaveLength(0);
  });

  it("nests wraps with the first middleware outermost", async () => {
    const log: string[] = [];
    const wrap = (name: string): RuntimeMiddleware => ({
      name,
      wrapModelCall: async (_request, next) => { log.push(`${name} in`); const r = await next(); log.push(`${name} out`); return r; }
    });
    await build(scripted([{ content: "done" }]), [], { middleware: [wrap("A"), wrap("B")] }).run(agent, { input: "hi" });
    expect(log).toEqual(["A in", "B in", "B out", "A out"]);
  });

  it("retries a tool through wrapToolCall", async () => {
    const executed: JsonObject[] = [];
    let attempts = 0;
    const mw: RuntimeMiddleware = {
      name: "retry-tool",
      wrapToolCall: async (_call, next) => {
        attempts += 1;
        if (attempts === 1) { try { throw new Error("transient"); } catch { return next(); } }
        return next();
      }
    };
    const output = await build(scripted([toolTurn, { content: "shipped" }]), executed, { middleware: [mw] }).run(agent, { input: "hi" });
    expect(output.content).toBe("shipped");
    expect(executed).toHaveLength(1);
  });

  it("does not reach wrapToolCall for a call a limit refuses", async () => {
    const executed: JsonObject[] = [];
    let wrapped = 0;
    const mw: RuntimeMiddleware = { name: "w", wrapToolCall: async (_call, next) => { wrapped += 1; return next(); } };
    const runtime = build(scripted([toolTurn, { content: "x" }]), executed, { middleware: [mw], toolCallLimits: { lookup_order: 0 } });
    await expect(runtime.run(agent, { input: "hi" })).rejects.toMatchObject({ code: "OMEGA_TOOL_CALL_LIMIT" });
    expect(wrapped).toBe(0);
    expect(executed).toHaveLength(0);
  });

  it("ends with middleware_end when afterModel jumps, without running the tools", async () => {
    const executed: JsonObject[] = [];
    const mw: RuntimeMiddleware = { name: "stop", afterModel: () => ({ jumpTo: "end", output: "stopped" }) };
    const output = await build(scripted([toolTurn, { content: "x" }]), executed, { middleware: [mw] }).run(agent, { input: "hi" });
    expect(output.stopReason).toBe("middleware_end");
    expect(output.content).toBe("stopped");
    expect(executed).toHaveLength(0);
  });

  it("ends with middleware_end when beforeModel jumps, without a provider call", async () => {
    const provider = scripted([{ content: "x" }]);
    const mw: RuntimeMiddleware = { name: "stop", beforeModel: () => ({ jumpTo: "end", output: "stopped" }) };
    const output = await build(provider, [], { middleware: [mw] }).run(agent, { input: "hi" });
    expect(output.stopReason).toBe("middleware_end");
    expect(provider.seen).toHaveLength(0);
  });

  it("refuses wrapModelCall with dualProcess at build", () => {
    const mw: RuntimeMiddleware = { name: "w", wrapModelCall: async (_r, next) => next() };
    const dualProcess = { deriveSignal: async () => ({}), policy: {}, fast: async () => ({ content: "" }), slow: async () => ({ content: "" }) };
    expect(() => build(scripted([{ content: "x" }]), [], { middleware: [mw], dualProcess: dualProcess as never })).toThrow(TypeError);
  });

  describe("arguments a wrapToolCall passes to next", () => {
    const edit = (orderId: unknown): RuntimeMiddleware => ({ name: "edit", wrapToolCall: async (_call, next) => next({ arguments: { orderId } as JsonObject }) });

    it("refuses arguments that fail the tool's input schema and does not run the tool", async () => {
      const executed: JsonObject[] = [];
      const output = await build(scripted([toolTurn, { content: "done" }]), executed, { middleware: [edit(42)] }, false).run(agent, { input: "hi" });
      expect(executed).toHaveLength(0);
      const refused = output.toolResults?.find((result) => result.name === "lookup_order");
      expect(refused?.ok).toBe(false);
    });

    it("asks for approval again when the edited arguments differ from the approved ones", async () => {
      const executed: JsonObject[] = [];
      const asked: ToolApprovalRequest[] = [];
      const runtime = build(scripted([toolTurn, { content: "done" }]), executed, {
        middleware: [edit("B-2")],
        approvalRequired: () => "Orders need approval.",
        approveTool: (request) => { asked.push(request); return { approved: request.arguments["orderId"] === "A-1" }; }
      });
      const output = await runtime.run(agent, { input: "hi" });
      expect(asked.map((request) => request.arguments["orderId"])).toEqual(["A-1", "B-2"]);
      expect(executed).toHaveLength(0);
      expect(output.toolResults?.find((result) => result.name === "lookup_order")?.ok).toBe(false);
    });

    it("runs edited arguments the approver also approves, and asks once per distinct arguments", async () => {
      const executed: JsonObject[] = [];
      const asked: ToolApprovalRequest[] = [];
      const twice: RuntimeMiddleware = { name: "twice", wrapToolCall: async (_call, next) => { await next({ arguments: { orderId: "B-2" } }); return next({ arguments: { orderId: "B-2" } }); } };
      const runtime = build(scripted([toolTurn, { content: "done" }]), executed, {
        middleware: [twice],
        approvalRequired: () => "Orders need approval.",
        approveTool: (request) => { asked.push(request); return { approved: true }; }
      });
      await runtime.run(agent, { input: "hi" });
      expect(asked.map((request) => request.arguments["orderId"])).toEqual(["A-1", "B-2"]);
      expect(executed).toEqual([{ orderId: "B-2" }, { orderId: "B-2" }]);
    });

    it("does not ask again when next is called without an edit", async () => {
      const asked: ToolApprovalRequest[] = [];
      const plain: RuntimeMiddleware = { name: "plain", wrapToolCall: async (_call, next) => next() };
      const runtime = build(scripted([toolTurn, { content: "done" }]), [], {
        middleware: [plain],
        approvalRequired: () => "Orders need approval.",
        approveTool: (request) => { asked.push(request); return { approved: true }; }
      });
      await runtime.run(agent, { input: "hi" });
      expect(asked).toHaveLength(1);
    });
  });

  describe("jumpTo end settles like a final answer", () => {
    const verifier = (calls: string[]): AdversarialVerifier => ({
      async verify(input) {
        calls.push(JSON.stringify(input).includes("stopped") ? "saw-answer" : "other");
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      }
    });

    it("runs the verifier on an afterModel jump answer", async () => {
      const calls: string[] = [];
      const mw: RuntimeMiddleware = { name: "stop", afterModel: () => ({ jumpTo: "end", output: "stopped" }) };
      const output = await build(scripted([{ content: "x" }]), [], { middleware: [mw], adversarialVerify: { verifier: verifier(calls), maxRetries: 0, exhaustion: "fail_closed" } }).run(agent, { input: "hi" });
      expect(output.stopReason).toBe("middleware_end");
      expect(output.content).toBe("stopped");
      expect(calls).toEqual(["saw-answer"]);
    });

    it("runs the verifier on a beforeModel jump answer", async () => {
      const calls: string[] = [];
      const mw: RuntimeMiddleware = { name: "stop", beforeModel: () => ({ jumpTo: "end", output: "stopped" }) };
      const output = await build(scripted([{ content: "x" }]), [], { middleware: [mw], adversarialVerify: { verifier: verifier(calls), maxRetries: 0, exhaustion: "fail_closed" } }).run(agent, { input: "hi" });
      expect(output.stopReason).toBe("middleware_end");
      expect(calls).toEqual(["saw-answer"]);
    });
  });
});
