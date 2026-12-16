import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider,
  chatCompletionsModel,
  createRetryingModelProvider,
  isModelStreamInterruptedError,
  isStreamTransportCutError,
  ModelStreamInterruptedError,
  OmegaRuntime,
  ProviderRegistry,
  structuredResponsesModel
} from "./index.js";
import { collectModelStream } from "./streaming.js";
import { createVertexGeminiStreamingProvider } from "./vertex-gemini-stream.js";
import type { ModelRequest, ModelStreamEvent } from "./types.js";

const request = { messages: [{ role: "user", content: "hi" }], tools: [] } as unknown as ModelRequest;

function cutStream(first: string, error: () => unknown): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (first !== "") controller.enqueue(new TextEncoder().encode(first));
    },
    pull(controller) {
      controller.error(error());
    }
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const chatFrame = (content: string) =>
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] })}\n\n`;
const chatOk = `${chatFrame("recovered")}data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;

describe("typed ModelStreamInterruptedError on mid-stream transport cuts", () => {
  it.each([
    ["undici terminated UND_ERR_SOCKET", () => new TypeError("terminated", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET", name: "SocketError" }) })],
    ["ECONNRESET", () => Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })],
    ["EPIPE", () => Object.assign(new Error("write EPIPE"), { code: "EPIPE" })],
    ["ERR_STREAM_PREMATURE_CLOSE", () => Object.assign(new Error("premature close"), { code: "ERR_STREAM_PREMATURE_CLOSE" })]
  ] as const)("wraps %s after partial SSE output on ChatCompletions with metadata", async (_label, makeErr) => {
    const first = chatFrame("partial");
    const causeErr = makeErr();
    const provider = chatCompletionsModel({
      id: "chat-test",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () => cutStream(first, () => causeErr)) as unknown as typeof fetch
    });
    const caught = await collectModelStream(provider.stream!(request)).then(() => undefined, (e: unknown) => e);
    expect(isModelStreamInterruptedError(caught)).toBe(true);
    const typed = caught as ModelStreamInterruptedError;
    expect(typed.providerId).toBe("chat-test");
    expect(typed.eventsReceived).toBe(1);
    expect(typed.bytesReceived).toBe(Buffer.byteLength(first));
    expect(typed.transportCut).toBe(true);
    expect(typed.cause).toBe(causeErr);
  });

  it("wraps mid-stream transport cuts on Responses, Anthropic Messages, and Vertex Gemini streams", async () => {
    const err = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    const responsesFirst = `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hi" })}\n\n`;
    const responses = structuredResponsesModel({
      id: "resp-test",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () => cutStream(responsesFirst, () => err)) as unknown as typeof fetch
    });
    const rErr = await collectModelStream(responses.stream!(request)).then(() => undefined, (e: unknown) => e) as ModelStreamInterruptedError;
    expect(rErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect(rErr).toMatchObject({ providerId: "resp-test", api: "responses", eventsReceived: 1, transportCut: true, cause: err });

    const anthropicFirst = `data: ${JSON.stringify({ type: "message_start", message: { id: "m1", role: "assistant", usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`;
    const anthropic = new AnthropicMessagesProvider({
      id: "ant-test",
      authMode: "apiKey",
      token: () => "k",
      model: "claude-sonnet-4-6",
      baseUrl: "http://127.0.0.1:9",
      fetch: (async () => cutStream(anthropicFirst, () => err)) as unknown as typeof fetch
    });
    const aErr = await collectModelStream(anthropic.stream!(request)).then(() => undefined, (e: unknown) => e) as ModelStreamInterruptedError;
    expect(aErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect(aErr).toMatchObject({ providerId: "ant-test", api: "anthropic.messages", eventsReceived: 1, transportCut: true, cause: err });

    const vertexFirst = `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "hi" }] } }] })}\n\n`;
    const vertex = createVertexGeminiStreamingProvider({
      projectId: "proj",
      location: "us-central1",
      model: "gemini-2.5-flash",
      tokenSource: async () => "tok",
      fetch: (async () => cutStream(vertexFirst, () => err)) as unknown as typeof fetch
    });
    const vErr = await collectModelStream(vertex.stream!(request)).then(() => undefined, (e: unknown) => e) as ModelStreamInterruptedError;
    expect(vErr).toBeInstanceOf(ModelStreamInterruptedError);
    expect(vErr).toMatchObject({ eventsReceived: 1, transportCut: true, cause: err });
  });

  it("does not misclassify AbortError or TimeoutError as stream transport cuts", () => {
    expect(isStreamTransportCutError(Object.assign(new Error("aborted"), { name: "AbortError" }))).toBe(false);
    expect(isStreamTransportCutError(new TypeError("terminated", { cause: Object.assign(new Error("timeout"), { code: "UND_ERR_BODY_TIMEOUT", name: "BodyTimeoutError" }) }))).toBe(false);
    expect(isStreamTransportCutError(new TypeError("terminated", { cause: Object.assign(new Error("reset"), { code: "UND_ERR_SOCKET" }) }))).toBe(true);
  });

  it("keeps post-output resend OFF by default and resends when explicitly opted in", async () => {
    const cutErr = () => new TypeError("terminated", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    let callsDefault = 0;
    const defaultProvider = createRetryingModelProvider(chatCompletionsModel({
      id: "m",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () => (++callsDefault === 1 ? cutStream(chatFrame("partial"), cutErr) : new Response(chatOk, { status: 200, headers: { "content-type": "text/event-stream" } }))) as unknown as typeof fetch
    }), { maxRetries: 2, baseDelayMs: 0, sleep: async () => {} });

    const defaultCaught = await collectModelStream(defaultProvider.stream!(request)).then(() => undefined, (e: unknown) => e);
    expect(defaultCaught).toBeInstanceOf(ModelStreamInterruptedError);
    expect(callsDefault).toBe(1);

    let callsOptIn = 0;
    const events: ModelStreamEvent[] = [];
    const optInProvider = createRetryingModelProvider(chatCompletionsModel({
      id: "m",
      baseUrl: "http://127.0.0.1:9/v1",
      model: "m",
      apiKey: "k",
      fetch: (async () => (++callsOptIn === 1 ? cutStream(chatFrame("partial"), cutErr) : new Response(chatOk, { status: 200, headers: { "content-type": "text/event-stream" } }))) as unknown as typeof fetch
    }), { maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput: true });

    for await (const ev of optInProvider.stream!(request)) events.push(ev);
    expect(callsOptIn).toBe(2);
    expect(events.some((ev) => ev.kind === "model.stream.retracted" && ev.metadata?.resent_after_output_cut === true)).toBe(true);
    const final = events.find((ev) => ev.kind === "model.stream.completed") as Extract<ModelStreamEvent, { kind: "model.stream.completed" }>;
    expect(final.response.content).toBe("recovered");
  });

  it("OmegaRuntime modelRetry keeps post-output cut non-retryable by default and retries when resendStreamCutAfterOutput is true", async () => {
    const cutErr = () => new TypeError("terminated", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    const makeRuntime = (resendStreamCutAfterOutput: boolean) => {
      let calls = 0;
      const provider = chatCompletionsModel({
        id: "rt-cut",
        baseUrl: "http://127.0.0.1:9/v1",
        model: "m",
        apiKey: "k",
        fetch: (async () => (++calls === 1 ? cutStream(chatFrame("partial"), cutErr) : new Response(chatOk, { status: 200, headers: { "content-type": "text/event-stream" } }))) as unknown as typeof fetch
      });
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        streaming: "required",
        modelRetry: { enabled: true, maxRetries: 2, baseDelayMs: 0, sleep: async () => {}, resendStreamCutAfterOutput }
      });
      return { runtime, getCalls: () => calls };
    };

    const offRun = makeRuntime(false);
    await expect(offRun.runtime.run({ id: "a", name: "A", model: "rt-cut", instructions: "Go", tools: [], sandbox: { mode: "none" } }, { input: "hi" }))
      .rejects.toBeInstanceOf(ModelStreamInterruptedError);
    expect(offRun.getCalls()).toBe(1);

    const onRun = makeRuntime(true);
    const out = await onRun.runtime.run({ id: "a", name: "A", model: "rt-cut", instructions: "Go", tools: [], sandbox: { mode: "none" } }, { input: "hi" });
    expect(out.content).toBe("recovered");
    expect(onRun.getCalls()).toBe(2);
  });
});
