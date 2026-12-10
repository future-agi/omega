import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";
import * as core from "./index.js";

// Anthropic "Handling stop reasons": `max_tokens` (the answer hit the output limit) and `model_context_window_exceeded`
// (the context window filled before max_tokens). A reply keeps the partial text; the provider reports the stop as a typed
// `truncation`, and a run on the default setting ends with ContextWindowExceededError.

type Block = Record<string, unknown>;
interface Turn { readonly content: Block[]; readonly stopReason: string; readonly usage?: Record<string, number> }

const PARTIAL: Block[] = [{ type: "text", text: "The first half of the answer" }];
const turn = (stopReason: string, content: Block[] = PARTIAL): Turn => ({ content, stopReason, usage: { input_tokens: 10, output_tokens: 4 } });
const TOOL_USE: Block[] = [{ type: "text", text: "Calling. " }, { type: "tool_use", id: "tu_1", name: "lookup", input: { id: "7" } }];

function request(signal?: AbortSignal): ModelRequest {
  return {
    agent: { id: "trunc", name: "Trunc", instructions: "Answer.", model: "test" },
    messages: [{ role: "user", content: "Write it." }],
    modalities: ["text"],
    tools: [{ name: "lookup", description: "Look up.", inputSchema: { type: "object", properties: { id: { type: "string" } } } }],
    ...(signal !== undefined ? { signal } : {})
  };
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function turnEvents(t: Turn): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 10, output_tokens: 0 } } }];
  t.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: t.stopReason }, usage: { output_tokens: 4 } });
  events.push({ type: "message_stop" });
  return events;
}

function anthropic(turns: Turn[]) {
  let next = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    const t = turns[Math.min(next, turns.length - 1)]!;
    next += 1;
    if (body.stream) return sse(turnEvents(t));
    return Response.json({ id: "msg_1", model: "test", role: "assistant", content: t.content, stop_reason: t.stopReason, usage: t.usage });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch } as AnthropicMessagesOptions);
  return { provider, fetch };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input) as AsyncIterable<ModelStreamEvent>) if (event.kind === "model.stream.completed") response = event.response;
  return response!;
}

const agent: AgentSpec = { id: "trunc-agent", name: "Trunc", instructions: "Answer.", model: "test", tools: ["lookup"], sandbox: { mode: "none" } };

function runtimeFor(provider: ModelProvider, extra: object = {}) {
  const trace = new InMemoryTraceSink();
  let lookups = 0;
  const tools = new ToolRegistry().register(defineTool({
    name: "lookup", description: "Look up.", inputSchema: { type: "object", additionalProperties: true },
    execute: () => { lookups += 1; return { found: true }; }
  }));
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, trace, streaming: "off", maxTurns: 4, ...(extra as object) } as never);
  return { runtime, trace, lookups: () => lookups };
}

for (const stream of [false, true]) {
  describe(`Anthropic stop reasons (${stream ? "stream" : "generate"})`, () => {
    it("reports a context-window stop as a typed truncation and keeps the partial text", async () => {
      const response = await invoke(anthropic([turn("model_context_window_exceeded")]).provider, request(), stream);
      expect(response.content).toBe("The first half of the answer");
      expect((response as { truncation?: unknown }).truncation).toEqual({ kind: "context_window", providerReason: "model_context_window_exceeded" });
      expect(response.metadata).toMatchObject({ stopReason: "model_context_window_exceeded" });
    });

    it("reports a max_tokens stop as a typed truncation", async () => {
      const response = await invoke(anthropic([turn("max_tokens")]).provider, request(), stream);
      expect(response.content).toBe("The first half of the answer");
      expect((response as { truncation?: unknown }).truncation).toEqual({ kind: "max_tokens", providerReason: "max_tokens" });
    });

    it("records the stop reason of an ordinary reply and reports no truncation", async () => {
      const response = await invoke(anthropic([turn("end_turn")]).provider, request(), stream);
      expect(response.metadata).toMatchObject({ stopReason: "end_turn" });
      expect(response).not.toHaveProperty("truncation");
    });

    it("passes an unknown stop reason through as metadata only", async () => {
      const response = await invoke(anthropic([turn("something_new")]).provider, request(), stream);
      expect(response.metadata).toMatchObject({ stopReason: "something_new" });
      expect(response).not.toHaveProperty("truncation");
    });

    it("does not read a max_tokens turn with a tool_use block as a normal tool turn", async () => {
      const response = await invoke(anthropic([turn("max_tokens", TOOL_USE)]).provider, request(), stream);
      expect((response as { truncation?: unknown }).truncation).toEqual({ kind: "max_tokens", providerReason: "max_tokens" });
      const f = runtimeFor(anthropic([turn("max_tokens", TOOL_USE), turn("end_turn", [{ type: "text", text: "Done." }])]).provider);
      const run = await f.runtime.run(agent, { input: "go" });
      expect(f.lookups()).toBe(0);
      expect(run.content).toBe("Done.");
    });
  });
}

