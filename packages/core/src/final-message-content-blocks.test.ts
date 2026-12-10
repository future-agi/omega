import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  OmegaRuntime,
  ProviderRegistry,
  StructuredResponsesProvider,
  createOmega,
  patternCheck,
  tool,
  type AgentSpec,
  type GuardrailCheck,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";

// Typed `reasoning` and `citations` on the final model turn: `ModelResponse` and `RunOutput` carry them for Anthropic,
// OpenAI Responses, Chat Completions `reasoning_content` and Vertex Gemini thought parts. Nothing is sent back.

const AGENT = { id: "tester", name: "tester", instructions: "test" } as unknown as ModelRequest["agent"];

function request(text = "hi"): ModelRequest {
  return { agent: AGENT, messages: [{ role: "user", content: text }], tools: [], modalities: ["text"] };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

// ---- Anthropic -------------------------------------------------------------------------------------------------

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function anthropicSse(events: readonly unknown[]): Response {
  const text = events.map((event) => `event: ${(event as { type?: string }).type ?? "message"}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** The SSE events a streaming Anthropic call would send for these final content blocks. */
function eventsFor(content: readonly FixtureBlock[]): unknown[] {
  const events: unknown[] = [{ type: "message_start", message: { id: "msg_s", model: "claude-test", usage: { input_tokens: 3 } } }];
  content.forEach((block, index) => {
    if (block.type === "thinking") {
      events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } });
      events.push({ type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
      for (const citation of block.citations ?? []) events.push({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } }, { type: "message_stop" });
  return events;
}

function anthropic(content: readonly unknown[], extra: { readonly sse?: readonly unknown[] } = {}): AnthropicMessagesProvider {
  return new AnthropicMessagesProvider({
    id: "anthropic",
    model: "claude-test",
    authMode: "apiKey",
    token: () => "sk-ant-api03-x",
    fetch: (async (_url: string, init: RequestInit) =>
      extra.sse !== undefined
        ? anthropicSse(extra.sse)
        : (JSON.parse(String(init.body)) as { stream?: boolean }).stream === true
          ? anthropicSse(eventsFor(content as readonly FixtureBlock[]))
          : jsonResponse({ id: "msg_1", model: "claude-test", content, usage: { input_tokens: 5, output_tokens: 2 } })) as unknown as typeof fetch
  });
}

const THOUGHT = "First I compare the two options.";

describe("typed reasoning and citations on the final message", () => {
  it("anthropic thinking reply sets response.reasoning and leaves content answer-only", async () => {
    const provider = anthropic([
      { type: "thinking", thinking: THOUGHT, signature: "sig-1" },
      { type: "redacted_thinking", data: "opaque" },
      { type: "text", text: "The answer is 42." }
    ]);
    const response = await provider.generate(request());
    expect(response.reasoning).toEqual([{ text: THOUGHT }, { text: "", redacted: true }]);
    expect(response.content).toBe("The answer is 42.");
    expect(response).not.toHaveProperty("citations");
  });

  it("anthropic streamed thinking lands in the completed response reasoning", async () => {
    const provider = anthropic([], {
      sse: [
        { type: "message_start", message: { id: "msg_2", model: "claude-test", usage: { input_tokens: 3 } } },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "First I compare " } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "the two options." } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Done." } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_stop" }
      ]
    });
    const response = await invoke(provider, request(), true);
    expect(response.reasoning).toEqual([{ text: THOUGHT }]);
    expect(response.content).toBe("Done.");
  });

  it("anthropic document citations appear typed in result.citations with citedText/start/end", async () => {
    const provider = anthropic([
      {
        type: "text",
        text: "The report says so.",
        citations: [
          { type: "char_location", cited_text: "the cited passage", document_index: 0, document_title: "Report", start_char_index: 5, end_char_index: 20 },
          { type: "page_location", cited_text: "page text", document_index: 1, document_title: "Deck", start_page_number: 2, end_page_number: 3 }
        ]
      }
    ]);
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const result = await runtime.run({ id: "a", name: "a", instructions: "x", model: "anthropic" } as AgentSpec, { input: "q" });
    expect(result.citations).toEqual([
      { provider: "anthropic", type: "char_location", citedText: "the cited passage", documentIndex: 0, documentTitle: "Report", start: 5, end: 20 },
      { provider: "anthropic", type: "page_location", citedText: "page text", documentIndex: 1, documentTitle: "Deck", start: 2, end: 3 }
    ]);
    expect(result).not.toHaveProperty("reasoning");
  });

  it("anthropic web_search citations map with url/title", async () => {
    const provider = anthropic([
      { type: "server_tool_use", id: "srv_1", name: "web_search", input: { query: "omega" } },
      {
        type: "web_search_tool_result",
        tool_use_id: "srv_1",
        content: [{ type: "web_search_result", url: "https://example.test/a", title: "Page A", encrypted_content: "x" }]
      },
      {
        type: "text",
        text: "Omega shipped.",
        citations: [{ type: "web_search_result_location", url: "https://example.test/a", title: "Page A", cited_text: "Omega shipped", encrypted_index: "e" }]
      }
    ]);
    const response = await provider.generate(request());
    expect(response.citations).toEqual([
      { provider: "anthropic", type: "web_search_result_location", url: "https://example.test/a", title: "Page A", citedText: "Omega shipped" }
    ]);
    expect(response.metadata?.citations).toEqual([{ url: "https://example.test/a", title: "Page A" }]);
  });

  // ---- OpenAI Responses ----------------------------------------------------------------------------------------

  it("responses url_citation annotations map with start/end", async () => {
    const output = [
      {
        type: "message", id: "msg_1", role: "assistant", status: "completed",
        content: [{
          type: "output_text", text: "Omega shipped.",
          annotations: [{ type: "url_citation", start_index: 0, end_index: 12, url: "https://example.test/a", title: "Page A" }]
        }]
      }
    ];
    const withSearch = [{ type: "web_search_call", id: "ws_1", status: "completed", action: { type: "search", query: "omega" } }, ...output];
    for (const [items, hosted] of [[output, undefined], [withSearch, { webSearch: true }]] as const) {
      const fetch = vi.fn(async () =>
        Response.json({ id: "resp_1", object: "response", model: "test", status: "completed", output: items, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }));
      const provider = new StructuredResponsesProvider({
        id: "test", model: "test", baseUrl: "https://fixture.invalid/v1", fetch,
        ...(hosted !== undefined ? ({ hostedTools: hosted } as never) : {})
      });
      const response = await provider.generate(request());
      expect(response.citations).toEqual([
        { provider: "openai-responses", type: "url_citation", url: "https://example.test/a", title: "Page A", start: 0, end: 12 }
      ]);
      if (hosted !== undefined) {
        expect(response.metadata?.openaiHostedTools).toEqual({
          webSearch: expect.objectContaining({ citations: [{ url: "https://example.test/a", title: "Page A" }] })
        });
      }
    }
  });

  // ---- Chat Completions ----------------------------------------------------------------------------------------

  it("chat completions reasoning_content surfaces with echo off", async () => {
    const REASONING = "Multiply, then report.";
    const toolCall = { id: "c0", type: "function", function: { name: "calc", arguments: "{}" } };
    for (const streamed of [false, true]) {
      const provider = new ChatCompletionsCompatibleProvider({
        id: "cc", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", replayReasoningContent: false,
        fetch: async () =>
          streamed
            ? new Response(
                `${[
                  { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Multiply, " }, finish_reason: null }] },
                  { choices: [{ index: 0, delta: { reasoning_content: "then report." }, finish_reason: null }] },
                  { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: "tool_calls" }] }
                ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
                { status: 200, headers: { "content-type": "text/event-stream" } }
              )
            : Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", reasoning_content: REASONING, tool_calls: [toolCall] } }] })
      });
      const response = await invoke(provider, { ...request(), tools: [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }] } as never, streamed);
      expect(response.reasoning).toEqual([{ text: REASONING }]);
      expect(response.toolCalls).toHaveLength(1);
      expect(response.toolCalls![0]).not.toHaveProperty("providerMetadata");
    }
  });

  // ---- Vertex Gemini native ------------------------------------------------------------------------------------

  it("gemini thought parts land in reasoning, not content", async () => {
    const parts = [{ text: "weighing options", thought: true }, { text: "Visible answer." }];
    const sa = { client_email: "svc@proj.iam.gserviceaccount.com", private_key: "unused-with-tokenSource", token_uri: "https://oauth2.test/token" };
    const encoder = new TextEncoder();
    const fetchDouble = (async (url: string | URL | Request) => {
      if (String(url).includes(":streamGenerateContent")) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [parts[0]] } }] })}\r\n\r\n`));
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [parts[1]] }, finishReason: "STOP" }] })}\r\n\r\n`));
            controller.close();
          }
        });
        return { ok: true, body };
      }
      return { ok: true, json: async () => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }] }) };
    }) as unknown as typeof fetch;
    const provider = createVertexGeminiStreamingProvider({
      serviceAccount: sa, project: "p", location: "global", model: "gemini-3.5-flash", tokenSource: async () => "tok", fetch: fetchDouble
    });
    for (const streamed of [false, true]) {
      const response = await invoke(provider, request(), streamed);
      expect(response.reasoning).toEqual([{ text: "weighing options" }]);
      expect(response.content).toBe("Visible answer.");
    }
  });

  // ---- Runtime -------------------------------------------------------------------------------------------------

  function twoTurn() {
    const bodies: unknown[] = [];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "cc", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", replayReasoningContent: false,
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const chunks = bodies.length === 1
          ? [
              { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "first-thought" }, finish_reason: null }] },
              { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c0", type: "function", function: { name: "ping", arguments: "{\"n\":1}" } }] }, finish_reason: "tool_calls" }] }
            ]
          : [
              { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "final-thought" }, finish_reason: null }] },
              { choices: [{ index: 0, delta: { content: "All done." }, finish_reason: "stop" }] }
            ];
        return new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
    });
    const ping = tool({ name: "ping", description: "d", inputSchema: { n: "number" }, execute: ({ n }: { n: number }) => ({ pong: n }) });
    const app = createOmega({ providers: [provider], tools: [ping], agents: [{ id: "a", name: "a", instructions: "x", model: "cc", tools: ["ping"] }], defaultAgent: "a" });
    return { app, bodies };
  }

  it("two-turn run exposes final-turn reasoning only", async () => {
    const { app } = twoTurn();
    const result = await app.run("go");
    expect(result.content).toBe("All done.");
    expect(result.reasoning).toEqual([{ text: "final-thought" }]);
  });

  it("captured reasoning and citations are not sent back to the provider", async () => {
    const { app, bodies } = twoTurn();
    const seen: ModelResponse[] = [];
    await app.run("go", { onModelResponse: (response: ModelResponse) => { seen.push(response); } } as never);
    expect(seen[0]?.reasoning).toEqual([{ text: "first-thought" }]);
    expect(bodies).toHaveLength(2);
    const second = JSON.stringify(bodies[1]);
    expect(second).not.toContain("first-thought");
    expect(second).not.toContain("reasoning_content");
    expect(second).not.toContain("citations");
  });

  it("an output guardrail that redacts or blocks the answer drops reasoning and citations", async () => {
    const content = [
      { type: "thinking", thinking: THOUGHT, signature: "sig-1" },
      { type: "text", text: "The secret code is 1234.", citations: [{ type: "char_location", cited_text: "code", document_index: 0, document_title: "Doc", start_char_index: 1, end_char_index: 4 }] }
    ];
    const guarded = (checks: readonly GuardrailCheck[]) => ({
      id: "a", name: "a", instructions: "x", model: "anthropic",
      guardrails: checks.length > 0 ? [{ id: "screen", description: "Screens the answer.", severity: "warn" as const }] : []
    }) as AgentSpec;
    const run = async (checks: readonly GuardrailCheck[]) => {
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(anthropic(content)), guardrailChecks: checks });
      return runtime.run(guarded(checks), { input: "q" });
    };

    const control = await run([]);
    expect(control.reasoning).toEqual([{ text: THOUGHT }]);
    expect(control.citations).toHaveLength(1);

    const passing = await run([{ id: "screen", check: () => ({ action: "pass" as const }) }]);
    expect(passing.citations).toHaveLength(1);
    expect(passing).not.toHaveProperty("reasoning");

    const redacted = await run([{ id: "screen", check: patternCheck(/1234/, { action: "redact", reason: "Code." }) }]);
    expect(redacted.content).toContain("[REDACTED]");
    expect(redacted).not.toHaveProperty("reasoning");
    expect(redacted).not.toHaveProperty("citations");
  });
});

