import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  type AgentSpec,
  type ModelStreamEvent,
} from "./index.js";

// A Chat Completions stream's `reasoning_content` / `reasoning` deltas reach the host as `model.stream.reasoning`
// events, as Anthropic thinking and Responses summaries do, so a live surface can show the model is reasoning.

const agent: AgentSpec = {
  id: "a",
  name: "a",
  instructions: "x",
  model: "chat-completions",
  sandbox: { mode: "none" },
};

function sse(chunks: readonly object[]): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function streamed(chunks: readonly object[]): Promise<ModelStreamEvent[]> {
  const provider = new ChatCompletionsCompatibleProvider({
    id: "chat-completions",
    model: "m",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    fetch: async () => sse(chunks),
  });
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream!({
    agent,
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    modalities: ["text"],
  })) {
    events.push(event);
  }
  return events;
}

const reasoningOf = (events: readonly ModelStreamEvent[]): string[] =>
  events
    .filter((event) => event.kind === "model.stream.reasoning")
    .map((event) => String(event.content));

describe("Chat Completions reasoning deltas stream as model.stream.reasoning", () => {
  it("emits reasoning_content and reasoning deltas before the answer", async () => {
    const events = await streamed([
      { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Let me think" } }] },
      { choices: [{ index: 0, delta: { reasoning: " step by step." } }] },
      { choices: [{ index: 0, delta: { content: "Answer." }, finish_reason: "stop" }] },
    ]);
    expect(reasoningOf(events)).toEqual(["Let me think", " step by step."]);
    const kinds = events.map((event) => event.kind).filter((kind) => kind !== "model.stream.raw");
    expect(kinds.indexOf("model.stream.reasoning")).toBeLessThan(
      kinds.indexOf("model.stream.delta"),
    );
    const completed = events.find((event) => event.kind === "model.stream.completed");
    expect(
      completed?.kind === "model.stream.completed" ? completed.response.content : undefined,
    ).toBe("Answer.");
  });

  it("emits one event when a server mirrors reasoning beside reasoning_content, and none for empty deltas", async () => {
    const events = await streamed([
      { choices: [{ index: 0, delta: { reasoning_content: "same", reasoning: "same" } }] },
      { choices: [{ index: 0, delta: { reasoning_content: "", reasoning: "" } }] },
      { choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] },
    ]);
    expect(reasoningOf(events)).toEqual(["same"]);
  });
});
