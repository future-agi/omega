import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider
} from "./models.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Unit-level parsing fixtures; fetch is replaced and no live provider is called.
const text = "I cannot help with that request.";
const request: ModelRequest = {
  agent: { id: "refusal-parser", name: "Refusal parser", instructions: "Answer.", model: "fixture", sandbox: { mode: "none" } },
  messages: [{ role: "user", content: "fixture" }], tools: [], modalities: ["text"]
};
const chat = (body: unknown) => new ChatCompletionsCompatibleProvider({
  id: "fixture", model: "fixture-chat", baseUrl: "https://chat.example.test/v1",
  fetch: async () => Response.json(body)
});
const responses = (body: unknown) => new StructuredResponsesProvider({
  id: "fixture", model: "fixture-responses", baseUrl: "https://responses.example.test/v1",
  fetch: async () => Response.json(body)
});
const anthropic = (body: unknown) => new AnthropicMessagesProvider({
  id: "fixture", model: "fixture-anthropic", baseUrl: "https://messages.example.test",
  authMode: "apiKey", token: () => "fixture-only",
  fetch: async () => Response.json(body)
});

const cases: Array<{ name: string; provider: () => ModelProvider; content: string; kind: string; reason: string }> = [
  {
    name: "Chat message.refusal",
    provider: () => chat({ choices: [{ message: { content: null, refusal: text }, finish_reason: "stop" }] }),
    content: text, kind: "classifier_refusal", reason: "refusal"
  },
  {
    name: "Chat mixed content and refusal",
    provider: () => chat({ choices: [{ message: { content: "Partial. ", refusal: text }, finish_reason: "stop" }] }),
    content: `Partial. ${text}`, kind: "classifier_refusal", reason: "refusal"
  },
  {
    name: "Chat content_filter",
    provider: () => chat({ choices: [{ message: { content: "" }, finish_reason: "content_filter" }] }),
    content: "", kind: "content_blocked", reason: "content_filter"
  },
  {
    name: "Chat refusal finish reason",
    provider: () => chat({ choices: [{ message: { content: text }, finish_reason: "refusal" }] }),
    content: text, kind: "classifier_refusal", reason: "refusal"
  },
  {
    name: "Responses refusal part",
    provider: () => responses({ status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "refusal", refusal: text }] }] }),
    content: text, kind: "classifier_refusal", reason: "refusal"
  },
  {
    name: "Responses incomplete content_filter",
    provider: () => responses({ status: "incomplete", incomplete_details: { reason: "content_filter" }, output: [] }),
    content: "", kind: "content_blocked", reason: "content_filter"
  },
  {
    name: "Anthropic stop_reason refusal",
    provider: () => anthropic({ content: [{ type: "text", text }], stop_reason: "refusal" }),
    content: text, kind: "classifier_refusal", reason: "refusal"
  }
];

describe("provider-marked refusal signals", () => {
  it.each(cases)("maps $name into ModelResponse", async ({ provider, content, kind, reason }) => {
    const response = await provider().generate(request);
    expect(response.decline).toMatchObject({ kind, providerReason: reason });
    expect(response.content).toBe(content);
  });

  it("does not classify null Chat refusal or ordinary refusal prose as a signal", async () => {
    const response = await chat({ choices: [{ message: { content: text, refusal: null }, finish_reason: "stop" }] }).generate(request);
    expect(response.content).toBe(text);
    expect(response).not.toHaveProperty("decline");
  });

  it("maps an empty typed Chat refusal without inventing answer text", async () => {
    const response = await chat({ choices: [{ message: { content: null, refusal: "" }, finish_reason: "stop" }] }).generate(request);
    expect(response.decline).toMatchObject({ kind: "classifier_refusal", providerReason: "refusal" });
    expect(response.content).toBe("");
  });

  it("maps streamed Chat refusal deltas and preserves their text once", async () => {
    const chunks = [
      { choices: [{ index: 0, delta: { refusal: "I cannot help " }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { refusal: "with that request." }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }
    ];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "fixture", model: "fixture-chat", baseUrl: "https://chat.example.test/v1",
      fetch: async () => new Response(`${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" }
      })
    });
    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(request)) events.push(event);
    const response = events.find((event) => event.kind === "model.stream.completed")?.response;
    expect(response?.decline).toMatchObject({ kind: "classifier_refusal", providerReason: "refusal" });
    expect(response?.content).toBe(text);
    expect(events.filter((event) => event.kind === "model.stream.delta").map((event) => event.content).join("")).toBe(text);
  });
});

describe.each(["generate", "stream"] as const)("Vertex prompt refusal signals (%s)", (mode) => {
  async function responseFor(blockReason: string): Promise<ModelResponse | undefined> {
    const body = { promptFeedback: { blockReason }, candidates: [] };
    const provider = createVertexGeminiStreamingProvider({
      id: "fixture", project: "fixture-project", location: "global", model: "fixture-gemini",
      tokenSource: async () => "fixture-only",
      fetch: async () => mode === "generate" ? Response.json(body) : new Response(`data: ${JSON.stringify(body)}\n\n`, {
        headers: { "content-type": "text/event-stream" }
      })
    });
    if (mode === "generate") return provider.generate(request);
    let response: ModelResponse | undefined;
    for await (const event of provider.stream!(request)) {
      if (event.kind === "model.stream.completed") response = event.response;
    }
    return response;
  }

  it.each(["SAFETY", "BLOCKLIST", "PROHIBITED_CONTENT", "OTHER", "IMAGE_SAFETY", "MODEL_ARMOR"])("maps candidate-free prompt block %s and preserves the native reason", async (blockReason) => {
    const response = await responseFor(blockReason);
    expect(response?.content).toBe("");
    expect(response?.decline).toEqual({ kind: "content_blocked", providerReason: blockReason });
    expect(response?.raw).toMatchObject({ promptFeedback: { blockReason } });
  });

  it.each(["BLOCKED_REASON_UNSPECIFIED", "FIXTURE_UNKNOWN"])("does not invent a normalized decline for prompt block %s", async (blockReason) => {
    const response = await responseFor(blockReason);
    expect(response).toBeDefined();
    expect(response).not.toHaveProperty("decline");
  });
});
