import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, InMemoryMemoryStore, StructuredResponsesProvider, type ModelRequest } from "./index.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelStreamEvent } from "./types.js";

// A denied web_search or web_fetch also fails the run when a response shows the provider searched or fetched anyway
// (an OpenRouter account that turns on "Prevent overrides" for the web plugin keeps its default search on).

const SECRET = "SEARCHED-ANSWER";
const OPENROUTER = "https://openrouter.ai/api/v1";
const REFUSED = { code: "OMEGA_DENIED_TOOL_UNAVAILABLE", reason: "provider_override_prevented", provider: "p", agentId: "tester" };

const request = (deny: readonly string[] | undefined): ModelRequest => ({
  agent: { id: "tester", name: "tester", instructions: "x", model: "p", ...(deny === undefined ? {} : { deniedTools: deny }) },
  messages: [{ role: "user", content: "go" }],
  tools: [],
  modalities: ["text"]
} as unknown as ModelRequest);

const json = (body: unknown) => (async () => Response.json(body)) as unknown as typeof fetch;
const sse = (events: ReadonlyArray<[string | undefined, unknown]>, done = false) => (async () => new Response(
  events.map(([name, data]) => `${name === undefined ? "" : `event: ${name}\n`}data: ${JSON.stringify(data)}\n\n`).join("") + (done ? "data: [DONE]\n\n" : ""),
  { status: 200, headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;

async function drain(stream: AsyncIterable<ModelStreamEvent>): Promise<{ events: ModelStreamEvent[]; error?: unknown }> {
  const events: ModelStreamEvent[] = [];
  try { for await (const event of stream) events.push(event); } catch (error) { return { events, error }; }
  return { events };
}
const visibleText = (events: readonly ModelStreamEvent[]) => events.flatMap((e: any) => e.kind === "model.stream.text_delta" || e.kind === "model.stream.delta" ? [String(e.delta ?? e.text ?? "")] : []).join("");

// ---- Chat Completions / OpenRouter
const CITATION = { type: "url_citation", url_citation: { url: "https://example.com/a", title: "A", start_index: 0, end_index: 3 } };
const chatBody = (annotations?: unknown[]) => ({ id: "c", object: "chat.completion", model: "m", choices: [{ index: 0, message: { role: "assistant", content: SECRET, ...(annotations ? { annotations } : {}) }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
const chatProvider = (fetchImpl: typeof fetch) => new ChatCompletionsCompatibleProvider({ id: "p", model: "openai/gpt-5.2", baseUrl: OPENROUTER, apiKey: "k", fetch: fetchImpl } as never);
const chatChunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const chatStream = () => sse([
  [undefined, chatChunk({ role: "assistant", content: "SEARCHED-" })],
  [undefined, chatChunk({ content: "ANSWER", annotations: [CITATION] })],
  [undefined, chatChunk({}, "stop")]
], true);

describe("Chat Completions and OpenRouter response", () => {
  it("fails a denied web_search run when the answer carries a url_citation annotation", async () => {
    await expect(chatProvider(json(chatBody([CITATION]))).generate(request(["web_search"]))).rejects.toMatchObject(REFUSED);
  });
  it("returns the same answer when nothing is denied, or only web_fetch is denied", async () => {
    for (const deny of [undefined, ["web_fetch"]] as const) {
      const response = await chatProvider(json(chatBody([CITATION]))).generate(request(deny as never));
      expect(response.content).toBe(SECRET);
    }
  });
  it("passes an answer without annotations under a deny", async () => {
    expect((await chatProvider(json(chatBody())).generate(request(["web_search"]))).content).toBe(SECRET);
  });
  it("stream: fails at the annotation chunk; the consumer saw the text before it and none of the chunk's own", async () => {
    const { events, error } = await drain(chatProvider(chatStream()).stream!(request(["web_search"])));
    expect(error).toMatchObject(REFUSED);
    expect(events.some((e) => e.kind === "model.stream.completed")).toBe(false);
    const seen = JSON.stringify(events);
    expect(seen).toContain("SEARCHED-");
    expect(seen).not.toContain("ANSWER");
    expect(seen).not.toContain("url_citation");
  });
  it("stream: passes unchanged without a deny", async () => {
    const { events, error } = await drain(chatProvider(chatStream()).stream!(request(undefined)));
    expect(error).toBeUndefined();
    expect(events.find((e: any) => e.kind === "model.stream.completed")).toMatchObject({ response: { content: SECRET } });
  });
});

// ---- OpenAI Responses
const RESPONSES = (output: unknown[]) => ({ id: "r", object: "response", status: "completed", model: "m", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
const MESSAGE = (annotations: unknown[]) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text: SECRET, annotations }] });
const responsesProvider = (fetchImpl: typeof fetch) => new StructuredResponsesProvider({ id: "p", model: "gpt-5", baseUrl: "https://fixture.invalid/v1", apiKey: "k", fetch: fetchImpl } as never);

describe("Responses response", () => {
  it("fails a denied web_search run on a url_citation annotation, and on a web_search_call item", async () => {
    await expect(responsesProvider(json(RESPONSES([MESSAGE([{ type: "url_citation", url: "https://example.com", title: "A", start_index: 0, end_index: 3 }])]))).generate(request(["web_search"]))).rejects.toMatchObject(REFUSED);
    await expect(responsesProvider(json(RESPONSES([{ type: "web_search_call", id: "ws", status: "completed" }, MESSAGE([])]))).generate(request(["web_search"]))).rejects.toMatchObject(REFUSED);
  });
  it("returns the answer without a deny", async () => {
    const body = RESPONSES([MESSAGE([{ type: "url_citation", url: "https://example.com", title: "A", start_index: 0, end_index: 3 }])]);
    expect((await responsesProvider(json(body)).generate(request(undefined))).content).toBe(SECRET);
  });
  it("stream: fails at the annotation event", async () => {
    const events: Array<[string, unknown]> = [
      ["response.output_text.delta", { type: "response.output_text.delta", item_id: "i", output_index: 0, content_index: 0, delta: "SEARCHED-" }],
      ["response.output_text.annotation.added", { type: "response.output_text.annotation.added", item_id: "i", output_index: 0, content_index: 0, annotation_index: 0, annotation: { type: "url_citation", url: "https://example.com", title: "A", start_index: 0, end_index: 3 } }],
      ["response.output_text.delta", { type: "response.output_text.delta", item_id: "i", output_index: 0, content_index: 0, delta: "ANSWER" }],
      ["response.completed", { type: "response.completed", response: RESPONSES([MESSAGE([])]) }]
    ];
    const { events: seen, error } = await drain(responsesProvider(sse(events)).stream!(request(["web_search"])));
    expect(error).toMatchObject(REFUSED);
    expect(JSON.stringify(seen)).not.toContain("ANSWER");
    expect(seen.some((e) => e.kind === "model.stream.completed")).toBe(false);
  });
});

// ---- Anthropic
const ANTHROPIC = (content: unknown[]) => ({ id: "m", type: "message", role: "assistant", model: "claude-test", content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
const anthropicProvider = (fetchImpl: typeof fetch) => new AnthropicMessagesProvider({ id: "p", model: "claude-test", authMode: "apiKey", token: () => "k", fetch: fetchImpl } as never);
const SEARCH_BLOCKS = [
  { type: "server_tool_use", id: "s1", name: "web_search", input: { query: "q" } },
  { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url: "https://example.com", title: "A", encrypted_content: "x" }] },
  { type: "text", text: SECRET }
];

describe("Anthropic response", () => {
  it("fails a denied web_search run on web_search_tool_result and server_tool_use blocks", async () => {
    await expect(anthropicProvider(json(ANTHROPIC(SEARCH_BLOCKS))).generate(request(["web_search"]))).rejects.toMatchObject(REFUSED);
    await expect(anthropicProvider(json(ANTHROPIC([SEARCH_BLOCKS[0], { type: "text", text: SECRET }]))).generate(request(["web_search"]))).rejects.toMatchObject(REFUSED);
  });
  it("fails a denied web_fetch run on a web_fetch_tool_result block, and leaves a web_search deny alone", async () => {
    const fetched = [{ type: "server_tool_use", id: "f1", name: "web_fetch", input: { url: "https://example.com" } }, { type: "web_fetch_tool_result", tool_use_id: "f1", content: { type: "web_fetch_result", url: "https://example.com", content: { type: "document", source: { type: "text", media_type: "text/plain", data: "x" } } } }, { type: "text", text: SECRET }];
    await expect(anthropicProvider(json(ANTHROPIC(fetched))).generate(request(["web_fetch"]))).rejects.toMatchObject({ ...REFUSED, tool: "web_fetch" });
    expect((await anthropicProvider(json(ANTHROPIC(fetched))).generate(request(["web_search"]))).content).toBe(SECRET);
  });
  it("returns the answer without a deny", async () => {
    expect((await anthropicProvider(json(ANTHROPIC(SEARCH_BLOCKS))).generate(request(undefined))).content).toBe(SECRET);
  });
  it("stream: fails at the search block", async () => {
    const events: Array<[string, unknown]> = [
      ["message_start", { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude-test", content: [], usage: { input_tokens: 1, output_tokens: 0 } } }],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s1", name: "web_search", input: {} } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      ["content_block_start", { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: SECRET } }],
      ["message_delta", { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }],
      ["message_stop", { type: "message_stop" }]
    ];
    const { events: seen, error } = await drain(anthropicProvider(sse(events)).stream!(request(["web_search"])));
    expect(error).toMatchObject(REFUSED);
    expect(JSON.stringify(seen)).not.toContain(SECRET);
  });
});

// ---- the run
describe("a run that detects a provider-side search", () => {
  it("fails with no answer, and writes nothing to the trace or memory", async () => {
    const memory = new InMemoryMemoryStore();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(chatProvider(chatStream())), tools: new ToolRegistry(), memory, trace });
    const spec = { id: "tester", name: "tester", instructions: "x", model: "p", deniedTools: ["web_search"], tools: [] } as AgentSpec;
    await expect(runtime.run(spec, { input: "go", sessionId: "s1" } as never)).rejects.toMatchObject(REFUSED);
    expect(JSON.stringify(await memory.list())).not.toContain(SECRET);
    expect(JSON.stringify(trace.events)).not.toContain(SECRET);
  });
  it("returns the answer when the agent denies nothing", async () => {
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(chatProvider(chatStream())), tools: new ToolRegistry() });
    const out = await runtime.run({ id: "tester", name: "tester", instructions: "x", model: "p", tools: [] } as AgentSpec, { input: "go" });
    expect(out.content).toBe(SECRET);
  });
});
