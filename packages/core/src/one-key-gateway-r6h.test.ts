import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic literals; injected transports only, never real credentials or endpoints.
const KEY = "sk-agentcc-r6h-public-fixture";
const ROOT = "https://r6h.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const ID = "01J00000000000000000000001";
const METHODS = ["generate", "stream"] as const;
type Method = (typeof METHODS)[number];
const ROWS = [
  [402, "managed_credits_exhausted"], [402, "managed_credits_insufficient"],
  [402, "agent_budget_exhausted"], [429, "budget_exceeded"],
  [429, "org_budget_exceeded"], [429, "managed_spend_velocity"],
  [429, "rate_limit_exceeded"], [503, "managed_billing_unavailable"],
  [403, "permission_denied"], [403, "future_agi_credits_off"],
  [401, "invalid_api_key"], [402, "agent_call_cap_exceeded"],
  [402, "call_cap_unenforceable"], [402, "agent_run_stopped"],
  [503, "budget_state_unavailable"], [402, "managed_spend_paused"],
  [402, "payment_required"], [429, "budget_throttled"],
  [503, "key_list_not_loaded"], [403, "model_not_permitted"],
  [403, "managed_router_unbounded"], [400, "unsupported_field_for_managed"],
  [400, "unsupported_routing_field"], [403, "key_scope_denied"],
  [402, "agent_key_budget_exhausted"], [429, "token_rate_limit_exceeded"],
  [429, "usage_paused"], [429, "quota_exceeded"],
  [400, "usage_unavailable"], [503, "provider_busy"],
  [409, "idempotency_in_progress"], [422, "idempotency_key_reused"],
  [404, "managed_models_disabled"], [400, "deferred_run_unavailable"],
  [404, "model_not_found"], [504, "gateway_timeout"],
  [410, "model_expired"], [404, "no_provider_matches"],
  [400, "provider_preference_unavailable"], [400, "model_ambiguous"],
  [400, "no_auto_candidate"], [400, "omega_default_unroutable"],
  [400, "route_hint_unsupported"], [400, "routing_field_not_yet_supported"],
  [400, "invalid_provider_preference"], [400, "invalid_routing_field"],
  [400, "extra_body_conflict"], [400, "invalid_extra_body"],
  [404, "provider_not_found"], [403, "managed_model_unpriced"],
  [400, "managed_model_ambiguous"], [400, "managed_resource_unsupported"]
] as const;
const FLAT_ROWS = ROWS.slice(0, 8);
const HEADER_CASES: readonly Record<string, string>[] = [
  {},
  { "x-agentcc-request-id": ID, "x-agentcc-dispatched": "false" },
  { "x-agentcc-dispatched": "true" }
];
const request = (): ModelRequest => ({ agent: { name: "r6h", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
function policy() {
  return { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined), onRetry: vi.fn(), isTransient: () => true, isAdditionalReplaySafe: () => true };
}
function build(fetch: typeof globalThis.fetch, retry: core.CreateProviderFromModelOptions["retry"] = false, options: Partial<core.CreateProviderFromModelOptions> = {}, spec = SPEC): ModelProvider {
  return core.createProviderFromModel(spec, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry, ...options });
}
function response(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "retry-after": "0", ...headers } });
}
async function invoke(provider: ModelProvider, method: Method): Promise<void> {
  if (method === "generate") { await provider.generate(request()); return; }
  for await (const _event of provider.stream!(request())) { /* consume */ }
}
async function caught(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  throw new Error("Expected the synthetic refusal");
}
function terminal(error: unknown, status: number): void {
  expect(error).toBeInstanceOf(ModelProviderHttpError);
  expect(error).not.toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
  expect(error).toMatchObject({ status, retry: "no-retry", replaySafe: false });
  expect(error).not.toHaveProperty("gatewayCode");
  expect(error).not.toHaveProperty("code");
  expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
  expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
  expect((error as Error).message).toMatch(/check whether it was applied/i);
  expect((error as Error).message).not.toContain(KEY);
}
function unknown(error: unknown): void {
  expect(error).toBeInstanceOf(gateway.OneKeyGatewayOutcomeUnknownError);
  expect(error).toMatchObject({ outcome: "unknown", retry: "no-retry", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
  expect((error as Error).message).toMatch(/outcome unknown/i);
  expect((error as Error).message).toMatch(/check whether it was applied/i);
  expect(error).not.toHaveProperty("status");
  expect(error).not.toHaveProperty("gatewayCode");
  expect((error as { gatewayEvidence: unknown }).gatewayEvidence).toEqual({ dispatched: "unknown" });
  expect(Object.isFrozen((error as { gatewayEvidence: unknown }).gatewayEvidence)).toBe(true);
  expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
  expect(core.OneKeyGatewayOutcomeUnknownError).toBe(gateway.OneKeyGatewayOutcomeUnknownError);
}
afterEach(() => { vi.useRealTimers(); gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("R6H no-response outcome is unknown, not an HTTP admission refusal", () => {
  for (const method of METHODS) {
    it.each(["timeout", "transport", "frozen-stale-evidence"] as const)(`${method}: %s cannot be retried even by custom hooks`, async kind => {
      const original = kind === "timeout" ? new DOMException("synthetic timeout", "TimeoutError")
        : kind === "transport" ? Object.assign(new Error("synthetic transport timeout"), { code: "ETIMEDOUT" })
          : Object.freeze(Object.assign(new Error("synthetic reused timeout"), { gatewayEvidence: { dispatched: false, requestId: ID } }));
      const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(original);
      const retry = policy();
      unknown(await caught(() => invoke(build(fetch, retry), method)));
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.sleep).not.toHaveBeenCalled();
      expect(retry.onRetry).not.toHaveBeenCalled();
    });
    it(`${method}: retry false and omitted retry both surface the typed outcome`, async () => {
      for (const disabled of [true, false]) {
        const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(new DOMException("synthetic timeout", "TimeoutError"));
        const provider = disabled ? build(fetch) : core.createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch });
        unknown(await caught(() => invoke(provider, method)));
        expect(fetch).toHaveBeenCalledTimes(1);
      }
    });
    it.each(["idle", "total"] as const)(`${method}: actual %s deadline cannot replace the outcome veto`, async which => {
      vi.useFakeTimers();
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => new Promise<Response>((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(new TypeError("synthetic wrapped abort")), { once: true });
      }));
      const retry = policy();
      const provider = build(fetch, retry, { timeoutMs: which === "idle" ? 10 : 0, totalTimeoutMs: which === "total" ? 10 : 0 });
      const pending = caught(() => invoke(provider, method));
      await vi.advanceTimersByTimeAsync(50);
      unknown(await pending);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(retry.sleep).not.toHaveBeenCalled();
      expect(retry.onRetry).not.toHaveBeenCalled();
    });
    it(`${method}: ordinary providers keep their own transport retry contract`, async () => {
      const original = new Error("synthetic ordinary timeout");
      const fetch = vi.fn<typeof globalThis.fetch>().mockRejectedValue(original);
      const direct = new ChatCompletionsCompatibleProvider({ id: "r6h-direct", model: "fixture", baseUrl: ROOT, fetch, timeoutMs: 0 });
      expect(await caught(() => invoke(createRetryingModelProvider(direct, policy()), method))).toBe(original);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(original).not.toHaveProperty("gatewayEvidence");
    });
  }
});

