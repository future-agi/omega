import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic test literal, not a credential. Every request uses the injected transport.
const KEY = "sk-agentcc-onekey-r6-synthetic-fixture";
const ROOT = "https://onekey-r6.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const METHODS = ["generate", "stream"] as const;
const MODES = ["device", "managed"] as const;
type Method = (typeof METHODS)[number];
type Rule = { readonly status: number; readonly retry: gateway.OneKeyRetryClass };

// Independent oracle: r2 rows 11-35 (excluding existing key_scope_denied), all 13 r3 rows 36-48 and three r4 rows 49-51.
const ADDED = {
  agent_call_cap_exceeded: { status: 402, retry: "no-retry" },
  call_cap_unenforceable: { status: 402, retry: "no-retry" },
  agent_run_stopped: { status: 402, retry: "no-retry" },
  budget_state_unavailable: { status: 503, retry: "backoff" },
  managed_spend_paused: { status: 402, retry: "no-retry" },
  payment_required: { status: 402, retry: "no-retry" },
  budget_throttled: { status: 429, retry: "retry-after" },
  key_list_not_loaded: { status: 503, retry: "backoff" },
  model_not_permitted: { status: 403, retry: "no-retry" },
  managed_router_unbounded: { status: 403, retry: "no-retry" },
  unsupported_field_for_managed: { status: 400, retry: "no-retry" },
  unsupported_routing_field: { status: 400, retry: "no-retry" },
  agent_key_budget_exhausted: { status: 402, retry: "no-retry" },
  token_rate_limit_exceeded: { status: 429, retry: "backoff" },
  usage_paused: { status: 429, retry: "no-retry" },
  quota_exceeded: { status: 429, retry: "no-retry" },
  usage_unavailable: { status: 400, retry: "no-retry" },
  provider_busy: { status: 503, retry: "retry-after" },
  idempotency_in_progress: { status: 409, retry: "retry-after" },
  idempotency_key_reused: { status: 422, retry: "no-retry" },
  managed_models_disabled: { status: 404, retry: "no-retry" },
  deferred_run_unavailable: { status: 400, retry: "no-retry" },
  model_not_found: { status: 404, retry: "no-retry" },
  gateway_timeout: { status: 504, retry: "no-retry" },
  model_expired: { status: 410, retry: "no-retry" },
  no_provider_matches: { status: 404, retry: "no-retry" },
  provider_preference_unavailable: { status: 400, retry: "no-retry" },
  model_ambiguous: { status: 400, retry: "no-retry" },
  no_auto_candidate: { status: 400, retry: "no-retry" },
  omega_default_unroutable: { status: 400, retry: "no-retry" },
  route_hint_unsupported: { status: 400, retry: "no-retry" },
  routing_field_not_yet_supported: { status: 400, retry: "no-retry" },
  invalid_provider_preference: { status: 400, retry: "no-retry" },
  invalid_routing_field: { status: 400, retry: "no-retry" },
  extra_body_conflict: { status: 400, retry: "no-retry" },
  invalid_extra_body: { status: 400, retry: "no-retry" },
  provider_not_found: { status: 404, retry: "no-retry" },
  managed_model_unpriced: { status: 403, retry: "no-retry" },
  managed_model_ambiguous: { status: 400, retry: "no-retry" },
  managed_resource_unsupported: { status: 400, retry: "no-retry" }
} as const satisfies Readonly<Record<string, Rule>>;
const EXISTING = {
  invalid_api_key: { status: 401, retry: "no-retry" },
  key_scope_denied: { status: 403, retry: "no-retry" },
  permission_denied: { status: 403, retry: "no-retry" },
  future_agi_credits_off: { status: 403, retry: "no-retry" },
  managed_credits_exhausted: { status: 402, retry: "no-retry" },
  managed_credits_insufficient: { status: 402, retry: "conditional-in-flight" },
  agent_budget_exhausted: { status: 402, retry: "no-retry" },
  budget_exceeded: { status: 429, retry: "no-retry" },
  org_budget_exceeded: { status: 429, retry: "no-retry" },
  managed_spend_velocity: { status: 429, retry: "retry-after" },
  rate_limit_exceeded: { status: 429, retry: "backoff" },
  managed_billing_unavailable: { status: 503, retry: "retryable-fails-closed" }
} as const satisfies Readonly<Record<string, Rule>>;
const ALL: Readonly<Record<string, Rule>> = { ...EXISTING, ...ADDED };
const NEVER = Object.entries(ALL).filter(([, rule]) => rule.retry === "no-retry");
const RETRYABLE = Object.entries(ADDED).filter(([, rule]) => rule.retry !== "no-retry");
const WINDOW = { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" };
const request = (): ModelRequest => ({ agent: { name: "r6", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
function refusal(status: number, code: string, metadata?: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: {
    code, type: code === "payment_required" ? "insufficient_credits" : "deliberately_unrelated_type",
    message: "retry prose is not a discriminator", ...(metadata === undefined ? {} : { metadata })
  } }), { status, headers: { "content-type": "application/json", ...headers } });
}
function transport(answer: () => Response) {
  return vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    if (String(input) !== `${ROOT}/chat/completions`) throw new Error("Unexpected fixture URL: no vendor or catalogue dispatch allowed");
    return answer();
  });
}
function build(fetch: typeof globalThis.fetch, retry: core.CreateProviderFromModelOptions["retry"] = false): ModelProvider {
  return core.createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry });
}
function backup() {
  return { id: "r6-user-listed-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "fallback", toolCalls: [] }) };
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
afterEach(() => { gateway.resetOneKeyCatalogueCacheForTests(); core.resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("r6 complete current gateway contract", () => {
  it("keeps the old declarations and exports the exact frozen 52-row table at root and module", () => {
    expect(gateway.ONE_KEY_REFUSAL_CODES).toEqual(ALL);
    expect(core.ONE_KEY_REFUSAL_CODES).toBe(gateway.ONE_KEY_REFUSAL_CODES);
    expect(Object.isFrozen(gateway.ONE_KEY_REFUSAL_CODES)).toBe(true);
    for (const [code, rule] of Object.entries(EXISTING)) expect((gateway.ONE_KEY_REFUSAL_CODES as Readonly<Record<string, Rule>>)[code]).toEqual(rule);
    expect(Object.hasOwn(gateway.ONE_KEY_REFUSAL_CODES, "managed_resource_unsupported")).toBe(true);
  });
  it.each(Object.entries(ADDED))("adds a frozen %s declaration", (code, rule) => {
    const table: Readonly<Record<string, Rule>> = gateway.ONE_KEY_REFUSAL_CODES;
    expect(table[code]).toEqual(rule);
    expect(Object.isFrozen(table[code])).toBe(true);
  });
  for (const method of METHODS) {
    it.each(Object.entries(ADDED))(`${method}: maps %s by error.code, not type or prose`, async (code, rule) => {
      const fetch = transport(() => refusal(rule.status, code));
      const error = await caught(() => invoke(build(fetch), method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: code, status: rule.status, retry: rule.retry });
      if (rule.retry === "no-retry") expect(error).toMatchObject({ replaySafe: false });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
    it.each(RETRYABLE)(`${method}: %s cannot retry without authoritative non-dispatch`, async (code, rule) => {
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const onRetry = vi.fn();
      const after = rule.retry === "retry-after" || code === "token_rate_limit_exceeded";
      const fetch = transport(() => refusal(rule.status, code, undefined, after ? { "retry-after": "2" } : {}));
      const error = await caught(() => invoke(build(fetch, { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry }), method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ gatewayCode: code, retry: rule.retry, replaySafe: false });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
    });
  }
});

describe("r6 O20 never-retry veto is code-based and cannot be overridden", () => {
  it.each(NEVER)("%s vetoes even a contradictory transient status and retry label", (gatewayCode) => {
    const error = new gateway.OneKeyGatewayRefusalError({ providerId: SPEC, status: 503, gatewayCode, code: "ONE_KEY_GATEWAY_REFUSED", retry: "backoff" });
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
    expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
  });
  for (const mode of MODES) for (const method of METHODS) {
    it.each(NEVER)(`${mode} ${method}: %s never dispatches the user-listed backup`, async (code) => {
      const fetch = transport(() => refusal(503, code, { remedy_hint: "retry" }, { "retry-after": "1" }));
      const primary = build(fetch, { maxRetries: 1, sleep: async () => {} });
      const fallback = backup();
      const onFailover = vi.fn();
      const routed = mode === "device"
        ? createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 }, onFailover })
        : resolveRoutedProvider(primary, [fallback], { onFailover });
      const error = await caught(() => invoke(routed, method));
      expect(error).toBeInstanceOf(core.ModelProviderHttpError);
      expect(error).not.toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ status: 503, retry: "no-retry", replaySafe: false });
      expect(error).not.toHaveProperty("gatewayCode");
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
      expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    });
    it(`${mode} ${method}: a custom hard-failure hook cannot bypass a terminal gateway refusal`, async () => {
      const fetch = transport(() => refusal(429, "budget_exceeded"));
      const primary = build(fetch);
      const fallback = backup();
      const isHardFailure = vi.fn(() => true);
      const onFailover = vi.fn();
      const routed = mode === "device"
        ? createProviderFailover({ providers: [primary, fallback], isHardFailure, onFailover })
        : resolveRoutedProvider(primary, [fallback], { isHardFailure, onFailover });
      expect(await caught(() => invoke(routed, method))).toMatchObject({ gatewayCode: "budget_exceeded" });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(isHardFailure).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
    });
  }
});

const TERMINAL_VELOCITY: readonly { name: string; metadata?: unknown; headers: Record<string, string> }[] = [
  { name: "absent metadata", headers: { "retry-after": "2" } },
  { name: "empty metadata", metadata: {}, headers: { "retry-after": "2" } },
  { name: "missing remedy", metadata: { limit_source: "agentcc_spend_guard" }, headers: { "retry-after": "2" } },
  { name: "missing source", metadata: { remedy_hint: "retry" }, headers: { "retry-after": "2" } },
  { name: "wrong source", metadata: { ...WINDOW, limit_source: "agentcc_credits" }, headers: { "retry-after": "2" } },
  { name: "wrong remedy", metadata: { ...WINDOW, remedy_hint: "lower_max_tokens" }, headers: { "retry-after": "2" } },
  ...["request_exceeds_minute_cap", "request_exceeds_hour_cap", "new_org_daily_cap"].map((reason) => ({ name: reason, metadata: { reason }, headers: { "retry-after": "2" } })),
  { name: "cap reason overrides conflicting retry hint", metadata: { ...WINDOW, reason: "new_org_daily_cap" }, headers: { "retry-after": "2" } },
  { name: "missing Retry-After", metadata: WINDOW, headers: {} },
  { name: "zero Retry-After", metadata: WINDOW, headers: { "retry-after": "0" } },
  { name: "negative Retry-After", metadata: WINDOW, headers: { "retry-after": "-1" } },
  { name: "invalid Retry-After", metadata: WINDOW, headers: { "retry-after": "not-a-delay" } },
  { name: "millisecond header is not Retry-After", metadata: WINDOW, headers: { "retry-after-ms": "2" } },
  { name: "rate reset is not Retry-After", metadata: WINDOW, headers: { "x-ratelimit-reset-requests": "2s" } }
];
describe("r6 spend-velocity metadata and explicit-list boundary", () => {
  for (const method of METHODS) {
    it.each(TERMINAL_VELOCITY)(`${method}: $name is terminal without retry or cross-provider fallback`, async ({ metadata, headers }) => {
      const fetch = transport(() => refusal(429, "managed_spend_velocity", metadata, headers));
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const onRetry = vi.fn();
      const primary = build(fetch, { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry });
      const fallback = backup();
      const onFailover = vi.fn();
      const routed = createProviderFailover({ providers: [primary, fallback], onFailover });
      const error = await caught(() => invoke(routed, method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", retry: "no-retry", replaySafe: false });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
    });
    it(`${method}: the filled-window variant retries the same provider after Retry-After`, async () => {
      const fetch = transport(() => refusal(429, "managed_spend_velocity", WINDOW, { "retry-after": "2", "retry-after-ms": "1" }));
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const error = await caught(() => invoke(build(fetch, { maxRetries: 1, sleep }), method));
      expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", replaySafe: false, retryAfterMs: 2000, gatewayEvidence: { dispatched: "unknown" } });
      expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      // Retry-After remains the delay metadata, but is not authority to resend.
      expect(sleep).not.toHaveBeenCalled();
    });
    for (const mode of ["device", "managed-undefined", "managed-empty"] as const) {
      it(`${mode} ${method}: default configuration never invents a fallback for a retryable 429`, async () => {
        const fetch = transport(() => refusal(429, "managed_spend_velocity", WINDOW, { "retry-after": "2" }));
        const primary = build(fetch);
        const unlisted = backup();
        const onFailover = vi.fn();
        const routed = mode === "device"
          ? createProviderFailover({ providers: [primary], onFailover })
          : resolveRoutedProvider(primary, mode === "managed-empty" ? [] : undefined, { onFailover });
        if (mode !== "device") expect(routed).toBe(primary);
        expect(await caught(() => invoke(routed, method))).toBeInstanceOf(Error);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(unlisted.generate).not.toHaveBeenCalled();
        expect(onFailover.mock.calls.every(([event]) => event.toProviderId === undefined)).toBe(true);
        if (mode === "device") expect((routed as ReturnType<typeof createProviderFailover>).breakers().map((b) => b.providerId)).toEqual([primary.id]);
      });
    }
    for (const mode of MODES) {
      it(`${mode} ${method}: a valid velocity window may use a user-listed managed backup`, async () => {
        const fetch = transport(() => refusal(429, "managed_spend_velocity", WINDOW, { "retry-after": "2" }));
        const primary = build(fetch);
        const fallback = { ...backup(), billingSource: "managed" as const };
        const onFailover = vi.fn();
        const routed = mode === "device" ? createProviderFailover({ providers: [primary, fallback], onFailover }) : resolveRoutedProvider(primary, [fallback], { onFailover });
        expect(primary.billingSource).toBe("managed");
        const error = await caught(() => invoke(routed, method));
        expect(error).toMatchObject({ gatewayCode: "managed_spend_velocity", replaySafe: false, gatewayEvidence: { dispatched: "unknown" } });
        expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fallback.generate).not.toHaveBeenCalled();
        expect(onFailover).not.toHaveBeenCalled();
      });
      it(`${mode} ${method}: a valid velocity window refuses an undeclared backup with a retry-later remedy`, async () => {
        const fetch = transport(() => refusal(429, "managed_spend_velocity", WINDOW, { "retry-after": "2" }));
        const primary = build(fetch);
        const fallback = backup();
        const onFailover = vi.fn();
        const routed = mode === "device" ? createProviderFailover({ providers: [primary, fallback], onFailover }) : resolveRoutedProvider(primary, [fallback], { onFailover });
        const error = await caught(() => invoke(routed, method));
        expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
        expect(error).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: "managed_spend_velocity", status: 429, retry: "retry-after", retryAfterMs: 2000 });
        expect((error as Error).message).toMatch(/retry later/i);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fallback.generate).not.toHaveBeenCalled();
        expect(onFailover).not.toHaveBeenCalled();
      });
    }
  }
});

