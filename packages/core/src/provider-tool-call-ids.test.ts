// Every tool-call id Omega mints when a provider returns a call without one, pinned to the limits the
// providers document (provider-call-id.ts names them and their sources). A conversation can be replayed
// to another provider after a model switch or a failover, so each minted id must suit every provider:
// at most 40 characters (OpenAI Chat Completions) of letters, digits, `_` and `-` (Anthropic, Bedrock).
import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  CohereChatProvider,
  OllamaChatProvider,
  OmegaRuntime,
  ProviderRegistry,
  StructuredResponsesProvider,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelStreamEvent,
  type ToolCall
} from "./index.js";
import {
  PROVIDER_TOOL_CALL_ID_MAX_LENGTH,
  PROVIDER_TOOL_CALL_ID_PATTERN,
  createProviderToolCallId
} from "./provider-call-id.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

const TOOL = { name: "files.read", description: "Read a file.", inputSchema: { type: "object", properties: { path: { type: "string" } } } };

function request(): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "Help.", model: "m" },
    messages: [{ role: "user", content: "read a.txt" }],
    tools: [TOOL],
    modalities: ["text"]
  } as unknown as ModelRequest;
}

const json = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;

function sse(events: readonly unknown[], { named = false, done = false } = {}): typeof fetch {
  const text = events.map((event) => {
    const type = (event as { type?: string }).type;
    return `${named && type !== undefined ? `event: ${type}\n` : ""}data: ${JSON.stringify(event)}\n\n`;
  }).join("") + (done ? "data: [DONE]\n\n" : "");
  return (async () => new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
}

async function streamedCalls(provider: ModelProvider): Promise<ToolCall[]> {
  const calls: ToolCall[] = [];
  for await (const event of provider.stream!(request()) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.tool_call" && event.toolCall !== undefined) calls.push(event.toolCall);
  }
  return calls;
}

function expectProviderSafe(calls: readonly ToolCall[], format: RegExp): void {
  expect(calls).toHaveLength(1);
  const id = calls[0]!.id;
  expect(id).toMatch(format);
  expect(id.length).toBeLessThanOrEqual(PROVIDER_TOOL_CALL_ID_MAX_LENGTH);
  expect(id).toMatch(PROVIDER_TOOL_CALL_ID_PATTERN);
}

const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: "unused-with-tokenSource", token_uri: "https://oauth2.test/token" };

