import { describe, expect, it, vi } from "vitest";
import {
  OmegaRuntime, ProviderRegistry, ToolRegistry,
  type AgentSpec, type JsonObject, type ModelRequest
} from "@omega/core";
import * as adapter from "./index.js";
import type { LangChainChatModelLike } from "./index.js";

const agent: AgentSpec = {
  id: "chat-adapter-agent", name: "Chat adapter agent",
  instructions: "Use lookup when needed, then answer.", model: "langchain-chat", tools: ["lookup"]
};
const schema = {
  name: "lookup", description: "Look up a value",
  inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
};
const boundTool = {
  type: "function",
  function: { name: schema.name, description: schema.description, parameters: schema.inputSchema }
};
function request(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return { agent, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], ...overrides };
}

describe("LangChain chat model adapter", () => {
  it("maps system, user, assistant and tool messages to LangChain message objects", async () => {
    const invoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({ content: "done" }));
    const model = adapter.fromLangChainChatModel({ invoke }, { id: agent.model });
    const messages: ModelRequest["messages"] = [
      { role: "system", content: "Be helpful." },
      { role: "user", content: "Find omega." },
      { role: "assistant", content: "Checking.", toolCalls: [{ id: "lookup-1", name: "lookup", arguments: { query: "omega" } }] },
      { role: "tool", name: "lookup", content: "found", toolCallId: "lookup-1" }
    ];
    await model.generate(request({ messages }));
    expect(invoke).toHaveBeenCalledWith([
      { role: "system", content: "Be helpful." },
      { role: "user", content: "Find omega." },
      { role: "assistant", content: "Checking.", tool_calls: [{ id: "lookup-1", name: "lookup", args: { query: "omega" } }] },
      { role: "tool", content: "found", tool_call_id: "lookup-1" }
    ], { signal: undefined });
    expect(invoke.mock.calls[0]?.[0]).not.toBe(messages);
    expect(messages[2]?.toolCalls?.[0]?.arguments).toEqual({ query: "omega" });
    await model.generate(request({ messages: [
      { role: "developer", content: "Stay concise." },
      { role: "user", content: [{ type: "text", text: "parts" }] },
      { role: "tool", content: "legacy result", name: "legacy-call" }
    ] }));
    expect(invoke).toHaveBeenLastCalledWith([
      { role: "developer", content: "Stay concise." },
      { role: "user", content: [{ type: "text", text: "parts" }] },
      { role: "tool", content: "legacy result", tool_call_id: "legacy-call" }
    ], { signal: undefined });
  });

  it("returns text content and usage", async () => {
    const invoke = vi.fn<LangChainChatModelLike["invoke"]>()
      .mockResolvedValueOnce({ content: "hello", usage_metadata: { input_tokens: 12, output_tokens: 3 } })
      .mockResolvedValueOnce({ content: [
        { type: "text", text: "hello " }, { type: "image_url", image_url: "ignored" },
        { type: "text", text: "world" }, { type: "reasoning", text: "not answer text" }, null
      ], usage_metadata: { input_tokens: 0 } })
      .mockResolvedValueOnce({ content: "" });
    const model = adapter.fromLangChainChatModel({ invoke }, { id: agent.model });
    expect(model.id).toBe(agent.model);
    expect(model.supports).toEqual(["text"]);
    expect(model.billing).toBe("paid");
    expect(await model.generate(request())).toMatchObject({
      content: "hello", usage: { inputTokens: 12, outputTokens: 3 }
    });
    const parts = await model.generate(request());
    expect(parts.content).toBe("hello world");
    expect(parts.usage).toEqual({ inputTokens: 0 });
    expect(Object.hasOwn(parts.usage!, "outputTokens")).toBe(false);
    const empty = await model.generate(request());
    expect(empty.content).toBe("");
    expect(empty.usage).toBeUndefined();
    expect(empty.toolCalls).toBeUndefined();
    const free = adapter.fromLangChainChatModel({ invoke }, {
      id: "local-chat", supports: ["text", "image"], billing: "free"
    });
    expect(free.id).toBe("local-chat");
    expect(free.supports).toEqual(["text", "image"]);
    expect(free.billing).toBe("free");
  });

  it("binds tools and maps tool calls back to Omega tool calls", async () => {
    const invoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({ content: "unbound" }));
    const boundInvoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({
      content: "", tool_calls: [
        { id: "call-1", name: "lookup", args: { query: "omega", nested: { limit: 2 } } },
        { name: "lookup", args: { query: "other" } },
        { name: "lookup", args: {} }
      ]
    }));
    const bindTools = vi.fn(() => ({ invoke: boundInvoke }));
    const model = adapter.fromLangChainChatModel({ invoke, bindTools }, { id: agent.model });
    const result = await model.generate(request({ tools: [schema] }));
    expect(bindTools).toHaveBeenCalledWith([boundTool]);
    expect(invoke).not.toHaveBeenCalled();
    expect(boundInvoke).toHaveBeenCalledWith([{ role: "user", content: "hello" }], { signal: undefined });
    expect(result.toolCalls).toEqual([
      { id: "call-1", name: "lookup", arguments: { query: "omega", nested: { limit: 2 } } },
      { id: expect.any(String), name: "lookup", arguments: { query: "other" } },
      { id: expect.any(String), name: "lookup", arguments: {} }
    ]);
    const next = await model.generate(request({ tools: [schema] }));
    const generatedIds = [...result.toolCalls!.slice(1), ...next.toolCalls!.slice(1)].map((call) => call.id);
    expect(generatedIds.every((id) => id.length > 0)).toBe(true);
    expect(new Set(generatedIds).size).toBe(generatedIds.length);
    await adapter.fromLangChainChatModel({ invoke }, { id: agent.model })
      .generate(request({ tools: [schema] }));
    expect(invoke).toHaveBeenLastCalledWith([{ role: "user", content: "hello" }], {
      signal: undefined, tools: [boundTool]
    });
    const bindError = new Error("cannot bind tools");
    const failing = adapter.fromLangChainChatModel({ invoke, bindTools() { throw bindError; } }, { id: agent.model });
    await expect(failing.generate(request({ tools: [schema] }))).rejects.toBe(bindError);
  });

  it("forwards the AbortSignal", async () => {
    const controller = new AbortController();
    const invoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({ content: "ok" }));
    const bound = { invoke };
    const bindTools = vi.fn(() => bound);
    const model = adapter.fromLangChainChatModel({ invoke, bindTools }, { id: agent.model });
    await model.generate(request({ signal: controller.signal }));
    expect(bindTools).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0]?.[1]?.signal).toBe(controller.signal);
    await model.generate(request({ tools: [schema], signal: controller.signal }));
    expect(bindTools).toHaveBeenCalledWith([boundTool]);
    expect(invoke.mock.calls[1]?.[1]?.signal).toBe(controller.signal);
    controller.abort();
    expect(invoke.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    const error = new Error("upstream invocation failed");
    invoke.mockRejectedValueOnce(error);
    await expect(model.generate(request({ signal: controller.signal }))).rejects.toBe(error);
  });

  it("runs as the model of a real Omega runtime turn with one tool call", async () => {
    const invoke = vi.fn<LangChainChatModelLike["invoke"]>(async (messages) => {
      const result = messages.find((message) => message.role === "tool");
      if (!result) return {
        content: "", tool_calls: [{ id: "runtime-call", name: "lookup", args: { query: "omega" } }],
        usage_metadata: { input_tokens: 8, output_tokens: 2 }
      };
      expect(messages).toContainEqual({
        role: "assistant", content: "",
        tool_calls: [{ id: "runtime-call", name: "lookup", args: { query: "omega" } }]
      });
      expect(result).toEqual({ role: "tool", content: JSON.stringify({ value: "found:omega" }), tool_call_id: "runtime-call" });
      return { content: "The value is found:omega.", usage_metadata: { input_tokens: 10, output_tokens: 5 } };
    });
    const unboundInvoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => { throw new Error("Expected bound model"); });
    const bindTools = vi.fn(() => ({ invoke }));
    const provider = adapter.fromLangChainChatModel({ invoke: unboundInvoke, bindTools }, {
      id: agent.model, billing: "free"
    });
    const execute = vi.fn(async (input: JsonObject) => ({ value: `found:${String(input.query)}` }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register({ ...schema, execute }),
      autoTracing: false
    });
    const output = await runtime.run(agent, { input: "Find omega." });
    expect(output.content).toBe("The value is found:omega.");
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({
      id: "runtime-call", name: "lookup", ok: true, content: { value: "found:omega" }
    });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ query: "omega" });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(unboundInvoke).not.toHaveBeenCalled();
    expect(bindTools).toHaveBeenCalledTimes(2);
    expect(bindTools).toHaveBeenLastCalledWith([boundTool]);
    expect(output.usage).toMatchObject({ inputTokens: 18, outputTokens: 7 });
  });
});


