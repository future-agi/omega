import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider } from "./models.js";
import { trackModelFetch } from "./model-no-send.js";
import { createRetryingModelProvider, isTransientModelError } from "./model-retry.js";
import { transientModelErrorClass } from "./model-transient-retry.js";
import { responsesStreamError, streamErrorChunk } from "./model-stream-integrity.js";
import { isModelRefusalError } from "./model-refusal.js";
import { settleRun } from "./run-settlement/index.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const baseRequest: ModelRequest = {
  agent: { id: "worker", name: "worker", instructions: "Be helpful.", model: "gateway" },
  messages: [{ role: "user", content: "Check the file." }],
  modalities: ["text"],
  tools: []
};

function sseResponse(frames: readonly string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(frame));
      }
      controller.close();
    }
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" }
  });
}

describe("gateway retries transient stream EOF / 500 timeouts, and terminates safety refusals as refused", () => {
  it("retries pre-output clean EOF ModelStreamInterruptedError on Chat Completions when resendStreamCutBeforeOutput is enabled", async () => {
    let attempts = 0;
    const mockFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        // Role-only opening chunk followed by premature EOF (no finish_reason or [DONE])
        return sseResponse([
          'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}\n\n'
        ]);
      }
      return sseResponse([
        'data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":"Recovered answer"},"finish_reason":null}]}\n\n',
        'data: {"id":"c2","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n"
      ]);
    };

    const inner = new ChatCompletionsCompatibleProvider({
      id: "gateway",
      model: "claude-opus-5-6",
      baseUrl: "https://gateway.example/v1",
      apiKey: "test-key",
      fetch: trackModelFetch(mockFetch)
    });

    const retrying = createRetryingModelProvider(inner, {
      maxRetries: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
      jitter: "none",
      resendStreamCutBeforeOutput: true,
      sleep: async () => {}
    });

    const events: ModelStreamEvent[] = [];
    for await (const ev of retrying.stream!(baseRequest)) events.push(ev);
    expect(attempts).toBe(2);
    expect(events.some((e) => e.kind === "model.stream.failed")).toBe(false);
    expect(events.some((e) => e.kind === "model.stream.completed")).toBe(true);
  });

  it("retries /v1/responses mid-stream 500 request_timeout after response.created before any output", async () => {
    let attempts = 0;
    const mockFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return sseResponse([
          'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}\n\n',
          'data: {"type":"response.in_progress","response":{"id":"resp_1","status":"in_progress"}}\n\n',
          'data: {"type":"error","code":"request_timeout","message":"stream error: stream disconnected before completion: stream closed before response.completed"}\n\n'
        ]);
      }
      return sseResponse([
        'data: {"type":"response.created","response":{"id":"resp_2","status":"in_progress"}}\n\n',
        'data: {"type":"response.output_text.delta","delta":"Completed after retry","output_index":0,"content_index":0}\n\n',
        'data: {"type":"response.completed","response":{"id":"resp_2","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Completed after retry"}]}]}}\n\n'
      ]);
    };

    const inner = new StructuredResponsesProvider({
      id: "gateway",
      model: "gpt-6.3-astra",
      baseUrl: "https://gateway.example/v1",
      apiKey: "test-key",
      fetch: trackModelFetch(mockFetch)
    });

    const retrying = createRetryingModelProvider(inner, {
      maxRetries: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
      jitter: "none",
      resendStreamCutBeforeOutput: true,
      resendGatewayErrorStatus: true,
      resendInternalServerErrorStatus: true,
      sleep: async () => {}
    });

    const events: ModelStreamEvent[] = [];
    for await (const ev of retrying.stream!(baseRequest)) events.push(ev);
    expect(attempts).toBe(2);
    expect(events.some((e) => e.kind === "model.stream.failed")).toBe(false);
    expect(events.some((e) => e.kind === "model.stream.completed")).toBe(true);
  });

  it("retries /v1/responses reasoning-only stream interrupted by 500 request_timeout via isInterruptedTransport", async () => {
    let attempts = 0;
    const mockFetch: typeof fetch = async () => {
      attempts += 1;
      if (attempts === 1) {
        return sseResponse([
          'data: {"type":"response.created","response":{"id":"resp_r1","status":"in_progress"}}\n\n',
          'data: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","delta":"Checking repository layout...","output_index":0,"summary_index":0}\n\n',
          'data: {"type":"error","code":"request_timeout","message":"stream error: stream disconnected before completion: stream closed before response.completed"}\n\n'
        ]);
      }
      return sseResponse([
        'data: {"type":"response.created","response":{"id":"resp_r2","status":"in_progress"}}\n\n',
        'data: {"type":"response.output_text.delta","delta":"Finished cleanly","output_index":0,"content_index":0}\n\n',
        'data: {"type":"response.completed","response":{"id":"resp_r2","status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Finished cleanly"}]}]}}\n\n'
      ]);
    };

    const inner = new StructuredResponsesProvider({
      id: "gateway",
      model: "gpt-6.3-astra",
      baseUrl: "https://gateway.example/v1",
      apiKey: "test-key",
      fetch: trackModelFetch(mockFetch)
    });

    const retrying = createRetryingModelProvider(inner, {
      maxRetries: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
      jitter: "none",
      resendStreamCutBeforeOutput: true,
      resendGatewayErrorStatus: true,
      resendInternalServerErrorStatus: true,
      sleep: async () => {}
    });

    const events: ModelStreamEvent[] = [];
    for await (const ev of retrying.stream!(baseRequest)) events.push(ev);
    expect(attempts).toBe(2);
    expect(events.some((e) => e.kind === "model.stream.failed")).toBe(false);
    expect(events.some((e) => e.kind === "model.stream.completed")).toBe(true);
  });

  it("never retries safety refusals (cyber_policy or gateway refusal 500) and settles them as refused", async () => {
    const cyberErr = responsesStreamError({
      type: "error",
      code: "cyber_policy",
      message: "This content was flagged for possible cybersecurity risk."
    });
    const gwRefusalErr = streamErrorChunk("gateway", {
      error: { message: "claude refusal (bio)", type: "invalid_request_error" }
    });

    for (const err of [cyberErr, gwRefusalErr]) {
      expect(isModelRefusalError(err)).toBe(true);
      expect(isTransientModelError(err)).toBe(false);
      expect(transientModelErrorClass(err)).toBeUndefined();
      expect((err as { replaySafe?: unknown }).replaySafe).toBe(false);
      expect(settleRun({ declined: isModelRefusalError(err), failed: true })).toEqual({ status: "refused" });
    }

    let attempts = 0;
    const refusingProvider: ModelProvider = {
      id: "gateway",
      supports: ["text"],
      async generate() {
        attempts += 1;
        throw gwRefusalErr;
      }
    };

    const retrying = createRetryingModelProvider(refusingProvider, {
      maxRetries: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
      resendGatewayErrorStatus: true,
      resendInternalServerErrorStatus: true,
      sleep: async () => {}
    });

    await expect(retrying.generate(baseRequest)).rejects.toThrow(/claude refusal/i);
    expect(attempts).toBe(1);
  });
});
