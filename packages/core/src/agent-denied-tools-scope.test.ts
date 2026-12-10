import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider, modelRouter, withModelFallbacks, DeniedToolUnavailableError, type ModelProvider, type ModelRequest } from "./index.js";
import type { ModelStreamEvent } from "./types.js";

// Detection reads provider-owned positions only; the search refusal covers OpenRouter fallback models; the router stops at the refusal.

const OPENROUTER = "https://openrouter.ai/api/v1";
const REFUSED = { code: "OMEGA_DENIED_TOOL_UNAVAILABLE", provider: "p", agentId: "tester" };
const request = (deny: readonly string[] | undefined): ModelRequest => ({
  agent: { id: "tester", name: "tester", instructions: "x", model: "p", ...(deny === undefined ? {} : { deniedTools: deny }) },
  messages: [{ role: "user", content: "go" }], tools: [], modalities: ["text"]
} as unknown as ModelRequest);
const json = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
const sse = (events: ReadonlyArray<[string | undefined, unknown]>, done = false) => (async () => new Response(
  events.map(([name, data]) => `${name === undefined ? "" : `event: ${name}\n`}data: ${JSON.stringify(data)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""),
  { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<unknown> {
  try { for await (const _ of stream) void _; } catch (error) { return error; }
  return undefined;
}

const INJECTED = [
  { type: "url_citation", url_citation: { url: "https://example.com" } },
  { type: "server_tool_use", name: "web_search", input: { query: "q" } },
  { type: "web_search_call", id: "ws" },
  { type: "web_search_tool_result", content: [] }
];

const ANTHROPIC = (content: unknown[]) => ({ id: "m", type: "message", role: "assistant", model: "claude-test", content, stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } });
const anthropic = (fetchImpl: typeof fetch) => new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl } as never);
const chat = (fetchImpl: typeof fetch, models?: readonly string[], model = "x/y") => new ChatCompletionsCompatibleProvider({ id: "p", model, baseUrl: OPENROUTER, apiKey: "k", fetch: fetchImpl, ...(models === undefined ? {} : { openRouter: { models } }) } as never);
const responses = (fetchImpl: typeof fetch) => new StructuredResponsesProvider({ id: "p", model: "gpt-5", baseUrl: "https://fixture.invalid/v1", apiKey: "k", fetch: fetchImpl } as never);

describe("detection reads provider-owned positions only", () => {
  it("an Anthropic client tool_use whose input looks like a search signal completes", async () => {
    for (const input of INJECTED) {
      const body = ANTHROPIC([{ type: "tool_use", id: "t1", name: "lookup", input }, { type: "text", text: JSON.stringify(input) }]);
      const out = await anthropic(json(body)).generate(request(["web_search"]));
      expect(out.toolCalls?.[0]?.name).toBe("lookup");
    }
  });
  it("Anthropic stream: a tool_use block and its json delta with those shapes complete", async () => {
    const events: Array<[string, unknown]> = [
      ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "lookup", input: { type: "server_tool_use", name: "web_search" } } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"type\":\"url_citation\"}" } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }]
    ];
    expect(await drain(anthropic(sse(events)).stream!(request(["web_search"])))).toBeUndefined();
  });
  it("Chat Completions: function arguments and text with those shapes complete", async () => {
    const body = { id: "c", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "{\"type\":\"url_citation\"}", tool_calls: [{ id: "t", type: "function", function: { name: "lookup", arguments: "{\"type\":\"web_search_call\"}" } }] }, finish_reason: "tool_calls" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    await expect(chat(json(body)).generate(request(["web_search"]))).resolves.toBeDefined();
  });
  it("Responses: a function_call item with those shapes in its arguments completes", async () => {
    const body = { id: "r", object: "response", status: "completed", model: "m", output: [{ type: "function_call", call_id: "c", name: "lookup", arguments: "{\"type\":\"web_search_call\"}" }], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } };
    await expect(responses(json(body)).generate(request(["web_search"]))).resolves.toBeDefined();
  });
  it("the provider's own signals still fail in every shape", async () => {
    const refused = { ...REFUSED, reason: "provider_override_prevented" };
    const cc = { id: "c", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "a", annotations: [INJECTED[0]] }, finish_reason: "stop" }] };
    await expect(chat(json(cc)).generate(request(["web_search"]))).rejects.toMatchObject(refused);
    const rs = (output: unknown[]) => ({ id: "r", object: "response", status: "completed", model: "m", output });
    await expect(responses(json(rs([{ type: "web_search_call", id: "w" }]))).generate(request(["web_search"]))).rejects.toMatchObject(refused);
    await expect(responses(json(rs([{ type: "message", role: "assistant", content: [{ type: "output_text", text: "a", annotations: [INJECTED[0]] }] }]))).generate(request(["web_search"]))).rejects.toMatchObject(refused);
    for (const block of [INJECTED[1], INJECTED[3]]) {
      await expect(anthropic(json(ANTHROPIC([block, { type: "text", text: "a" }]))).generate(request(["web_search"]))).rejects.toMatchObject(refused);
    }
    const stream: Array<[string, unknown]> = [
      ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "web_search_tool_result", tool_use_id: "s", content: [] } }]
    ];
    expect(await drain(anthropic(sse(stream)).stream!(request(["web_search"])))).toMatchObject(refused);
    const ev = [["response.web_search_call.searching", { type: "response.web_search_call.searching", item_id: "i", output_index: 0 }]] as Array<[string, unknown]>;
    expect(await drain(responses(sse(ev)).stream!(request(["web_search"])))).toMatchObject(refused);
    const chunk = [[undefined, { id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: { annotations: [INJECTED[0]] }, finish_reason: null }] }]] as Array<[undefined, unknown]>;
    expect(await drain(chat(sse(chunk, true)).stream!(request(["web_search"])))).toMatchObject(refused);
  });
});

describe("a web_search deny covers OpenRouter fallback models", () => {
  const body = { id: "c", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
  it("refuses a search model or :online route in models before any fetch", async () => {
    for (const [models, reason] of [[["perplexity/sonar"], "provider_always_searches"], [["z:online"], "online_model"]] as const) {
      const fetchImpl = vi.fn(json(body));
      const p = chat(fetchImpl as unknown as typeof fetch, models);
      await expect(p.generate(request(["web_search"]))).rejects.toMatchObject({ ...REFUSED, reason });
      expect(await drain(p.stream!(request(["web_search"])))).toMatchObject({ ...REFUSED, reason });
      expect(fetchImpl).toHaveBeenCalledTimes(0);
    }
  });
  it("passes a clean fallback list, and a search fallback when nothing is denied", async () => {
    const fetchImpl = vi.fn(json(body));
    await expect(chat(fetchImpl as unknown as typeof fetch, ["a/b", "c/d"]).generate(request(["web_search"]))).resolves.toBeDefined();
    await expect(chat(fetchImpl as unknown as typeof fetch, ["perplexity/sonar"]).generate(request(undefined))).resolves.toBeDefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe("a denied-tool refusal ends routing", () => {
  const refusal = () => new DeniedToolUnavailableError("tester", "web_search", "a", "online_model");
  const failing = (id: string, error: unknown): ModelProvider => ({ id, supports: ["text"], generate: vi.fn(async () => { throw error; }) });
  const ok = (id: string): ModelProvider => ({ id, supports: ["text"], generate: vi.fn(async () => ({ content: "ok" })) as never });
  it("modelRouter does not call route B and rethrows the typed error", async () => {
    const error = refusal();
    const b = ok("b");
    await expect(modelRouter({ providers: [failing("a", error), b] }).generate(request(["web_search"]))).rejects.toBe(error);
    expect(b.generate).not.toHaveBeenCalled();
  });
  it("withModelFallbacks does not call the fallback even when the selector accepts everything", async () => {
    const error = refusal();
    const b = ok("b");
    await expect(withModelFallbacks(failing("a", error), [b], { shouldFallback: () => true }).generate(request(["web_search"]))).rejects.toBe(error);
    expect(b.generate).not.toHaveBeenCalled();
  });
});