describe("LangChain chat model tool choice", () => {
  it("forwards toolChoice none so a finalization turn cannot call tools", async () => {
    for (const useBinding of [true, false]) {
      const invoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({ content: "final answer" }));
      const unboundInvoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({ content: "unbound" }));
      const bindTools = vi.fn(() => ({ invoke }));
      const model = adapter.fromLangChainChatModel(
        useBinding ? { invoke: unboundInvoke, bindTools } : { invoke }, { id: agent.model }
      );
      await model.generate(request({ tools: [schema], toolChoice: "none" }));
      expect(invoke).toHaveBeenCalledWith([{ role: "user", content: "hello" }], {
        signal: undefined, tool_choice: "none", ...(useBinding ? {} : { tools: [boundTool] })
      });
      expect(unboundInvoke).not.toHaveBeenCalled();
      if (useBinding) expect(bindTools).toHaveBeenCalledWith([boundTool]);
    }
  });

  it("forwards toolChoice required", async () => {
    for (const useBinding of [true, false]) {
      const invoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({
        content: "", tool_calls: [{ id: "required-call", name: "lookup", args: { query: "omega" } }]
      }));
      const unboundInvoke = vi.fn<LangChainChatModelLike["invoke"]>(async () => ({ content: "unbound" }));
      const bindTools = vi.fn(() => ({ invoke }));
      const model = adapter.fromLangChainChatModel(
        useBinding ? { invoke: unboundInvoke, bindTools } : { invoke }, { id: agent.model }
      );
      await model.generate(request({ tools: [schema], toolChoice: "required" }));
      expect(invoke).toHaveBeenCalledWith([{ role: "user", content: "hello" }], {
        signal: undefined, tool_choice: "required", ...(useBinding ? {} : { tools: [boundTool] })
      });
      expect(unboundInvoke).not.toHaveBeenCalled();
      if (useBinding) expect(bindTools).toHaveBeenCalledWith([boundTool]);
    }
  });
});
