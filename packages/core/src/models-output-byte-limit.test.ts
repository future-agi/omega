import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, ChatCompletionsCompatibleProvider, StructuredResponsesProvider } from "./models.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Deterministic SSE wire fixtures only: no credentials, no network.
const sse = (...frames: object[]): string => frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
const fetchOf = (body: string): typeof globalThis.fetch => async () => new Response(body, { headers: { "content-type": "text/event-stream" } });
const base = { agent: { id: "a", name: "A", model: "m", instructions: "x" }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as const;

const chat = (): ModelProvider => new ChatCompletionsCompatibleProvider({
  id: "c", model: "m", baseUrl: "https://fixture.invalid/v1", apiKey: "k",
  fetch: fetchOf(sse({ choices: [{ index: 0, delta: { content: "abcd" } }] }, { choices: [{ index: 0, delta: { content: "efgh" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n")
});
const responses = (): ModelProvider => new StructuredResponsesProvider({
  id: "r", model: "m", baseUrl: "https://fixture.invalid/v1", apiKey: "k",
  fetch: fetchOf(sse({ type: "response.output_text.delta", delta: "abcd" }, { type: "response.output_text.delta", delta: "efgh" }, { type: "response.completed", response: { status: "completed", output: [] } }))
});
const anthropic = (): ModelProvider => new AnthropicMessagesProvider({
  id: "n", model: "claude-opus-5-5", authMode: "apiKey", token: () => "fixture",
  fetch: fetchOf(sse(
    { type: "message_start", message: { id: "1", model: "m" } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "abcd" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "efgh" } },
    { type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }
  ))
});

async function run(provider: ModelProvider, request: ModelRequest): Promise<{ events: string[]; content: unknown }> {
  const events: string[] = [];
  let content: unknown;
  for await (const event of provider.stream!(request) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.delta" && typeof event.content === "string") events.push(event.content);
    if (event.kind === "model.stream.completed") content = event.response?.content;
  }
  return { events, content };
}

describe.each([["chat completions", chat], ["responses", responses], ["anthropic messages", anthropic]] as const)("%s stream state outputByteLimit", (_name, make) => {
  it("keeps the whole answer when unset", async () => {
    const out = await run(make(), base);
    expect(out.content).toBe("abcdefgh");
  });

  it("stops keeping text at the limit but still emits every delta", async () => {
    const out = await run(make(), { ...base, outputByteLimit: 6 });
    expect(out.events).toEqual(["abcd", "efgh"]);
    expect(out.content).toBe("abcdef");
  });
});
