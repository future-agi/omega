import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import * as gateway from "./one-key-gateway.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { resolveRoutedProvider } from "./harness-os/managed/agent-loop/executor.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic test literal; all requests use the injected transport, never a real credential or endpoint.
const KEY = "sk-agentcc-onekey-r6b-synthetic-fixture";
const ROOT = "https://onekey-r6b.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const METHODS = ["generate", "stream"] as const;
const MODES = ["device", "managed"] as const;
type Method = (typeof METHODS)[number];
type Mode = (typeof MODES)[number];
const WINDOW = { limit_source: "agentcc_spend_guard", remedy_hint: "retry", resets_at: null, scope: "org" };
const CAPS = ["request_exceeds_minute_cap", "request_exceeds_hour_cap", "new_org_daily_cap"] as const;
const TERMINAL: readonly { name: string; metadata?: Record<string, unknown> }[] = [
  { name: "metadata-free velocity" },
  ...CAPS.map((reason) => ({ name: reason, metadata: { reason } })),
  ...CAPS.map((reason) => ({ name: `${reason} overrides conflicting filled-window metadata`, metadata: { ...WINDOW, reason } }))
];
const request = (): ModelRequest => ({ agent: { name: "r6b", instructions: "", model: SPEC }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] });
function transport(status: number, code: string, metadata?: Record<string, unknown>) {
  return vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
    if (String(input) !== `${ROOT}/chat/completions`) throw new Error("Unexpected fixture URL: no catalogue or vendor dispatch allowed");
    return new Response(JSON.stringify({ error: {
      code, type: "rate_limit_error", message: "retry prose must not authorize replay or fallback",
      ...(metadata === undefined ? {} : { metadata })
    } }), { status, headers: { "content-type": "application/json", "retry-after": "2" } });
  });
}
function backup() {
  return { id: "r6b-user-listed-backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "fallback", toolCalls: [] }) };
}
function route(mode: Mode, primary: ModelProvider, fallback: ModelProvider, isHardFailure: (error: unknown) => boolean, onFailover: () => void) {
  return mode === "device"
    ? createProviderFailover({ providers: [primary, fallback], breaker: { failureThreshold: 1 }, isHardFailure, onFailover })
    : resolveRoutedProvider(primary, [fallback], { isHardFailure, onFailover });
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

// MAIN-RULING-ONEKEY-R6-C1-C2-r1: positive fixture corrections never authorize these terminal variants.
describe("r6b C2 velocity negatives survive a caller-supplied hard-failure hook", () => {
  for (const mode of MODES) for (const method of METHODS) {
    it.each(TERMINAL)(`${mode} ${method}: $name cannot retry or dispatch the listed backup`, async ({ metadata }) => {
      const fetch = transport(429, "managed_spend_velocity", metadata);
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const onRetry = vi.fn();
      const primary = core.createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry: { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep, onRetry } });
      const fallback = backup();
      const isHardFailure = vi.fn(() => true);
      const onFailover = vi.fn();
      const routed = route(mode, primary, fallback, isHardFailure, onFailover);
      const error = await caught(() => invoke(routed, method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ code: "ONE_KEY_GATEWAY_REFUSED", gatewayCode: "managed_spend_velocity", status: 429, retry: "no-retry", replaySafe: false });
      expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(isHardFailure).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
      expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    });
  }
});

describe("r6b C1 rejected chat key cannot switch credentials", () => {
  for (const mode of MODES) for (const method of METHODS) {
    it(`${mode} ${method}: invalid_api_key at its real 401 status vetoes a custom fallback hook`, async () => {
      const fetch = transport(401, "invalid_api_key", { reason: "unknown_api_key", remedy_hint: "retry" });
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const onRetry = vi.fn();
      const primary = core.createProviderFromModel(SPEC, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry: { maxRetries: 1, sleep, onRetry } });
      const fallback = backup();
      const isHardFailure = vi.fn(() => true);
      const onFailover = vi.fn();
      const routed = route(mode, primary, fallback, isHardFailure, onFailover);
      const error = await caught(() => invoke(routed, method));
      expect(error).toBeInstanceOf(gateway.OneKeyGatewayRefusalError);
      expect(error).toMatchObject({ code: "ONE_KEY_INVALID", gatewayCode: "invalid_api_key", status: 401, reason: "unknown_api_key", retry: "no-retry", replaySafe: false });
      expect(core.isOneKeyFailoverForbidden(error)).toBe(true);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
      expect(onRetry).not.toHaveBeenCalled();
      expect(fallback.generate).not.toHaveBeenCalled();
      expect(isHardFailure).not.toHaveBeenCalled();
      expect(onFailover).not.toHaveBeenCalled();
      expect((routed as ReturnType<typeof createProviderFailover>).breakerState(primary.id)).toMatchObject({ state: "closed", consecutiveFailures: 0 });
    });
  }
});