describe("final message content blocks: review fixes", () => {
  it("chat completions ignores a reasoning_content inherited from Object.prototype", async () => {
    const provider = new ChatCompletionsCompatibleProvider({
      id: "cc", model: "m", baseUrl: "https://example.test/v1", apiKey: "k", replayReasoningContent: false,
      fetch: async () => Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Plain answer." } }] })
    });
    let response: ModelResponse | undefined;
    Object.defineProperty(Object.prototype, "reasoning_content", { value: "inherited-thought", configurable: true, writable: true, enumerable: false });
    try {
      response = await provider.generate(request());
    } finally {
      delete (Object.prototype as { reasoning_content?: unknown }).reasoning_content;
    }
    expect(response?.content).toBe("Plain answer.");
    expect(response).toBeDefined();
    expect(response).not.toHaveProperty("reasoning");
  });

  it("an output guardrail that blocks the answer drops reasoning and citations", async () => {
    const content = [
      { type: "thinking", thinking: THOUGHT, signature: "sig-1" },
      { type: "text", text: "The secret code is 1234.", citations: [{ type: "char_location", cited_text: "code", document_index: 0, document_title: "Doc", start_char_index: 1, end_char_index: 4 }] }
    ];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(anthropic(content)),
      guardrailChecks: [{ id: "screen", check: patternCheck(/1234/, { reason: "Code." }) }]
    });
    const result = await runtime.run({
      id: "a", name: "a", instructions: "x", model: "anthropic",
      guardrails: [{ id: "screen", description: "Screens the answer.", severity: "block" as const }]
    } as AgentSpec, { input: "q" });
    expect(result.content).not.toContain("1234");
    expect(result.guardrails?.some((outcome) => outcome.stage === "output" && outcome.action === "blocked")).toBe(true);
    expect(result).not.toHaveProperty("reasoning");
    expect(result).not.toHaveProperty("citations");
  });
});

/** One Anthropic content block as the fixtures write it. */
interface FixtureBlock {
  readonly type?: string;
  readonly thinking?: string;
  readonly signature?: string;
  readonly text?: string;
  readonly citations?: readonly unknown[];
}