describe("R6H code/status classification closes the generic replay holes", () => {
  for (const method of METHODS) {
    for (const [expectedStatus, code] of ROWS) {
      it(`${method}: ${code} rejects a mismatched status before typed retry or in-flight resend`, async () => {
        const status = expectedStatus === 429 ? 503 : 429;
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(status, { error: { code, metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }, HEADER_CASES[1]));
        const retry = policy();
        terminal(await caught(() => invoke(build(fetch, retry), method)), status);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(retry.sleep).not.toHaveBeenCalled();
        expect(retry.onRetry).not.toHaveBeenCalled();
      });
      it(`${method}: ${code} still recognizes its exact status/code tuple`, async () => {
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(expectedStatus, { error: { code } }));
        const error = await caught(() => invoke(build(fetch), method));
        expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
        expect(error).toMatchObject({ status: expectedStatus, gatewayCode: code });
        if (code === "gateway_timeout") expect(error).toMatchObject({ retry: "no-retry", replaySafe: false });
        expect(fetch).toHaveBeenCalledTimes(1);
      });
    }
    for (const status of [400, 401, 408, 409, 429, 500, 502, 503, 504, 599]) {
      for (const [index, headers] of HEADER_CASES.entries()) {
        it(`${method}: unknown code at ${status}, headers ${index}, never replays`, async () => {
          const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(status, { error: { code: "r6h_future_unknown", message: KEY } }, headers));
          const retry = policy();
          terminal(await caught(() => invoke(build(fetch, retry), method)), status);
          expect(fetch).toHaveBeenCalledTimes(1);
          expect(retry.sleep).not.toHaveBeenCalled();
          expect(retry.onRetry).not.toHaveBeenCalled();
        });
      }
    }
    for (const [index, headers] of HEADER_CASES.entries()) {
      it(`${method}: no-code 409 headers ${index} is terminal`, async () => {
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(409, { error: { message: "synthetic conflict" } }, headers));
        const retry = policy();
        terminal(await caught(() => invoke(build(fetch, retry), method)), 409);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(retry.sleep).not.toHaveBeenCalled();
      });
      it(`${method}: typed gateway_timeout headers ${index} never borrows the no-code exception`, async () => {
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(504, { error: { code: "gateway_timeout" } }, headers));
        const retry = policy();
        const error = await caught(() => invoke(build(fetch, retry), method));
        expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
        expect(error).toMatchObject({ retry: "no-retry", replaySafe: false });
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(retry.sleep).not.toHaveBeenCalled();
      });
    }
    for (const status of [408, 429, 500, 502, 503, 599]) {
      for (const [index, headers, safe] of [
        [0, {}, false], [1, { "x-agentcc-request-id": ID, "x-agentcc-dispatched": "false" }, true],
        [2, { "x-agentcc-request-id": ID }, false], [3, { "x-agentcc-request-id": ID, "x-agentcc-dispatched": "true" }, false]
      ] as const) {
        it(`${method}: response received, no-code ${status}, headers ${index} requires authoritative non-dispatch`, async () => {
          const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(status, { error: { message: "synthetic unavailable" } }, headers));
          const retry = policy();
          const error = await caught(() => invoke(build(fetch, retry), method));
          expect(fetch).toHaveBeenCalledTimes(safe ? 2 : 1);
          expect(retry.onRetry).toHaveBeenCalledTimes(safe ? 1 : 0);
          expect(retry.sleep).toHaveBeenCalledTimes(safe ? 1 : 0);
          if (safe) expect(gateway.isOneKeyFailoverForbidden(error)).toBe(false);
          else terminal(error, status);
        });
      }
    }
    for (const [status, code] of FLAT_ROWS) {
      it(`${method}: r1 flat alias ${code} is recognized`, async () => {
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(status, { code }));
        expect(await caught(() => invoke(build(fetch), method))).toMatchObject({ name: "OneKeyGatewayRefusalError", status, gatewayCode: code });
        expect(fetch).toHaveBeenCalledTimes(1);
      });
    }
    it.each([
      { code: "provider_busy" }, { code: "r6h_future_flat" }, { code: "rate_limit_exceeded", error: null },
      { code: "rate_limit_exceeded", error: { code: "r6h_future_nested" } }
    ])(`${method}: non-alias or shadowed flat body %j stays untyped and terminal`, async body => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(503, body));
      terminal(await caught(() => invoke(build(fetch, policy()), method)), 503);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
});

