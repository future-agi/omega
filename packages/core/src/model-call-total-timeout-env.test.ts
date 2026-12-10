// A provider's model call takes its wall-clock limit from OMEGA_MODEL_TOTAL_TIMEOUT_MS when its totalTimeoutMs option is
// absent; the option wins over it, and with neither the call has no wall-clock limit.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "./models.js";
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

function readStream(totalTimeoutMs?: number): { settled: boolean; error: Error | undefined } {
  const provider = createProviderFromModel("groq:m", { apiKey: "k", env: {}, retry: false, fetch: endlessReasoning, ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}) });
  const outcome = { settled: false, error: undefined as Error | undefined };
  void (async () => {
    for await (const _event of provider.stream!(request)) {
      // read to the end
    }
  })().then(() => { outcome.settled = true; }, (caught: unknown) => { outcome.settled = true; outcome.error = caught as Error; });
  return outcome;
}

describe("OMEGA_MODEL_TOTAL_TIMEOUT_MS", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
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
