// A provider's model call takes its wall-clock limit from OMEGA_MODEL_TOTAL_TIMEOUT_MS when its totalTimeoutMs option is
// absent; the option wins over it, and with neither the call has no wall-clock limit.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, createProviderFromModel, StructuredResponsesProvider } from "./models.js";
import type { ModelRequest } from "./types.js";

const request = { messages: [{ role: "user", content: "go" }] } as unknown as ModelRequest;

/** A Chat Completions stream that sends one reasoning byte every 5 s and does not end. */
const endlessReasoning = (async () => {
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ id: "c", choices: [{ index: 0, delta: { reasoning_content: "." } }] })}\n\n`));
    }
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}) as unknown as typeof fetch;

function readStream(totalTimeoutMs?: number, vendor: typeof fetch = endlessReasoning, thinkingGraceMs = 0): { settled: boolean; error: Error | undefined } {
  const provider = createProviderFromModel("groq:m", { apiKey: "k", env: {}, retry: false, fetch: vendor, ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}) });
  const outcome = { settled: false, error: undefined as Error | undefined };
  void (async () => {
    for await (const _event of provider.stream!({ ...request, thinkingGraceMs })) {
      // read to the end
    }
  })().then(() => { outcome.settled = true; }, (caught: unknown) => { outcome.settled = true; outcome.error = caught as Error; });
  return outcome;
}

describe("OMEGA_MODEL_TOTAL_TIMEOUT_MS", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("allows a reasoning stream to finish past ten minutes within a finite grace period", async () => {
    let frames = 0;
    const outcome = readStream(600_000, async () => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 10_000));
        const done = ++frames === 63;
        const delta = done ? { content: "answer" } : { reasoning_content: "." };
        const chunk = { choices: [{ index: 0, delta, finish_reason: done ? "stop" : null }] };
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
        if (done) controller.close();
      }
    }), { headers: { "content-type": "text/event-stream" } }), 60_000);
    await vi.advanceTimersByTimeAsync(631_000);
    expect(outcome).toEqual({ settled: true, error: undefined });
    expect(frames).toBe(63);
  });

  it("bounds endless reasoning and does not extend a ping-only call", async () => {
    const active = readStream(120_000, endlessReasoning, 60_000);
    const ping = readStream(120_000, async () => new Response(new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 5_000));
        controller.enqueue(new TextEncoder().encode(": heartbeat\n\n"));
      }
    }), { headers: { "content-type": "text/event-stream" } }), 60_000);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(ping.error?.name).toBe("TimeoutError");
    expect(active.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(active.error?.name).toBe("TimeoutError");
    expect(active.error?.message).toContain("thinkingGraceMs");
  });

  it.each(["anthropic", "responses"])("keeps the byte-idle guard during %s reasoning", async (api) => {
    const opts = {
      id: "test", model: "test", baseUrl: "https://example.invalid", totalTimeoutMs: 60_000, streamIdleTimeoutMs: 30_000,
      fetch: async () => new Response(new ReadableStream({
        async start(controller) {
          const delta = api === "anthropic"
            ? { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "step" } }
            : { type: "response.reasoning_summary_text.delta", delta: "step" };
          for (let i = 0; i < 3; i++) {
            await new Promise(resolve => setTimeout(resolve, 18_000));
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta)}\n\n`));
          }
        }
      }), { headers: { "content-type": "text/event-stream" } })
    };
    const provider = api === "anthropic"
      ? new AnthropicMessagesProvider({ ...opts, authMode: "apiKey", token: () => "fixture" })
      : new StructuredResponsesProvider(opts);
    const stream = provider.stream!({ ...request, thinkingGraceMs: 300_000, agent: { id: "a", name: "A", instructions: "", model: "test" }, tools: [] });
    let error: Error | undefined;
    void (async () => { for await (const _event of stream) { /* consume */ } })().catch(e => { error = e; });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(24_000);
    expect(error?.name).toBe("ModelStreamStalledError");
  });

  it("sets the wall-clock limit of a call whose provider has no totalTimeoutMs", async () => {
    vi.stubEnv("OMEGA_MODEL_TOTAL_TIMEOUT_MS", "120000");
    const outcome = readStream();
    await vi.advanceTimersByTimeAsync(119_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome.error?.name).toBe("TimeoutError");
    expect(outcome.error?.message).toContain("ran for 120000 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("gives way to the provider's own totalTimeoutMs", async () => {
    vi.stubEnv("OMEGA_MODEL_TOTAL_TIMEOUT_MS", "120000");
    const outcome = readStream(240_000);
    await vi.advanceTimersByTimeAsync(121_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(outcome.error?.message).toContain("ran for 240000 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("unset, leaves a call with no wall-clock limit", async () => {
    vi.stubEnv("OMEGA_MODEL_TOTAL_TIMEOUT_MS", "");
    const outcome = readStream();
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(outcome.settled).toBe(false);
  });
});