describe("R6H complete error-body bound is in UTF-8 bytes", () => {
  const max = 8 * 1024 * 1024;
  const prefix = '{"error":{"code":"provider_busy"}}';
  for (const method of METHODS) {
    it.each(["exact", "one-over", "utf8-over", "read-failed"] as const)(`${method}: %s body`, async variant => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        if (variant === "read-failed") return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(new Error("synthetic body reset")); } }), { status: 503 });
        const body = variant === "utf8-over" ? JSON.stringify({ error: { code: "provider_busy", message: "é".repeat(max / 2) } })
          : prefix + " ".repeat(max - prefix.length + (variant === "one-over" ? 1 : 0));
        return response(503, body);
      });
      const error = await caught(() => invoke(build(fetch), method));
      if (variant === "exact") expect(error).toMatchObject({ name: "OneKeyGatewayRefusalError", gatewayCode: "provider_busy" });
      else terminal(error, 503);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }
});

describe("R6H failover and catalogue boundaries", () => {
  for (const mode of ["device", "managed"] as const) for (const method of METHODS) {
    it.each(["no-response", "unknown-code", "wrong-status", "no-code-409", "typed-timeout"] as const)(`${mode} ${method}: %s veto precedes custom fallback hooks`, async kind => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        if (kind === "no-response") throw new DOMException("synthetic timeout", "TimeoutError");
        return kind === "no-code-409" ? response(409, {}) : kind === "typed-timeout" ? response(504, { error: { code: "gateway_timeout" } })
          : response(503, { error: { code: kind === "unknown-code" ? "r6h_unknown" : "rate_limit_exceeded" } }, HEADER_CASES[1]);
      });
      const fallback = { id: "r6h-user-listed-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "fallback" }) };
      const primary = build(fetch);
      const isHardFailure = vi.fn(() => true);
      const onFailover = vi.fn();
      const provider = mode === "device" ? createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 }, isHardFailure, onFailover })
        : resolveRoutedProvider(primary, [fallback], { isHardFailure, onFailover });
      const error = await caught(() => invoke(provider, method));
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(isHardFailure).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
      expect((provider as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    });
  }
  it.each(["invalid_api_key", "key_scope_denied"] as const)("catalogue mismatched %s is unclassified and terminal before chat", async code => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => response(503, { error: { code } }));
    expect(await caught(() => invoke(build(fetch, policy(), {}, "groq:llama-3.3-70b"), "generate"))).toMatchObject({ code: "ONE_KEY_CATALOGUE_UNAVAILABLE", status: 503, replaySafe: false });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