const CREDIT_CASES = [
  { name: "both exact fields", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" }, calls: 1 },
  { name: "missing source", metadata: { remedy_hint: "retry" }, calls: 1 },
  { name: "missing remedy", metadata: { limit_source: "agentcc_in_flight" }, calls: 1 },
  { name: "ordinary insufficient balance", metadata: { limit_source: "agentcc_credits", remedy_hint: "retry" }, calls: 1 },
  { name: "wrong remedy", metadata: { limit_source: "agentcc_in_flight", remedy_hint: "add_credits" }, calls: 1 }
] as const;
describe("r6 in-flight metadata alone never permits a resend", () => {
  for (const method of METHODS) it.each(CREDIT_CASES)(`${method}: $name`, async ({ metadata, calls }) => {
    const fetch = transport(() => refusal(402, "managed_credits_insufficient", metadata, { "retry-after": "2" }));
    const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
    const onRetry = vi.fn();
    const fallback = backup();
    const routed = resolveRoutedProvider(build(fetch, { maxRetries: 3, sleep, onRetry }), [fallback]);
    const error = await caught(() => invoke(routed, method));
    expect(error).toMatchObject({ gatewayCode: "managed_credits_insufficient", retry: "conditional-in-flight", replaySafe: false });
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(sleep).not.toHaveBeenCalled();
    expect(onRetry).not.toHaveBeenCalled();
    expect(fallback.generate).not.toHaveBeenCalled();
  });
});
