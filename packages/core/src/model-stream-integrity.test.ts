// F-L04-01: a model stream that fails part-way, or ends before the wire's terminal event, is not an answer. Each
// adapter throws a typed error instead (`ModelStreamInterruptedError`, code MODEL_STREAM_INTERRUPTED, or the vendor's
// mid-stream error as a ModelProviderHttpError with its status), so the default retry, the router's fallback and the
// trace see it. Repros: the framework audit's lane probes p02, p02b, p02c and verify probes v01-stream-more and
// v04-trace-of-cut (in-process fetch stand-ins, no network).
import { describe, expect, it } from "vitest";
import { encodeAwsEventStreamMessage } from "./aws-event-stream.js";
import { createAzureOpenAIProvider } from "./azure-openai.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createCohereChatProvider } from "./cohere-chat.js";
import { modelRouter, runAgent, tool } from "./framework.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
  createProviderFromModel,
  readServerSentEventData,
  runModelProviderConformanceKit
} from "./models.js";
import { createOllamaChatProvider } from "./ollama-chat.js";
import { SapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { collectModelStream } from "./streaming.js";
import { isModelStreamInterruptedError } from "./model-stream-integrity.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { ModelProvider } from "./types.js";
import { createVertexAnthropicProvider } from "./vertex-anthropic-chat.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";

const sse = (data: unknown, event?: string): string => `${event !== undefined ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
const ndjson = (data: unknown): string => `${JSON.stringify(data)}\n`;
const awsFrame = (type: string, event: unknown): Uint8Array =>
  encodeAwsEventStreamMessage({ headers: { ":message-type": "event", ":event-type": type, ":content-type": "application/json" }, payload: JSON.stringify(event) });

type Body = string | readonly Uint8Array[];
interface Adapter {
  readonly name: string;
  /** The wire the conformance kit's stream-integrity cases are written in. */
  readonly wire: string;
  readonly build: (fetch: typeof globalThis.fetch) => ModelProvider;
  /** A partial text answer, then end of stream with no terminal event. */
  readonly cut: Body;
  readonly contentType: string;
}

const anthropicCut =
  sse({ type: "message_start", message: { id: "m", model: "x", usage: { input_tokens: 1, output_tokens: 1 } } }, "message_start") +
  sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start") +
  sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Truncated answ" } }, "content_block_delta");
const chatCut = sse({ id: "c", choices: [{ index: 0, delta: { role: "assistant", content: "Truncated answ" } }] });

const EVENT_READERS: readonly string[] = ["anthropic messages", "chat completions", "azure openai", "openai responses", "vertex gemini native"];
const adapters: readonly Adapter[] = [
  {
    name: "anthropic messages",
    wire: "anthropic-messages",
    build: (fetch) => new AnthropicMessagesProvider({ id: "anthropic:claude-x", model: "claude-x", authMode: "apiKey", token: () => "k", fetch }),
    cut: anthropicCut,
    contentType: "text/event-stream"
  },
  {
    name: "vertex-anthropic",
    wire: "anthropic-messages",
    build: (fetch) => createVertexAnthropicProvider({ project: "p", location: "global", model: "claude-x", tokenSource: async () => "t", fetch }),
    cut: anthropicCut,
    contentType: "text/event-stream"
  },
  {
    name: "chat completions",
    wire: "chat-completions",
    build: (fetch) => new ChatCompletionsCompatibleProvider({ id: "probe:m", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "k", fetch }),
    cut: chatCut,
    contentType: "text/event-stream"
  },
  {
    name: "azure openai",
    wire: "chat-completions",
    build: (fetch) => createAzureOpenAIProvider({ endpoint: "https://probe.openai.azure.com", deployment: "d", apiKey: "k", fetch }),
    cut: chatCut,
    contentType: "text/event-stream"
  },
  {
    name: "watsonx",
    wire: "chat-completions",
    build: (fetch) => createWatsonxChatProvider({ model: "ibm/granite-3-3-8b-instruct", token: () => "t", projectId: "p", fetch }),
    cut: chatCut,
    contentType: "text/event-stream"
  },
  {
    name: "sap ai core",
    wire: "sap-orchestration",
    build: (fetch) => new SapAiCoreChatProvider({ model: "gpt-5-mini", token: () => "t", apiUrl: "https://api.example.invalid", deploymentId: "d1", fetch }),
    cut: sse({ request_id: "r", final_result: { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "Truncated answ" } }] } }),
    contentType: "text/event-stream"
  },
  {
    name: "openai responses",
    wire: "openai-responses",
    build: (fetch) => new StructuredResponsesProvider({ id: "openai:m", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "k", fetch }),
    cut: sse({ type: "response.output_text.delta", delta: "Truncated answ", item_id: "i", output_index: 0, content_index: 0 }),
    contentType: "text/event-stream"
  },
  {
    name: "vertex gemini native",
    wire: "gemini",
    build: (fetch) => createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t", fetch }),
    cut: sse({ candidates: [{ content: { role: "model", parts: [{ text: "Truncated answ" }] } }] }),
    contentType: "text/event-stream"
  },
  {
    name: "ollama",
    wire: "ollama",
    build: (fetch) => createOllamaChatProvider({ model: "llama3.2", baseUrl: "http://127.0.0.1:9", fetch }),
    cut: ndjson({ model: "llama3.2", message: { role: "assistant", content: "Truncated answ" }, done: false }),
    contentType: "application/x-ndjson"
  },
  {
    name: "cohere",
    wire: "cohere",
    build: (fetch) => createCohereChatProvider({ model: "command-a", apiKey: "k", fetch }),
    cut:
      sse({ type: "message-start", id: "x", delta: { message: { role: "assistant" } } }, "message-start") +
      sse({ type: "content-start", index: 0, delta: { message: { content: { type: "text", text: "" } } } }, "content-start") +
      sse({ type: "content-delta", index: 0, delta: { message: { content: { text: "Truncated answ" } } } }, "content-delta"),
    contentType: "text/event-stream"
  },
  {
    name: "bedrock converse",
    wire: "bedrock-converse",
    build: (fetch) =>
      createBedrockProvider({
        model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
        env: { AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "s", AWS_REGION: "us-east-1" },
        readFile: async () => undefined,
        fetch
      }),
    cut: [awsFrame("messageStart", { role: "assistant" }), awsFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Truncated answ" } })],
    contentType: "application/vnd.amazon.eventstream"
  }
];

function serve(body: Body, contentType: string): { readonly fetch: typeof globalThis.fetch; readonly calls: () => number } {
  let calls = 0;
  const fetch = (async () => {
    calls += 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of typeof body === "string" ? [new TextEncoder().encode(body)] : body) controller.enqueue(part);
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { "content-type": contentType } });
  }) as typeof globalThis.fetch;
  return { fetch, calls: () => calls };
}

/** Each error in `error`'s cause chain. */
function chain(error: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (let current = error; current !== null && typeof current === "object" && out.length < 16; current = (current as { cause?: unknown }).cause) {
    out.push(current as Record<string, unknown>);
  }
  return out;
}
const codeOf = (error: unknown): unknown => chain(error).find((entry) => entry.code !== undefined)?.code;
const statusOf = (error: unknown): unknown => chain(error).find((entry) => typeof entry.status === "number")?.status;

async function outcome<T>(work: Promise<T>): Promise<{ readonly value?: T; readonly error?: unknown }> {
  try {
    return { value: await work };
  } catch (error) {
    return { error };
  }
}

const ask = (provider: ModelProvider, extra: Parameters<typeof runAgent>[2] = {}) =>
  runAgent({ name: "probe", instructions: "Answer.", model: provider.id }, "question", { providers: [provider], ...extra });

describe("a stream that ends before its terminal event", () => {
  it.each(adapters.map((adapter) => [adapter.name, adapter] as const))("%s: the run fails with MODEL_STREAM_INTERRUPTED, not the cut text", async (_name, adapter) => {
    const vendor = serve(adapter.cut, adapter.contentType);
    const result = await outcome(ask(adapter.build(vendor.fetch)));
    expect(result.value?.content).toBeUndefined();
    expect(codeOf(result.error)).toBe("MODEL_STREAM_INTERRUPTED");
  });

  it.each(adapters.map((adapter) => [adapter.name, adapter] as const))("%s: the cut is in the run's trace as model.stream.failed", async (_name, adapter) => {
    const vendor = serve(adapter.cut, adapter.contentType);
    const trace = new InMemoryTraceSink();
    await outcome(ask(adapter.build(vendor.fetch), { trace }));
    const failed = trace.events.filter((event) => event.kind === "model.stream.failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(JSON.stringify(failed)).toMatch(/MODEL_STREAM_INTERRUPTED|stream ended before|terminated at EOF/);
  });

  // The adapters that read server-sent events themselves, and say what they were waiting for.
  const eventReaders = adapters.filter(({ name }) => EVENT_READERS.includes(name));
  it.each([
    ["nothing", "", "sent an answer with nothing in it"],
    ["comments and fields with no data", ": keep-alive\r\n\r\nevent: ping\n\ndata:\n\n", "sent an answer with nothing in it"],
    ["a page", "\n<!DOCTYPE html>\n<html><body>Please wait, sk-made-up-0123456789</body></html>", "sent a web page instead of an answer"],
    ["plain text", "busy, sk-made-up-0123456789", "sent text that is not a streamed answer"],
    ["a whole answer in one JSON body", JSON.stringify({ choices: [{ message: { content: "made-up" }, finish_reason: "stop" }] }), "sent text that is not a streamed answer"]
  ])("a server that sends %s: the error says so, and does not repeat it", async (_what, body, says) => {
    expect(eventReaders).toHaveLength(EVENT_READERS.length);
    for (const adapter of eventReaders) {
      const { error } = await outcome(ask(adapter.build(serve(body, "text/plain").fetch), { modelRetry: false }));
      expect(codeOf(error)).toBe("MODEL_STREAM_INTERRUPTED");
      // The sentence of any other stream that ended early stays in it.
      expect(String(error), adapter.name).toContain("stream ended before");
      expect(String(error), adapter.name).toContain(says);
      expect(String(error), adapter.name).not.toContain("made-up");
    }
  });

  it("a reader that is not told what ends an answer ends with the body, as before", async () => {
    for (const context of [undefined, { providerId: "p", api: "a" }]) {
      const read: string[] = [];
      for await (const data of readServerSentEventData(new Response("busy").body!, undefined, context)) read.push(data);
      expect(read).toEqual([]);
    }
  });

  // The connection ends in good order in the middle of an event: nothing but the half event says that it was cut.
  // Cohere and SAP AI Core read their events without a context, so there the half event is still a parse error.
  const readsHalfEvents = adapters.filter(
    (adapter) => typeof adapter.cut === "string" && !["cohere", "sap ai core"].includes(adapter.name)
  );

  it.each(readsHalfEvents.map((adapter) => [adapter.name, adapter] as const))("%s: a stream cut in the middle of its first event is interrupted, not a parse error", async (_name, adapter) => {
    const vendor = serve((adapter.cut as string).slice(0, 40), adapter.contentType);
    const result = await outcome(ask(adapter.build(vendor.fetch), { modelRetry: { maxRetries: 2, sleep: async () => {} } }));
    expect(codeOf(result.error)).toBe("MODEL_STREAM_INTERRUPTED");
    expect(vendor.calls()).toBe(3);
  });

  it.each(readsHalfEvents.map((adapter) => [adapter.name, adapter] as const))("%s: a stream cut in the middle of a later event is interrupted, not a parse error", async (_name, adapter) => {
    const vendor = serve((adapter.cut as string) + (adapter.cut as string).slice(0, 40), adapter.contentType);
    const result = await outcome(ask(adapter.build(vendor.fetch)));
    expect(codeOf(result.error)).toBe("MODEL_STREAM_INTERRUPTED");
  });

  it.each([
    ["half an event", '\n\ndata: {"id":"c","choices":[],"usage":{"prompt_tok'],
    ["half a [DONE]", "\n\ndata: [DO"],
    ["no blank line after the last event", ""]
  ])("chat completions: a whole answer is the answer, with %s at its end", async (_name, tail) => {
    const whole = chatCut + sse({ id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }).trimEnd();
    const vendor = serve(whole + tail, "text/event-stream");
    const provider = new ChatCompletionsCompatibleProvider({ id: "probe:m", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "k", fetch: vendor.fetch });
    expect((await ask(provider)).content).toBe("Truncated answ");
    expect(vendor.calls()).toBe(1);
  });

  it("chat completions: a stream cut inside a tool call's arguments is interrupted, and the tool never runs", async () => {
    let toolRuns = 0;
    const vendor = serve(
      sse({ id: "c", choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "" } }] } }] }) +
        sse({ id: "c", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"query": "om' } }] } }] }),
      "text/event-stream"
    );
    const provider = new ChatCompletionsCompatibleProvider({ id: "probe:m", model: "m", baseUrl: "https://example.invalid/v1", apiKey: "k", fetch: vendor.fetch });
    const lookup = tool({
      name: "lookup",
      description: "look up",
      parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      execute: async () => {
        toolRuns += 1;
        return "ok";
      }
    });
    const result = await outcome(runAgent({ name: "probe", instructions: "Answer.", model: provider.id, tools: [lookup] }, "question", { providers: [provider] }));
    expect(codeOf(result.error)).toBe("MODEL_STREAM_INTERRUPTED");
    expect(toolRuns).toBe(0);
  });
});

describe("sending a cut stream again", () => {
  const cutThenWhole = (first = sse({ type: "message_start", message: { id: "m", model: "x", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start")) => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      const body = calls === 1
        ? first
        : anthropicCut +
          sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }, "message_delta") +
          sse({ type: "message_stop" }, "message_stop");
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    return { fetch, calls: () => calls };
  };
  const once = (provider: ModelProvider) =>
    outcome(collectModelStream(provider.stream!({
      agent: { id: "a", name: "a", instructions: "x", model: provider.id },
      messages: [{ role: "user", content: "question" }],
      tools: []
    } as never)));

  it("is not done by the default retry: the vendor may have done the work", async () => {
    const vendor = cutThenWhole();
    const result = await once(createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "k", env: {}, fetch: vendor.fetch, retry: { baseDelayMs: 0 } }));
    expect(codeOf(result.error)).toBe("MODEL_STREAM_INTERRUPTED");
    expect(vendor.calls()).toBe(1);
  });

  it.each([
    ["after its first event", undefined],
    ["in the middle of its first event", anthropicCut.slice(0, 40)]
  ])("is done when the policy opts in with isAdditionalReplaySafe: isModelStreamInterruptedError, before anything was shown: cut %s", async (_name, first) => {
    const vendor = cutThenWhole(first);
    const result = await once(createProviderFromModel("anthropic:claude-sonnet-4-6", {
      apiKey: "k", env: {}, fetch: vendor.fetch, retry: { baseDelayMs: 0, isAdditionalReplaySafe: isModelStreamInterruptedError }
    }));
    expect(result.value?.content).toBe("Truncated answ");
    expect(vendor.calls()).toBe(2);
  });
});

describe("a vendor's mid-stream error event", () => {
  const overloadedAfterText =
    anthropicCut + sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error");

  it("anthropic: event: error overloaded_error after text throws a 529 on the real prefix route, sent once", async () => {
    const vendor = serve(overloadedAfterText, "text/event-stream");
    const provider = createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "k", env: {}, fetch: vendor.fetch });
    const result = await outcome(ask(provider));
    expect(result.value?.content).toBeUndefined();
    expect(statusOf(result.error)).toBe(529);
    expect(String((result.error as Error | undefined)?.message)).toMatch(/overloaded_error/);
    // Text had reached the caller, so the retry may not send it again.
    expect(vendor.calls()).toBe(1);
  });

  it("anthropic: event: error overloaded_error before any text is retried by the default retry, and the healthy reply is the answer", async () => {
    let calls = 0;
    const fetch = (async () => {
      calls += 1;
      const body = calls === 1
        ? sse({ type: "message_start", message: { id: "m", model: "x", usage: { input_tokens: 1, output_tokens: 0 } } }, "message_start") +
          sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error")
        : anthropicCut +
          sse({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }, "message_delta") +
          sse({ type: "message_stop" }, "message_stop");
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof globalThis.fetch;
    const provider = createProviderFromModel("anthropic:claude-sonnet-4-6", { apiKey: "k", env: {}, fetch, retry: { baseDelayMs: 0 } });
    // One stream() call on the provider: a runtime re-ask after an empty answer cannot stand in for the retry.
    const out = await collectModelStream(provider.stream!({
      agent: { id: "a", name: "a", instructions: "x", model: provider.id },
      messages: [{ role: "user", content: "question" }],
      tools: []
    } as never));
    expect(out.content).toBe("Truncated answ");
    expect(calls).toBe(2);
  });

  it("vertex gemini native: an {error} chunk throws with its code as the status", async () => {
    const vendor = serve(
      sse({ candidates: [{ content: { role: "model", parts: [{ text: "Part of answ" }] } }] }) +
        sse({ error: { code: 503, message: "The model is overloaded.", status: "UNAVAILABLE" } }),
      "text/event-stream"
    );
    const result = await outcome(ask(createVertexGeminiStreamingProvider({ project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "t", fetch: vendor.fetch })));
    expect(result.value?.content).toBeUndefined();
    expect(statusOf(result.error)).toBe(503);
  });

  it("is in the run's trace as model.stream.failed, with the vendor's error", async () => {
    const vendor = serve(overloadedAfterText, "text/event-stream");
    const provider = new AnthropicMessagesProvider({ id: "anthropic:x", model: "x", authMode: "apiKey", token: () => "k", fetch: vendor.fetch });
    const trace = new InMemoryTraceSink();
    await outcome(ask(provider, { trace }));
    const failed = trace.events.filter((event) => event.kind === "model.stream.failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(JSON.stringify(failed)).toMatch(/overloaded_error/);
  });
});

describe("the router after a cut stream", () => {
  const healthyBackup = () => {
    let calls = 0;
    const backup: ModelProvider = {
      id: "backup",
      supports: ["text"],
      async generate() {
        calls += 1;
        return { content: "full answer from the backup route" };
      }
    };
    return { backup, calls: () => calls };
  };
  const cutPrimary = () => {
    const vendor = serve(anthropicCut + sse({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, "error"), "text/event-stream");
    return new AnthropicMessagesProvider({ id: "anthropic:primary", model: "x", authMode: "apiKey", token: () => "k", fetch: vendor.fetch });
  };

  it("falls back to the next route", async () => {
    const { backup, calls } = healthyBackup();
    const router = modelRouter({ id: "router", providers: [cutPrimary(), backup] });
    const out = await runAgent({ name: "probe", instructions: "x", model: "router" }, "q", { providers: [router] });
    expect(out.content).toBe("full answer from the backup route");
    expect(calls()).toBe(1);
  });

  it("with streamLive: true, retracts the cut draft and answers from the next route", async () => {
    const { backup, calls } = healthyBackup();
    const router = modelRouter({ id: "router-live", providers: [cutPrimary(), backup], streamLive: true });
    const trace = new InMemoryTraceSink();
    const out = await runAgent({ name: "probe", instructions: "x", model: "router-live" }, "q", { providers: [router], trace });
    expect(out.content).toBe("full answer from the backup route");
    expect(calls()).toBe(1);
    expect(trace.events.some((event) => event.kind === "model.stream.retracted")).toBe(true);
  });
});

describe("runModelProviderConformanceKit's stream-integrity cases", () => {
  const healthy = (): typeof globalThis.fetch =>
    (async () => new Response("unused", { status: 500 })) as typeof globalThis.fetch;

  it.each(adapters.map((adapter) => [adapter.name, adapter] as const))("%s: every case passes", async (_name, adapter) => {
    const result = await runModelProviderConformanceKit({
      provider: adapter.build(healthy()),
      streamIntegrity: { wire: adapter.wire, createProvider: adapter.build }
    } as Parameters<typeof runModelProviderConformanceKit>[0]);
    const gate = result.report.gates.find((entry) => entry.id === "model_provider_stream_integrity");
    expect(gate?.status, JSON.stringify(gate?.metadata)).toBe("passed");
  });

  it("fails a provider that refuses the whole answer too", async () => {
    const refusing = (fetch: typeof globalThis.fetch): ModelProvider => ({
      id: "refusing",
      supports: ["text"],
      async generate() {
        return { content: "" };
      },
      async *stream(request) {
        await fetch("https://example.invalid/v1/chat/completions", { method: "POST", body: "{}", ...(request.signal ? { signal: request.signal } : {}) });
        throw new Error("refusing every stream");
      }
    });
    const result = await runModelProviderConformanceKit({
      provider: refusing(healthy()),
      streamIntegrity: { wire: "chat-completions", createProvider: refusing }
    } as Parameters<typeof runModelProviderConformanceKit>[0]);
    const gate = result.report.gates.find((entry) => entry.id === "model_provider_stream_integrity");
    expect(gate?.status).toBe("failed");
    expect(JSON.stringify(gate?.metadata)).toMatch(/"id":"complete","expected":"answer","passed":false/);
  });

  it("fails a provider that hands a cut stream back as a complete answer", async () => {
    // A provider that ignores its wire's terminal event, as every adapter but Responses did before F-L04-01.
    const lenient = (fetch: typeof globalThis.fetch): ModelProvider => ({
      id: "lenient",
      supports: ["text"],
      async generate() {
        return { content: "" };
      },
      async *stream(request) {
        const response = await fetch("https://example.invalid/v1/chat/completions", { method: "POST", body: "{}", ...(request.signal ? { signal: request.signal } : {}) });
        const text = await response.text();
        let content = "";
        for (const line of text.split("\n")) {
          if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
          const chunk = JSON.parse(line.slice(6)) as { choices?: Array<{ delta?: { content?: string } }> };
          const delta = chunk.choices?.[0]?.delta?.content ?? "";
          if (delta) {
            content += delta;
            yield { kind: "model.stream.delta", content: delta };
          }
        }
        yield { kind: "model.stream.completed", response: { content } };
      }
    });
    const result = await runModelProviderConformanceKit({
      provider: lenient(healthy()),
      streamIntegrity: { wire: "chat-completions", createProvider: lenient }
    } as Parameters<typeof runModelProviderConformanceKit>[0]);
    const gate = result.report.gates.find((entry) => entry.id === "model_provider_stream_integrity");
    expect(gate?.status).toBe("failed");
  });
});