function vertexStream(chunks: readonly object[]): typeof fetch {
  const encoder = new TextEncoder();
  return (async () => ({
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\r\n\r\n`));
        controller.close();
      }
    })
  })) as unknown as typeof fetch;
}

describe("provider tool-call ids minted by Omega", () => {
  it("states the documented limits it pins", () => {
    expect(PROVIDER_TOOL_CALL_ID_MAX_LENGTH).toBe(40);
    expect("toolu_01A-b_9").toMatch(PROVIDER_TOOL_CALL_ID_PATTERN);
    for (const refused of ["fs.read_1", "Bash:0", "a b", "a/b", "a#1", ""]) expect(refused).not.toMatch(PROVIDER_TOOL_CALL_ID_PATTERN);
  });

  it("mints a 37-character, 128-bit id that is unique across 100k concurrent calls", async () => {
    const ids = await Promise.all(Array.from({ length: 100_000 }, () => Promise.resolve().then(createProviderToolCallId)));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => /^tool_[0-9a-f]{32}$/u.test(id) && id.length === 37)).toBe(true);
  });

  it("Chat Completions (generate): a call without an id gets the minted id", async () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
      fetch: json({ choices: [{ message: { content: "", tool_calls: [{ type: "function", function: { name: "files_read", arguments: "{}" } }] }, finish_reason: "tool_calls" }] })
    });
    expectProviderSafe((await provider.generate(request())).toolCalls ?? [], /^tool_[0-9a-f]{32}$/u);
  });

  it("Chat Completions (stream): a call without an id gets its positional id", async () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "chat", model: "m", baseUrl: "https://example.test/v1", apiKey: "k",
      fetch: sse([
        { id: "c1", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: "function", function: { name: "files_read", arguments: "{}" } }] } }] },
        { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }
      ], { done: true })
    });
    expectProviderSafe(await streamedCalls(provider), /^tool_0$/u);
  });

  it("Responses (generate and stream): a function_call without call_id or id gets its positional id", async () => {
    const generate = new StructuredResponsesProvider({
      id: "responses", model: "m", baseUrl: "https://example.test/v1",
      fetch: json({ id: "r1", status: "completed", output: [{ type: "function_call", name: "files_read", arguments: "{}" }] })
    });
    expectProviderSafe((await generate.generate(request())).toolCalls ?? [], /^tool_0$/u);
    const stream = new StructuredResponsesProvider({
      id: "responses", model: "m", baseUrl: "https://example.test/v1",
      fetch: sse([
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", name: "files_read", arguments: "" } },
        { type: "response.output_item.done", output_index: 0, item: { type: "function_call", name: "files_read", arguments: "{}" } },
        { type: "response.completed", response: { id: "r1", status: "completed", output: [] } }
      ], { done: true })
    });
    expectProviderSafe(await streamedCalls(stream), /^tool_0$/u);
  });

  it("Anthropic Messages (generate and stream): a tool_use block without an id gets its positional id", async () => {
    const generate = new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x",
      fetch: json({ id: "msg", model: "claude-test", content: [{ type: "tool_use", name: "files_read", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } })
    });
    expectProviderSafe((await generate.generate(request())).toolCalls ?? [], /^tool_0$/u);
    const stream = new AnthropicMessagesProvider({
      id: "anthropic", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x",
      fetch: sse([
        { type: "message_start", message: { id: "msg", model: "claude-test", usage: {} } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", name: "files_read" } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ], { named: true })
    });
    expectProviderSafe(await streamedCalls(stream), /^tool_0$/u);
  });

  it("Vertex Gemini (stream): a functionCall without an id gets call_ and 48 random bits", async () => {
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok",
      fetch: vertexStream([{ candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "files_read", args: {} } }] }, finishReason: "STOP" }] }])
    });
    expectProviderSafe(await streamedCalls(provider), /^call_[0-9a-f]{12}$/u);
  });

  it("Cohere (generate and stream): a call without an id gets cohere_call_<index>", async () => {
    const generate = new CohereChatProvider({
      model: "command-a-03-2025", apiKey: "k",
      fetch: json({ id: "c", finish_reason: "TOOL_CALL", message: { role: "assistant", tool_calls: [{ type: "function", function: { name: "files_read", arguments: "{}" } }] }, usage: { tokens: { input_tokens: 1, output_tokens: 1 } } })
    });
    expectProviderSafe((await generate.generate(request())).toolCalls ?? [], /^cohere_call_0$/u);
    const stream = new CohereChatProvider({
      model: "command-a-03-2025", apiKey: "k",
      fetch: sse([
        { type: "message-start", id: "c", delta: { message: { role: "assistant" } } },
        { type: "tool-call-start", index: 0, delta: { message: { tool_calls: { type: "function", function: { name: "files_read", arguments: "" } } } } },
        { type: "tool-call-delta", index: 0, delta: { message: { tool_calls: { function: { arguments: "{}" } } } } },
        { type: "tool-call-end", index: 0 },
        { type: "message-end", id: "c", delta: { finish_reason: "TOOL_CALL", usage: { tokens: { input_tokens: 1, output_tokens: 1 } } } }
      ], { named: true })
    });
    expectProviderSafe(await streamedCalls(stream), /^cohere_call_0$/u);
  });

  it("replays a minted id on the next request as the assistant call's id and the tool message's tool_call_id", async () => {
    // The path verify2 named: an id-less call is minted, run, and sent back. Both copies must be the
    // minted id (the registry's own no-callId fallback must not take over) and within the limits.
    const bodies: Array<Record<string, any>> = [];
    const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, any>);
      return Response.json(bodies.length === 1
        ? { choices: [{ message: { content: "", tool_calls: [{ type: "function", function: { name: "add", arguments: "{\"a\":2,\"b\":3}" } }] }, finish_reason: "tool_calls" }] }
        : { choices: [{ message: { content: "5" }, finish_reason: "stop" }] });
    }) as typeof globalThis.fetch;
    const tools = new ToolRegistry().register({
      name: "add",
      description: "Add two numbers.",
      inputSchema: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] },
      annotations: { readOnly: true, approval: { mode: "never", reason: "Hermetic fixture." } },
      execute: (args) => ({ sum: Number(args.a) + Number(args.b) })
    });
    const provider = new ChatCompletionsCompatibleProvider({ id: "chat", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", fetch });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools, streaming: "off", maxTurns: 4 });
    const agent: AgentSpec = { id: "adder", name: "Adder", instructions: "Add.", model: "chat", tools: ["add"], sandbox: { mode: "none" } };

    const out = await runtime.run(agent, { input: "What is 2+3?", sessionId: "minted-tool-call-id-replay" });

    expect(out.content).toBe("5");
    expect(bodies).toHaveLength(2);
    const replayed = bodies[1]!.messages as Array<Record<string, any>>;
    const assistant = replayed.find((message) => message.role === "assistant" && Array.isArray(message.tool_calls));
    const toolMessage = replayed.find((message) => message.role === "tool");
    const id = assistant!.tool_calls[0].id as string;
    expect(id).toMatch(/^tool_[0-9a-f]{32}$/u);
    expect(id.length).toBeLessThanOrEqual(PROVIDER_TOOL_CALL_ID_MAX_LENGTH);
    expect(id).toMatch(PROVIDER_TOOL_CALL_ID_PATTERN);
    expect(toolMessage!.tool_call_id).toBe(id);
  });

  it("Ollama (generate): a call without an id gets ollama_call_<index>", async () => {
    const provider = new OllamaChatProvider({
      model: "qwen3:8b",
      fetch: json({ model: "qwen3:8b", created_at: "2026-10-02T00:00:00Z", done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1,
        message: { role: "assistant", content: "", tool_calls: [{ function: { name: "files_read", arguments: {} } }] } })
    });
    expectProviderSafe((await provider.generate(request())).toolCalls ?? [], /^ollama_call_0$/u);
  });
});
