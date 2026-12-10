import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ProviderRegistry,
  ToolRegistry,
  InMemoryTraceSink,
  OmegaRuntime,
  collectModelStream,
  defineTool,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type JsonObject,
  type ModelRequest
} from "./index.js";

// Fine-grained tool input streaming (`eager_input_streaming` on a tool definition, per
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming) and the interleaved
// thinking beta (`interleaved-thinking-2025-05-14`, per
// https://platform.claude.com/docs/en/build-with-claude/extended-thinking#interleaved-thinking).

const TOOL = {
  name: "lookup_order",
  description: "Look up an order.",
  inputSchema: { type: "object", properties: { orderId: { type: "string" } }, required: ["orderId"], additionalProperties: false }
};

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "ts", name: "TS", instructions: "Answer.", model: "test" },
    messages: [{ role: "user", content: "Where is A-1?" }],
    tools: [TOOL],
    modalities: ["text"],
    ...extra
  } as ModelRequest;
}

function toolTurn(fragments: readonly string[], stopReason = "tool_use"): Response {
  const events: unknown[] = [
    { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "lookup_order", input: {} } },
    ...fragments.map((partial_json) => ({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json } })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stopReason }, usage: { output_tokens: 1 } },
    { type: "message_stop" }
  ];
  return new Response(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function textTurn(): Response {
  return new Response(
    [
      { type: "message_start", message: { id: "msg_2", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Retry." } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" }
    ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } }
  );
}

function anthropic(fragments: readonly string[], options: Partial<AnthropicMessagesOptions> = {}) {
  const sent: { body: Record<string, any>; headers: Record<string, string> }[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, any>;
    sent.push({ body, headers: { ...(init?.headers as Record<string, string>) } });
    if (!body.stream) {
      return Response.json({
        id: "msg_1", model: "test", role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "lookup_order", input: { orderId: "A-1" } }],
        stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 }
      });
    }
    return sent.length === 1 ? toolTurn(fragments) : textTurn();
  });
  const provider = new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, contextManagement: false, serverTools: {}, ...options
  } as AnthropicMessagesOptions);
  return { provider, sent, fetch };
}

describe("Anthropic fine-grained tool streaming", () => {
  it("marks each function tool eager_input_streaming on a streaming request by default", async () => {
    const t = anthropic(['{"orderId":"A-1"}']);
    await collectModelStream(t.provider.stream!(request()));
    expect(t.sent[0]!.body.tools).toEqual([expect.objectContaining({ name: "lookup_order", eager_input_streaming: true })]);
    expect(t.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("omits the flag when fineGrainedToolStreaming is false", async () => {
    const t = anthropic(['{"orderId":"A-1"}'], { fineGrainedToolStreaming: false });
    await collectModelStream(t.provider.stream!(request()));
    expect(t.sent[0]!.body.tools[0]).not.toHaveProperty("eager_input_streaming");
  });

  it("sends no flag to a base URL other than the Anthropic API unless the option is true", async () => {
    const off = anthropic(['{"orderId":"A-1"}'], { baseUrl: "https://gateway.example.test" });
    await collectModelStream(off.provider.stream!(request()));
    expect(off.sent[0]!.body.tools[0]).not.toHaveProperty("eager_input_streaming");
    const on = anthropic(['{"orderId":"A-1"}'], { baseUrl: "https://gateway.example.test", fineGrainedToolStreaming: true });
    await collectModelStream(on.provider.stream!(request()));
    expect(on.sent[0]!.body.tools[0]).toHaveProperty("eager_input_streaming", true);
  });

  it("leaves a non-streaming request unchanged", async () => {
    const t = anthropic([]);
    await t.provider.generate(request());
    expect(t.sent[0]!.body.tools[0]).not.toHaveProperty("eager_input_streaming");
    expect(t.sent[0]!.body.stream).toBeUndefined();
  });

  it("assembles partial input fragments into the tool call arguments", async () => {
    const t = anthropic(['{"order', 'Id":', '"A-', '1"}']);
    const response = await collectModelStream(t.provider.stream!(request()));
    expect(response.toolCalls).toEqual([expect.objectContaining({ id: "toolu_1", name: "lookup_order", arguments: { orderId: "A-1" } })]);
    expect(response.toolCalls?.[0]).not.toHaveProperty("argumentsError");
  });

  it("reports a truncated input as argumentsError with empty arguments", async () => {
    const t = anthropic(['{"orderId":"A-']);
    const response = await collectModelStream(t.provider.stream!(request()));
    expect(response.toolCalls?.[0]?.arguments).toEqual({});
    expect(response.toolCalls?.[0]?.argumentsError).toMatch(/not valid JSON/);
  });

  it("refuses a truncated input in the runtime and never runs the tool", async () => {
    const t = anthropic(['{"orderId":"A-']);
    const ran: JsonObject[] = [];
    const tool = defineTool({
      ...TOOL,
      async execute(input: JsonObject) { ran.push(input); return { ok: true }; }
    });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(t.provider),
      tools: new ToolRegistry({ validateInput: true }).register(tool),
      trace: new InMemoryTraceSink()
    });
    const agentSpec: AgentSpec = { id: "ts", name: "TS", instructions: "Answer.", model: "test", tools: ["lookup_order"], sandbox: { mode: "none" } };
    const output = await runtime.run(agentSpec, { input: "Where is A-1?", onModelStreamEvent: () => undefined });
    expect(t.sent[0]!.body.stream).toBe(true);
    expect(ran).toEqual([]);
    expect(output.toolResults[0]!.ok).toBe(false);
    expect(output.toolResults[0]!.error).toMatch(/not valid JSON/);
  });
});

describe("Anthropic interleavedThinking option", () => {
  it("sends the interleaved thinking beta when true", async () => {
    const t = anthropic([], { interleavedThinking: true });
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14");
  });

  it("joins the beta to the betas option without duplicates", async () => {
    const t = anthropic([], { interleavedThinking: true, betas: ["interleaved-thinking-2025-05-14", "other-beta"] });
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14,other-beta");
  });

  it("sends the beta by default when a thinkingBudget turns on manual thinking", async () => {
    const t = anthropic([], { thinkingBudget: 2048 });
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBe("interleaved-thinking-2025-05-14");
  });

  it("skips the beta when interleavedThinking is false", async () => {
    const t = anthropic([], { thinkingBudget: 2048, interleavedThinking: false });
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("skips the beta by default with adaptive thinking, which interleaves natively", async () => {
    const t = anthropic([], { thinkingEffort: "high" });
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("skips the default beta on a base URL other than the Anthropic API", async () => {
    const t = anthropic([], { thinkingBudget: 2048, baseUrl: "https://gateway.example.test" });
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("sends no beta when thinking is off", async () => {
    const t = anthropic([]);
    await t.provider.generate(request());
    expect(t.sent[0]!.headers["anthropic-beta"]).toBeUndefined();
  });

  it("rejects a non-boolean value", () => {
    expect(() => new AnthropicMessagesProvider({
      id: "test", model: "test", authMode: "apiKey", token: () => "u", interleavedThinking: "yes"
    } as unknown as AnthropicMessagesOptions)).toThrow(/interleavedThinking must be a boolean/);
  });
});
