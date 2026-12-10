import { describe, expect, it } from "vitest";
import { modelCallLimitMiddleware, toolCallLimitMiddleware } from "./call-limit-middleware.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "mw-model", supports: ["text"], seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const callTurn = (id: string): ModelResponse => ({ content: "", toolCalls: [{ id, name: "lookup_order", arguments: { orderId: id } }] });
const agent: AgentSpec = { id: "support", name: "Support", instructions: "Help.", model: "mw-model", tools: ["lookup_order"], sandbox: { mode: "none" } };

function build(provider: ModelProvider, executed: string[], middleware: RuntimeMiddleware[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const tool = defineTool({
    name: "lookup_order", description: "Look up an order.",
    inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"], additionalProperties: false },
    async execute(input: JsonObject) { executed.push(String(input["orderId"])); return { status: "shipped" }; }
  });
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(tool), trace: new InMemoryTraceSink(), middleware, ...extra
  });
}

describe("call limits together with wrap hooks and jumpTo end", () => {
  it("ends gracefully at a model call limit while a wrapModelCall is present, and the wrap sees only the sent requests", async () => {
    const provider = scripted([callTurn("a"), callTurn("b"), { content: "never sent" }]);
    const wrapped: number[] = [];
    const wrap: RuntimeMiddleware = { name: "wrap", wrapModelCall: async (_request, next) => { wrapped.push(wrapped.length); return next(); } };
    const result = await build(provider, [], [wrap, modelCallLimitMiddleware({ runLimit: 2, exitBehavior: "finish" })]).run(agent, { input: "hi" });
    expect(result.stopReason).toBe("model_call_limit");
    expect(provider.seen).toHaveLength(2);
    expect(wrapped).toEqual([0, 1]);
  });

  it("counts a wrapModelCall retry toward maxModelCalls, so the next request finishes gracefully without a throw", async () => {
    const provider = scripted([callTurn("a"), { content: "done" }]);
    const retry: RuntimeMiddleware = { name: "retry", wrapModelCall: async (_request, next) => { await next(); return next(); } };
    const result = await build(provider, [], [retry], { maxModelCalls: 2, onModelCallLimit: "finish" }).run(agent, { input: "hi" });
    expect(result.stopReason).toBe("model_call_limit");
    expect(provider.seen).toHaveLength(2);
  });

  it("refuses a call over the tool limit before wrapToolCall, so the wrap never runs the refused call", async () => {
    const provider = scripted([callTurn("a"), callTurn("b"), { content: "done" }]);
    const executed: string[] = [];
    const wrapped: string[] = [];
    const wrap: RuntimeMiddleware = { name: "wrap", wrapToolCall: async (call, next) => { wrapped.push(call.id); return next(); } };
    const result = await build(provider, executed, [wrap, toolCallLimitMiddleware({ runLimit: 1 })]).run(agent, { input: "hi" });
    expect(executed).toEqual(["a"]);
    expect(wrapped).toEqual(["a"]);
    const refused = result.toolResults?.find((item) => item.id === "b");
    expect(refused).toMatchObject({ ok: false, error: "Tool call limit reached; this call was not run." });
    expect(result.content).toBe("done");
  });

  const jump: RuntimeMiddleware = { name: "jump", beforeModel: (request) => request.messages.some((m) => m.role === "tool") ? { jumpTo: "end", output: "Ended by middleware." } : undefined };

  it("settles the first signal in hook order when jumpTo end and a model limit finish arrive in the same request: jump first", async () => {
    const provider = scripted([callTurn("a"), { content: "never sent" }]);
    const result = await build(provider, [], [jump, modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "finish" })]).run(agent, { input: "hi" });
    expect(result.stopReason).toBe("middleware_end");
    expect(result.content).toBe("Ended by middleware.");
    expect(provider.seen).toHaveLength(1);
  });

  it("settles the first signal in hook order when jumpTo end and a model limit finish arrive in the same request: limit first", async () => {
    const provider = scripted([callTurn("a"), { content: "never sent" }]);
    const result = await build(provider, [], [modelCallLimitMiddleware({ runLimit: 1, exitBehavior: "finish" }), jump]).run(agent, { input: "hi" });
    expect(result.stopReason).toBe("model_call_limit");
    expect(result.content).not.toBe("Ended by middleware.");
    expect(provider.seen).toHaveLength(1);
  });
});
