// The code worker gives each model call a wall-clock limit of 10 minutes (totalTimeoutMs 600,000) when nothing sets
// one, raised to the call's idle limit when that is longer (the long-horizon idle default is 900,000 ms);
// OMEGA_MODEL_TOTAL_TIMEOUT_MS sets another. A stream that sends a reasoning byte every 5 s resets every idle limit, so
// only this one ends it. The Terminal-Bench release route, whose idle limit is off, carries the 600,000 ms default.
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";

const request = { agent: { id: "a", name: "A", instructions: "", model: "m", tools: [] }, messages: [{ role: "user", content: "go" }], tools: [] } as unknown as ModelRequest;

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

interface Outcome { settled: boolean; error: Error | undefined }

function readStream(provider: ModelProvider): Outcome {
  const outcome: Outcome = { settled: false, error: undefined };
  void (async () => {
    for await (const _event of provider.stream!(request)) {
      // read to the end
    }
  })().then(
    () => { outcome.settled = true; },
    (caught: unknown) => { outcome.settled = true; outcome.error = caught as Error; }
  );
  return outcome;
}

describe("code worker model calls get a default wall-clock limit", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("a stream that sends a reasoning byte every 5 s is cut at 600,000 ms with the typed timeout", async () => {
    const provider = await codeWorkerProviderFromArgs(["--llm-call-timeout-ms", "60000"], { env: { OPENAI_API_KEY: "k" }, fetch: endlessReasoning });
    const outcome = readStream(provider);
    await vi.advanceTimersByTimeAsync(599_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome.error?.name).toBe("TimeoutError");
    expect(outcome.error?.message).toContain("ran for 600000 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("with the long-horizon idle default of 900,000 ms, the same stream is cut at 900,000 ms", async () => {
    const provider = await codeWorkerProviderFromArgs([], { env: { OPENAI_API_KEY: "k" }, fetch: endlessReasoning });
    const outcome = readStream(provider);
    await vi.advanceTimersByTimeAsync(899_000);
    expect(outcome.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(outcome.error?.name).toBe("TimeoutError");
    expect(outcome.error?.message).toContain("ran for 900000 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("OMEGA_MODEL_TOTAL_TIMEOUT_MS sets the limit", async () => {
    const provider = await codeWorkerProviderFromArgs([], { env: { OPENAI_API_KEY: "k", OMEGA_MODEL_TOTAL_TIMEOUT_MS: "90000" }, fetch: endlessReasoning });
    const outcome = readStream(provider);
    await vi.advanceTimersByTimeAsync(91_000);
    expect(outcome.error?.message).toContain("ran for 90000 ms (totalTimeoutMs, the wall-clock limit)");
  });

  it("the Terminal-Bench release route, whose idle limit is off, carries totalTimeoutMs 600000", async () => {
    vi.useRealTimers();
    const releaseEnv: Record<string, string> = {
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      OMEGA_CODE_WORKER_OAUTH_TOKEN: "release-oauth-token",
      OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "release-account"
    };
    const saved = Object.fromEntries(Object.keys(releaseEnv).map((key) => [key, process.env[key]]));
    Object.assign(process.env, releaseEnv);
    try {
      const provider = await codeWorkerProviderFromArgs(["--provider", "openai", "--auth-mode", "oauth", "--model", "gpt-5.6-terra", "--reasoning-effort", "xhigh"], {});
      expect(inspect(provider)).toContain("totalTimeoutMs: 600000");
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