describe("a run on a context-window stop", () => {
  it("ends with ContextWindowExceededError by default, and records a trace event without the text", async () => {
    const f = runtimeFor(anthropic([turn("model_context_window_exceeded")]).provider);
    const error = await f.runtime.run(agent, { input: "go" }).then(() => undefined, (e: unknown) => e as Error);
    const Expected = (core as unknown as { ContextWindowExceededError?: new (...args: never[]) => Error }).ContextWindowExceededError;
    expect(Expected).toBeDefined();
    expect(error).toBeInstanceOf(Expected!);
    expect((error as Error & { code?: string }).code).toBe("OMEGA_CONTEXT_WINDOW_EXCEEDED");
    expect(error!.message).toMatch(/compact|contextManager/i);
    const event = f.trace.events.find((e) => e.kind === ("model.context_window_exceeded" as never));
    expect(event?.data).toMatchObject({ providerReason: "model_context_window_exceeded" });
    expect(JSON.stringify(event)).not.toContain("first half");
  });

  it('with onContextWindowExceeded "continue" returns the partial text flagged truncated', async () => {
    const f = runtimeFor(anthropic([turn("model_context_window_exceeded")]).provider, { onContextWindowExceeded: "continue" });
    const run = await f.runtime.run(agent, { input: "go" });
    expect(run.content).toBe("The first half of the answer");
    expect((run as { truncated?: unknown }).truncated).toBe(true);
    expect((run as { truncation?: unknown }).truncation).toEqual({ kind: "context_window", providerReason: "model_context_window_exceeded" });
  });

  it('with "continue" does not run the tool calls of a turn the window cut', async () => {
    const f = runtimeFor(anthropic([turn("model_context_window_exceeded", TOOL_USE)]).provider, { onContextWindowExceeded: "continue" });
    const run = await f.runtime.run(agent, { input: "go" });
    expect(f.lookups()).toBe(0);
    expect((run as { truncated?: unknown }).truncated).toBe(true);
  });

  it("a run option overrides the runtime setting", async () => {
    const f = runtimeFor(anthropic([turn("model_context_window_exceeded")]).provider);
    const run = await f.runtime.run(agent, { input: "go" }, { onContextWindowExceeded: "continue" } as never);
    expect((run as { truncated?: unknown }).truncated).toBe(true);
  });

  it("(control) an ordinary reply is not flagged", async () => {
    const f = runtimeFor(anthropic([turn("end_turn", [{ type: "text", text: "All of it." }])]).provider);
    const run = await f.runtime.run(agent, { input: "go" });
    expect(run).not.toHaveProperty("truncated");
  });

  it("rejects an onContextWindowExceeded value other than error or continue", () => {
    expect(() => runtimeFor(anthropic([turn("end_turn")]).provider, { onContextWindowExceeded: "ignore" })).toThrow(/onContextWindowExceeded/);
  });
});

describe("the OpenAI-compatible route", () => {
  it("is untouched: a length stop sets no typed truncation", async () => {
    const fetch = vi.fn(async () => Response.json({ id: "c1", model: "m", choices: [{ index: 0, finish_reason: "length", message: { role: "assistant", content: "cut" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    const provider = new ChatCompletionsCompatibleProvider({ id: "chat", model: "m", baseUrl: "https://fixture.invalid/v1", fetch } as never);
    const response = await provider.generate(request());
    expect(response.content).toBe("cut");
    expect(response).not.toHaveProperty("truncation");
  });
});
