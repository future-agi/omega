import { afterEach, describe, expect, it } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import { collectModelStream } from "./streaming.js";
import { completed, physical, REQUEST } from "./t0-replay.fixture.js";
import type { ModelProvider } from "./types.js";

// Public synthetic fixture only. All transport responses are injected; no network or real key.
const SYNTHETIC_KEY = "sk-agentcc-t0-spend-public-fixture";
const methods = ["generate", "stream"] as const;
function invoke(provider: ModelProvider, method: typeof methods[number]) {
  return method === "generate" ? provider.generate(REQUEST) : collectModelStream(provider.stream!(REQUEST));
}
afterEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); });

describe("T0 managed transport resend seams", () => {
  for (const method of methods) for (const family of ["in-flight", "no-code", "typed"] as const) {
    for (const dispatched of [false, true, undefined]) {
      it(`${method} ${family} cannot replay dispatch ${String(dispatched)} without authoritative false`, async () => {
        let calls = 0;
        let waits = 0;
        const body = family === "in-flight" ? { error: { code: "managed_credits_insufficient", metadata: {
          limit_source: "agentcc_in_flight", remedy_hint: "retry"
        } } } : family === "typed" ? { error: { code: "rate_limit_exceeded" } } : { error: { message: "fixture unavailable" } };
        const provider = core.createProviderFromModel("futureagi:openai/gpt-4o-mini", {
          env: { AGENTCC_API_KEY: SYNTHETIC_KEY, AGENTCC_BASE_URL: "https://t0-spend.example.invalid/v1" },
          fetch: async () => {
            calls++;
            return Response.json(body, { status: family === "in-flight" ? 402 : family === "typed" ? 429 : 502,
              headers: { "retry-after": "0", ...(dispatched === undefined ? {} : { "x-agentcc-dispatched": String(dispatched) }) } });
          },
          retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => { waits++; },
            isAdditionalReplaySafe: () => true, isTransient: () => true }
        });
        let error: unknown;
        try { await invoke(provider, method); } catch (caught) { error = caught; }
        expect(error).toBeInstanceOf(ModelProviderHttpError);
        expect(calls).toBe(dispatched === false ? 2 : 1);
        expect(waits).toBe(dispatched === false ? 1 : 0);
        if (dispatched !== false) {
          expect(error).toMatchObject({
            retry: family === "in-flight" ? "conditional-in-flight" : family === "typed" ? "backoff" : "no-retry",
            replaySafe: false
          });
          expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
        }
      });
    }
  }
});

describe("T0 dispatch uncertainty vetoes cross-provider replay", () => {
  for (const mode of ["device", "managed"] as const) for (const method of methods) {
    for (const dispatched of [true, "unknown"] as const) {
      it(`${mode} ${method} cannot override typed dispatch ${dispatched} with fallback hooks`, async () => {
        const error = new ModelProviderHttpError("fixture 502", 502, undefined, undefined, undefined, { dispatched });
        let primaryCalls = 0;
        let fallbackCalls = 0;
        const primary: ModelProvider = { ...physical(async () => { primaryCalls++; throw error; }),
          async *stream() { primaryCalls++; throw error; } };
        const fallback: ModelProvider = { ...physical(async () => { fallbackCalls++; return completed(); }),
          id: "t0-fallback", async *stream() { fallbackCalls++; yield { kind: "model.stream.completed", response: completed() }; } };
        const provider = mode === "device"
          ? createProviderFailover({ providers: [primary, fallback], isHardFailure: () => true })
          : resolveRoutedProvider(primary, [fallback], { isHardFailure: () => true });
        await expect(invoke(provider, method)).rejects.toBe(error);
        expect(primaryCalls).toBe(1);
        expect(fallbackCalls).toBe(0);
      });
    }
  }
});
