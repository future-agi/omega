import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest } from "./index.js";

// stop_sequences, top_p, top_k and metadata.user_id on Anthropic Messages. The generic `stop` and `topP` of a
// ModelRequest map to `stop_sequences` and `top_p`; `topK` and `userId` are provider options (no generic field).
function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "sampling", name: "Sampling", instructions: "Answer.", model: "test" },
    messages: [{ role: "user", content: "Hi" }],
    modalities: ["text"],
    ...extra
  };
}

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function anthropic(options: Partial<AnthropicMessagesOptions> = {}, stopped = false) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const stop = stopped ? { stop_reason: "stop_sequence", stop_sequence: "END" } : { stop_reason: "end_turn" };
    if (body.stream) {
      return sse([
        { type: "message_start", message: { id: "msg_1", model: "test", usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: stop, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ]);
    }
    return Response.json({
      id: "msg_1", model: "test", role: "assistant", content: [{ type: "text", text: "done" }],
      ...stop, usage: { input_tokens: 1, output_tokens: 1 }
    });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch, ...options });
  return { provider, bodies };
}

async function send(provider: AnthropicMessagesProvider, input: ModelRequest, stream: boolean) {
  if (!stream) return provider.generate(input);
  const events: unknown[] = [];
  for await (const event of provider.stream!(input)) events.push(event);
  return events;
}

for (const stream of [false, true]) {
  describe(`Anthropic sampling controls (${stream ? "stream" : "generate"})`, () => {
    it("sends stop, topP, topK and userId as stop_sequences, top_p, top_k and metadata.user_id", async () => {
      const { provider, bodies } = anthropic({ topK: 40, userId: "user-1" });
      await send(provider, request({ stop: ["END", "STOP"], topP: 0.9 }), stream);
      expect(bodies[0]).toMatchObject({ stop_sequences: ["END", "STOP"], top_p: 0.9, top_k: 40, metadata: { user_id: "user-1" } });
    });

    it("(control) leaves the body unchanged when nothing is set", async () => {
      const { provider, bodies } = anthropic();
      await send(provider, request(), stream);
      for (const key of ["stop_sequences", "top_p", "top_k", "metadata"]) expect(bodies[0]).not.toHaveProperty(key);
    });

    it("sends top_p between 0.95 and 1 with thinking, and refuses a lower one", async () => {
      const { provider, bodies } = anthropic({ thinkingEffort: "high" });
      await send(provider, request({ topP: 0.97 }), stream);
      expect(bodies[0]).toMatchObject({ top_p: 0.97 });
      await expect(send(provider, request({ topP: 0.5 }), stream)).rejects.toThrow(/top_p.*thinking/i);
      expect(bodies).toHaveLength(1);
    });

    it("refuses topK with thinking, and sends it once thinking is turned off for the request", async () => {
      const { provider, bodies } = anthropic({ thinkingEffort: "high", topK: 10 });
      await expect(send(provider, request(), stream)).rejects.toThrow(/topK.*thinking/i);
      await send(provider, { ...request(), reasoningEffort: "" } as ModelRequest, stream);
      expect(bodies[0]).toMatchObject({ top_k: 10 });
    });

    it("sends stop_sequences with thinking", async () => {
      const { provider, bodies } = anthropic({ thinkingEffort: "high" });
      await send(provider, request({ stop: ["END"] }), stream);
      expect(bodies[0]).toMatchObject({ stop_sequences: ["END"] });
    });

    it("keeps stop_reason stop_sequence and the matched sequence", async () => {
      const { provider } = anthropic({}, true);
      const result = await send(provider, request({ stop: ["END"] }), stream);
      if (!stream) {
        expect((result as { raw: Record<string, unknown> }).raw).toMatchObject({ stop_reason: "stop_sequence", stop_sequence: "END" });
        expect((result as { metadata?: Record<string, unknown> }).metadata).toMatchObject({ stopReason: "stop_sequence", stopSequence: "END" });
      } else {
        const done = (result as { type: string; response?: { metadata?: Record<string, unknown>; raw?: unknown } }[])
          .find((event) => event.type === "response" || event.response !== undefined);
        expect(JSON.stringify(done)).toContain("stop_sequence");
        expect(JSON.stringify(done)).toContain("END");
      }
    });
  });
}

describe("Anthropic sampling control validation", () => {
  it("rejects a bad stop, topP, topK or userId", async () => {
    const { provider } = anthropic();
    await expect(provider.generate(request({ stop: [] }))).rejects.toThrow(/stop/);
    await expect(provider.generate(request({ stop: ["a", ""] }))).rejects.toThrow(/stop/);
    await expect(provider.generate(request({ topP: 0 }))).rejects.toThrow(/topP/);
    expect(() => anthropic({ topK: -1 })).toThrow(/topK/);
    expect(() => anthropic({ topK: 1.5 })).toThrow(/topK/);
    expect(() => anthropic({ userId: "" })).toThrow(/userId/);
  });
});
