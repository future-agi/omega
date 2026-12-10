import { afterEach, describe, expect, it, vi } from "vitest";
import { inspect } from "node:util";
import { createProviderFromModel, type CreateProviderFromModelOptions } from "./models.js";
import * as gateway from "./one-key-gateway.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { modelProviderDeclaration } from "./model-provider-declaration.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic literals; injected transports only. These are not credentials.
const KEY = "sk-agentcc-onekey-r6e-synthetic-fixture";
const CALLER_KEY = "r6e-public-caller-fixture-not-a-credential";
const ROOT = "https://onekey-r6e.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const METHODS = ["generate", "stream"] as const;
const MODES = ["device", "managed"] as const;
type Method = (typeof METHODS)[number];
type Mode = (typeof MODES)[number];
// Structural view permits the same frozen RED file to load on the old API.
type Source = "managed" | "caller" | "unknown";
type DeclaredProvider = ModelProvider & { readonly billingSource?: Source };
const SOURCES = ["managed", "caller", "unknown", undefined] as const;
const request = (): ModelRequest => ({ agent: { name: "r6e", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const ok = (): Response => json(200, { choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
function refusal(code = "managed_spend_velocity"): Response {
  return json(429, { error: { code, metadata: { limit_source: "agentcc_spend_guard", remedy_hint: "retry" } } }, { "retry-after": "2" });
}
function wire(answer: () => Response) {
  return vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    if (String(input) !== `${ROOT}/chat/completions`) throw new Error("Unexpected fixture dispatch");
    return answer();
  });
}
function build(fetch: typeof globalThis.fetch, retry: CreateProviderFromModelOptions["retry"] = false): ModelProvider {
  return createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry });
}
function backup(source: Source | undefined = undefined, id = "r6e-backup") {
  return { id, supports: ["text"] as const, ...(source === undefined ? {} : { billingSource: source }), generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "fallback", toolCalls: [] }) };
}
function route(mode: Mode, primary: ModelProvider, fallbacks: readonly ModelProvider[], isHardFailure?: (error: unknown) => boolean, onFailover = vi.fn()) {
  const options = { onFailover, ...(isHardFailure === undefined ? {} : { isHardFailure }) };
  return mode === "device" ? createProviderFailover({ providers: [primary, ...fallbacks], ...options }) : resolveRoutedProvider(primary, fallbacks, options);
}
async function invoke(provider: ModelProvider, method: Method): Promise<void> {
  if (method === "generate") { await provider.generate(request()); return; }
  if (provider.stream === undefined) throw new Error("Fixture requires stream");
  for await (const _event of provider.stream(request())) { /* consume */ }
}
async function caught(operation: () => Promise<unknown>): Promise<unknown> {
  try { await operation(); } catch (error) { return error; }
  return undefined;
}
function velocityError(): gateway.OneKeyGatewayRefusalError {
  return new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 429, gatewayCode: "managed_spend_velocity", code: "ONE_KEY_GATEWAY_REFUSED", retry: "retry-after", retryAfterMs: 2000 });
}
function expectVelocity(error: unknown): void {
  expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
  expect(error).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: "managed_spend_velocity", retry: "retry-after", retryAfterMs: 2000 });
  expect((error as Error).message).toMatch(/retry later/i);
}
afterEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("r6e protected codeless row properties", () => {
  it("a no-code 429 retries once with no invented diagnostic code", async () => {
    const onRetry = vi.fn(); let calls = 0; let permitResend = false;
    const fetch = wire(() => ++calls === 1 ? json(429, { error: { type: "rate_limit_error", message: "slow down" } }, permitResend ? { "x-agentcc-dispatched": "false" } : {}) : ok());
    const provider = build(fetch, { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, onRetry });
    const error = await caught(() => provider.generate(request()));
    expect(error).toMatchObject({ status: 429, replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect((error as { code?: unknown }).code).toBeUndefined();
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    // Retain a real retry diagnostic, now behind authoritative non-dispatch.
    permitResend = true; calls = 0; fetch.mockClear();
    await expect(provider.generate(request())).resolves.toMatchObject({ content: "ok" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0].error.code).toBeUndefined();
  });
  it("a no-code 402 is untyped and is never retried", async () => {
    const fetch = wire(() => json(402, { error: { type: "payment_required", message: "pay" } }));
    const onRetry = vi.fn();
    const error = await caught(() => build(fetch, { maxRetries: 1, sleep: async () => {}, onRetry }).generate(request()));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as { code?: unknown }).code).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
  });
  it("a retry-safe 503 diagnostic retains the masked body and never the fixture key", async () => {
    let calls = 0; let permitResend = false; const onRetry = vi.fn();
    const fetch = wire(() => ++calls === 1 ? json(503, { error: { message: `fixture rejected ${KEY}` } }, permitResend ? { "x-agentcc-dispatched": "false" } : {}) : ok());
    const provider = build(fetch, { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, onRetry });
    const error = await caught(() => provider.generate(request()));
    expect(error).toMatchObject({ status: 503, replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(onRetry).not.toHaveBeenCalled();
    expect(inspect(error, { depth: 8, showHidden: true })).not.toContain(KEY);
    // Preserve body masking on a real retry callback with authoritative permission.
    permitResend = true; calls = 0; fetch.mockClear();
    await expect(provider.generate(request())).resolves.toMatchObject({ content: "ok" });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry.mock.calls[0]?.[0].error.message).toContain("[redacted]");
    expect(onRetry.mock.calls[0]?.[0].error.message).toContain("fixture rejected");
    expect(inspect(onRetry.mock.calls, { depth: 8 })).not.toContain(KEY);
  });
  for (const method of METHODS) for (const status of [429, 501]) {
    it.each([
      { name: "no identity", headers: {}, safe: false },
      { name: "explicit false", headers: { "x-agentcc-request-id": "r6e-id", "x-agentcc-dispatched": "false" }, safe: true },
      { name: "unknown dispatch", headers: { "x-agentcc-request-id": "r6e-id" }, safe: false }
    ])(`${method} ${status}: r6c replay property survives for $name`, async ({ headers, safe }) => {
      const fetch = wire(() => json(status, { error: { message: "fixture unavailable" } }, headers as Record<string, string>));
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const error = await caught(() => invoke(build(fetch, { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep }), method));
      expect(error).toBeInstanceOf(ModelProviderHttpError);
      expect(fetch).toHaveBeenCalledTimes(safe ? 2 : 1);
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(!safe);
      if (!safe) expect((error as Error).message).toMatch(/check whether it was applied/i);
    });
  }
});

describe("r6e explicit billing declarations", () => {
  for (const retry of [false, { maxRetries: 0 }] as const) {
    it(`one-key factory declares managed with retry=${JSON.stringify(retry)}`, () => {
      expect((build(wire(ok), retry) as DeclaredProvider).billingSource).toBe("managed");
    });
    it(`caller-key factory declares caller with retry=${JSON.stringify(retry)}`, () => {
      const provider = createProviderFromModel("openai:gpt-4o-mini", { env: {}, apiKey: CALLER_KEY, fetch: wire(ok), retry });
      expect((provider as DeclaredProvider).billingSource).toBe("caller");
    });
  }
  it("declaration and retry projections retain the known source", () => {
    const inner = backup("managed");
    expect((modelProviderDeclaration(inner) as { billingSource?: Source }).billingSource).toBe("managed");
    expect((createRetryingModelProvider(inner) as DeclaredProvider).billingSource).toBe("managed");
  });
  it("an undeclared custom provider stays undeclared", () => {
    const inner = backup();
    expect(modelProviderDeclaration(inner)).toEqual({});
    expect((createRetryingModelProvider(inner) as DeclaredProvider).billingSource).toBeUndefined();
  });
  it.each(["managed", "caller"] as const)("homogeneous %s composite retains its source", (source) => {
    const composite = createProviderFailover({ providers: [backup(source, "a"), backup(source, "b")] });
    expect((composite as DeclaredProvider).billingSource).toBe(source);
  });
  it("a mixed composite cannot claim managed billing", () => {
    const composite = createProviderFailover({ providers: [backup("managed", "a"), backup("caller", "b")] });
    expect((composite as DeclaredProvider).billingSource).toBeUndefined();
  });
  it("context-free predicate keeps the historical classification", () => {
    expect(gateway.isOneKeyFailoverForbidden(velocityError())).toBe(false);
  });
  it.each(SOURCES)("contextual predicate rejects velocity target %s unless managed", (to) => {
    const predicate = gateway.isOneKeyFailoverForbidden as (error: unknown, context: { from: Source | undefined; to: Source | undefined }) => boolean;
    expect(predicate(velocityError(), { from: "managed", to })).toBe(to !== "managed");
  });
  it("contextual predicate refuses an unknown origin even with a managed target", () => {
    const predicate = gateway.isOneKeyFailoverForbidden as (error: unknown, context: { from: Source | undefined; to: Source | undefined }) => boolean;
    expect(predicate(velocityError(), { from: undefined, to: "managed" })).toBe(true);
  });
});

describe("r6e velocity never switches billing source", () => {
  for (const mode of MODES) for (const method of METHODS) for (const custom of [false, true]) {
    it.each(SOURCES)(`${mode} ${method} custom=${custom}: velocity to %s`, async (source) => {
      const fetch = wire(() => refusal());
      const primary = build(fetch);
      const fallback = backup(source);
      const classify = custom ? vi.fn(() => true) : undefined;
      const onFailover = vi.fn();
      const routed = route(mode, primary, [fallback], classify, onFailover);
      const error = await caught(() => invoke(routed, method));
      expect(fetch).toHaveBeenCalledTimes(1);
      if (source === "managed") {
        expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
        expect(fallback.generate).not.toHaveBeenCalled();
        expect(onFailover).not.toHaveBeenCalled();
        if (classify !== undefined) expect(classify).not.toHaveBeenCalled();
        expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      } else {
        expectVelocity(error);
        expect(fallback.generate).not.toHaveBeenCalled();
        expect(onFailover).not.toHaveBeenCalled();
        if (classify !== undefined) expect(classify).not.toHaveBeenCalled();
        expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      }
    });
  }
  for (const method of METHODS) {
    it(`${method}: velocity with no next entry retains the original typed remedy`, async () => {
      const fetch = wire(() => refusal());
      expectVelocity(await caught(() => invoke(createProviderFailover({ providers: [build(fetch)] }), method)));
    });
    it(`${method}: an unknown origin cannot authorize a managed target`, async () => {
      const error = velocityError();
      const primary: ModelProvider = { id: "unknown-origin", supports: ["text"], generate: async () => { throw error; }, stream: async function* () { throw error; } };
      const fallback = backup("managed");
      expect(await caught(() => invoke(createProviderFailover({ providers: [primary, fallback] }), method))).toBe(error);
      expect(fallback.generate).not.toHaveBeenCalled();
    });
    it(`${method}: velocity constraint survives a later same-source network failure`, async () => {
      const middle = backup("managed", "middle");
      middle.generate.mockRejectedValue(new Error("network timeout"));
      const caller = backup("caller", "caller");
      const routed = createProviderFailover({ providers: [build(wire(() => refusal())), middle, caller] });
      const error = await caught(() => invoke(routed, method));
      expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(middle.generate).not.toHaveBeenCalled();
      expect(caller.generate).not.toHaveBeenCalled();
      // Keep the later network-failure/billing-source constraint reachable under Q2.
      const permitted = build(wire(() => { const answer = refusal(); answer.headers.set("x-agentcc-dispatched", "false"); return answer; }));
      expectVelocity(await caught(() => invoke(createProviderFailover({ providers: [permitted, middle, caller] }), method)));
      expect(middle.generate).toHaveBeenCalledTimes(1);
      expect(caller.generate).not.toHaveBeenCalled();
    });
    it(`${method}: a skipped managed breaker cannot expose a caller-key entry`, async () => {
      let now = 0; let calls = 0; let permitResend = false;
      const middle = backup("managed", "middle");
      middle.generate.mockImplementation(async () => { now = 40; throw new Error("network timeout"); });
      const caller = backup("caller", "caller");
      const primary = build(wire(() => {
        const answer = refusal(++calls === 1 ? "rate_limit_exceeded" : "managed_spend_velocity");
        if (permitResend) answer.headers.set("x-agentcc-dispatched", "false");
        return answer;
      }));
      const routed = createProviderFailover({ providers: [primary, middle, caller], breaker: { failureThreshold: 1, cooldownMs: 50 }, now: () => now });
      const error = await caught(() => invoke(routed, method));
      expect(error).toMatchObject({ gatewayCode: "rate_limit_exceeded", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(middle.generate).not.toHaveBeenCalled();
      expect(caller.generate).not.toHaveBeenCalled();
      // Preserve the warmed/skipped-breaker phase using explicitly non-dispatched answers.
      permitResend = true; calls = 0;
      await invoke(routed, method);
      expect(caller.generate).toHaveBeenCalledTimes(1);
      caller.generate.mockClear(); middle.generate.mockClear(); now = 60;
      expectVelocity(await caught(() => invoke(routed, method)));
      expect(middle.generate).not.toHaveBeenCalled();
      expect(caller.generate).not.toHaveBeenCalled();
    });
    it(`${method}: an allowed velocity fallback does not open a billing-bypass breaker`, async () => {
      let permitResend = false;
      const fetch = wire(() => { const answer = refusal(); if (permitResend) answer.headers.set("x-agentcc-dispatched", "false"); return answer; });
      const primary = build(fetch); const fallback = backup("managed");
      const routed = createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 } });
      const error = await caught(() => invoke(routed, method));
      expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(routed.breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      // Keep the original allowed-fallback breaker control after supplying its new prerequisite.
      permitResend = true; fetch.mockClear();
      await invoke(routed, method);
      expect(routed.breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
      await invoke(routed, method);
      expect(fetch).toHaveBeenCalledTimes(2);
    });
  }
  for (const mode of MODES) for (const method of METHODS) {
    it.each(["budget_exceeded", "rate_limit_exceeded"])(`${mode} ${method}: non-velocity %s is unchanged`, async (code) => {
      const fallback = backup("caller");
      const primary = build(wire(() => refusal(code)));
      const error = await caught(() => invoke(route(mode, primary, [fallback], () => true), method));
      if (code === "budget_exceeded") {
        expect(error).toMatchObject({ gatewayCode: code, replaySafe: false });
        expect(fallback.generate).not.toHaveBeenCalled();
      } else {
        expect(error).toMatchObject({ gatewayCode: code, replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
        expect(fallback.generate).not.toHaveBeenCalled();
      }
    });
  }
});
