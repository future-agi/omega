import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel } from "./models.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { isModelStreamInterruptedError } from "./model-stream-integrity.js";
import { isRefusedModelRequest, modelRequestDispatchState } from "./model-provider-http-error.js";
import { OneKeyGatewayRefusalError, resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { createSpendBudgetLedger, createSpendBudgetedModelProvider, type OmegaSpendAttemptSettlement } from "./spend-budget.js";
import type { ModelRetryOptions } from "./model-retry.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// Public synthetic fixture, not a credential. All I/O is injected; no endpoint is contacted.
const KEY = ["sk", "agentcc", "dev-money-public-test-fixture"].join("-");
const ROOT = "https://dev-money.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const DIRECT = "groq:openai/gpt-oss-120b";
const PRICE = { inputPerMillionUsd: 5, outputPerMillionUsd: 20 };
const METHODS = ["generate", "stream"] as const;
const ROUTES = ["gateway", "direct"] as const;
const HEADERS = ["true", undefined, "false", "garbage", "false, true"] as const;
type Method = (typeof METHODS)[number];
type Route = (typeof ROUTES)[number];
type Failure = "503" | "typed429" | "body-reset" | "invalid-body" | "missing-body" | "fetch-reset" | "eof" | "sse-error";
const request = (model = SPEC): ModelRequest => ({ agent: { name: "money", instructions: "", model }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"], maxOutputTokens: 16 });
const headers = (dispatch: string | undefined): Record<string, string> => dispatch === undefined ? {} : { "x-agentcc-dispatched": dispatch };
function refusal(status: number, dispatch: string | undefined, code?: string, metadata?: unknown): Response {
  return new Response(JSON.stringify({ error: { message: "fixture refusal", ...(code === undefined ? {} : { code }), ...(metadata === undefined ? {} : { metadata }) } }), { status, headers: headers(dispatch) });
}
function failure(kind: Failure, method: Method, dispatch: string | undefined, reason: unknown): Response {
  if (kind === "fetch-reset") throw reason;
  if (kind === "503") return refusal(503, dispatch);
  if (kind === "typed429") return refusal(429, dispatch, "rate_limit_exceeded");
  if (kind === "body-reset") return new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.error(reason); } }), { headers: headers(dispatch) });
  if (kind === "missing-body") return new Response(null, { headers: headers(dispatch) });
  if (kind === "eof") return new Response(": keepalive\n\n", { headers: headers(dispatch) });
  if (kind === "sse-error") return new Response('data: {"error":{"code":503,"message":"fixture refusal"}}\n\n', { headers: headers(dispatch) });
  return new Response(method === "generate" ? "{" : "data: {\n\n", { headers: headers(dispatch) });
}
function build(route: Route, fetch: typeof globalThis.fetch, retry: false | ModelRetryOptions, timeoutMs = 0): ModelProvider {
  return createProviderFromModel(route === "gateway" ? SPEC : DIRECT, {
    env: route === "gateway" ? { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT } : { GROQ_API_KEY: ["public", "synthetic", "direct", "fixture"].join("-") },
    fetch, retry, timeoutMs
  });
}
async function invoke(provider: ModelProvider, method: Method, input = request(provider.id)): Promise<void> {
  if (method === "generate") { await provider.generate(input); return; }
  for await (const _event of provider.stream!(input)) { /* consume */ }
}
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
function budget(provider: ModelProvider) {
  const settlements: OmegaSpendAttemptSettlement[] = [];
  const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 10, priceTable: { [provider.id]: PRICE } }, onSettle: (row) => { settlements.push(row); } });
  return { provider: createSpendBudgetedModelProvider(provider, ledger), ledger, settlements };
}
function expectSettlement(row: OmegaSpendAttemptSettlement | undefined, free: boolean, route: Route = "gateway"): void {
  expect(row).toBeDefined();
  expect(row!.outcome).toBe(free ? "not_dispatched" : route === "gateway" ? "outcome_unknown" : "failed");
  expect(row!.conservative).toBe(!free);
  if (free) {
    expect(row!.chargedSpend).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0, usd: 0 });
  } else {
    expect(row!.chargedSpend).toEqual(row!.reservation.reservedSpend);
    expect(row!.chargedSpend.totalTokens).toBeGreaterThan(0);
    expect(row!.chargedSpend.usd).toBeGreaterThan(0);
  }
}
const retryHooks: ModelRetryOptions = { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0, sleep: async () => {}, isTransient: () => true, isAdditionalReplaySafe: () => true };
afterEach(() => { resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); vi.restoreAllMocks(); });

describe("DEV money: gateway-only authority survives the complete provider lifecycle", () => {
  for (const route of ROUTES) for (const method of METHODS) for (const dispatch of HEADERS) {
    const failures: Failure[] = ["503", "typed429", "body-reset", "invalid-body", "missing-body", "fetch-reset", ...(method === "stream" ? ["eof", "sse-error"] as const : [])];
    for (const kind of failures) it(`${route} ${method} ${dispatch ?? "unknown"} ${kind}: retry, fallback and spend`, async () => {
      const reason = Object.freeze(Object.assign(new Error("fixture connection reset"), { code: "ECONNRESET" }));
      const permitted = route === "direct" || (dispatch === "false" && kind !== "fetch-reset");
      const free = route === "gateway"
        ? dispatch === "false" && kind !== "fetch-reset"
        : kind === "503" || kind === "typed429" || kind === "sse-error";
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => failure(kind, method, dispatch, reason));
      const retried = budget(build(route, fetch, retryHooks));
      const error = await caught(() => invoke(retried.provider, method));
      expect(error).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(permitted ? 2 : 1);
      expect(retried.settlements).toHaveLength(permitted ? 2 : 1);
      for (const row of retried.settlements) expectSettlement(row, free, route);
      if (route === "gateway" && !permitted) expect(modelRequestDispatchState(error, true)).toBe(dispatch === "true" && kind !== "fetch-reset" ? true : "unknown");
      if (route === "gateway" && kind === "typed429") {
        expect(error).toBeInstanceOf(OneKeyGatewayRefusalError);
        expect(error).toMatchObject({ retry: "backoff", gatewayCode: "rate_limit_exceeded" });
      }
      if (kind === "eof") expect(isModelStreamInterruptedError(error)).toBe(true);
      expect(Object.hasOwn(reason, "replaySafe")).toBe(false);
      const primary = budget(build(route, fetch, false));
      const backup = { id: "backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "fallback" }) };
      const hard = vi.fn(() => true);
      const routed = createProviderFailover({ providers: [primary.provider, backup], isHardFailure: hard });
      const fallbackError = await caught(() => invoke(routed, method));
      // Route B device failover stops after ANY yielded event, including gateway headers.
      // Provider retry has its own model-visible-output cutoff; do not conflate the two grants.
      const headerCutoff = route === "gateway" && method === "stream"
        && ["body-reset", "invalid-body", "missing-body", "eof", "sse-error"].includes(kind);
      const fallbackPermitted = permitted && !headerCutoff;
      expect(backup.generate).toHaveBeenCalledTimes(fallbackPermitted ? 1 : 0);
      expect(hard).toHaveBeenCalledTimes(fallbackPermitted ? 1 : 0);
      expect(fallbackError === undefined).toBe(fallbackPermitted);
      expectSettlement(primary.settlements[0], free, route);
    });
  }
});

describe("DEV money: default direct refusals remain zero and bounded", () => {
  for (const route of ROUTES) for (const method of METHODS) for (const dispatch of [undefined, "true", "false"] as const) {
    for (const status of [408, 409, 429, 502, 503, 504, 529]) it(`${route} ${method} ${dispatch ?? "unknown"} default ${status}`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(status, dispatch));
      const bounded = budget(build(route, fetch, { maxRetries: 1, baseDelayMs: 0, sleep: async () => {} }));
      const error = await caught(() => invoke(bounded.provider, method));
      expect(error).toBeDefined();
      const free = route === "direct" || dispatch === "false";
      const retryable = free && !(route === "gateway" && status === 409);
      expect(fetch).toHaveBeenCalledTimes(retryable ? 2 : 1);
      expect(bounded.settlements).toHaveLength(retryable ? 2 : 1);
      if (route === "gateway" && status === 409) expect(error).toMatchObject({ retry: "no-retry", replaySafe: false });
      for (const row of bounded.settlements) expectSettlement(row, free, route);
    });
  }
});

describe("DEV money: false is necessary, not sufficient, for resend", () => {
  for (const method of METHODS) for (const dispatch of ["true", undefined, "false"] as const) {
    it(`${method} ${dispatch ?? "unknown"}: terminal 402 never retries, false settles zero`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(402, dispatch, "managed_credits_exhausted"));
      const primary = budget(build("gateway", fetch, retryHooks));
      expect(await caught(() => invoke(primary.provider, method))).toMatchObject({ retry: "no-retry", replaySafe: false });
      expect(fetch).toHaveBeenCalledTimes(1);
      expectSettlement(primary.settlements[0], dispatch === "false");
    });
    it(`${method} ${dispatch ?? "unknown"}: body-only in-flight metadata grants no authority`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(402, dispatch, "managed_credits_insufficient", { limit_source: "agentcc_in_flight", remedy_hint: "retry" }));
      const sleep = vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined);
      const primary = budget(build("gateway", fetch, { ...retryHooks, sleep }));
      expect(await caught(() => invoke(primary.provider, method))).toMatchObject({ retry: "conditional-in-flight", replaySafe: false });
      expect(fetch).toHaveBeenCalledTimes(dispatch === "false" ? 2 : 1);
      expect(sleep).toHaveBeenCalledTimes(dispatch === "false" ? 1 : 0);
      expectSettlement(primary.settlements[0], dispatch === "false");
    });
  }
  for (const method of METHODS) for (const second of ["true", undefined, "false", "fetch-reset"] as const) {
    it(`${method}: resend replaces prior false evidence with ${second ?? "unknown"}`, async () => {
      let calls = 0;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
        if (++calls === 1) return refusal(402, "false", "managed_credits_insufficient", { limit_source: "agentcc_in_flight", remedy_hint: "retry" });
        if (second === "fetch-reset") throw Object.freeze(Object.assign(new Error("reset after resend"), { code: "ECONNRESET" }));
        return refusal(503, second);
      });
      const primary = budget(build("gateway", fetch, retryHooks));
      expect(await caught(() => invoke(primary.provider, method))).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(primary.settlements).toHaveLength(1);
      expectSettlement(primary.settlements[0], second === "false");
    });
  }
  for (const method of METHODS) for (const primitive of [false, true]) {
    it(`${method}: cancelled false wait preserves evidence without mutating ${primitive ? "primitive" : "frozen"} reason`, async () => {
      const controller = new AbortController();
      const reason = primitive ? "cancelled fixture" : Object.freeze(new Error("cancelled fixture"));
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => refusal(402, "false", "managed_credits_insufficient", { limit_source: "agentcc_in_flight", remedy_hint: "retry" }));
      const primary = budget(build("gateway", fetch, { ...retryHooks, sleep: async () => { controller.abort(reason); } }));
      expect(await caught(() => invoke(primary.provider, method, { ...request(), signal: controller.signal }))).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(1);
      expectSettlement(primary.settlements[0], true);
      if (!primitive) expect(Object.hasOwn(reason as object, "replaySafe")).toBe(false);
    });
  }
});

describe("DEV money: post-header deadline and snapshot isolation", () => {
  for (const route of ROUTES) for (const method of METHODS) for (const dispatch of ["true", undefined, "false"] as const) {
    it(`${route} ${method} ${dispatch ?? "unknown"}: deadline replaces body error but not evidence`, async () => {
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({ start() { /* held until the call's deadline */ } }), { headers: headers(dispatch) }));
      const primary = budget(build(route, fetch, false, 10));
      const error = await caught(() => invoke(primary.provider, method));
      expect(error).toBeDefined();
      expect(fetch).toHaveBeenCalledTimes(1);
      expectSettlement(primary.settlements[0], route === "gateway" && dispatch === "false", route);
      if (route === "gateway" && dispatch !== "false") expect(modelRequestDispatchState(error, true)).toBe(dispatch === "true" ? true : "unknown");
    });
  }
  for (const method of METHODS) it(`${method}: concurrent calls and a reused frozen reason never share evidence`, async () => {
    const reason = Object.freeze(Object.assign(new Error("same reset reason"), { code: "ECONNRESET" }));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      const dispatch = ++calls === 1 ? "true" : "false";
      return new Response(new ReadableStream<Uint8Array>({ async start(controller) { await held; controller.error(reason); } }), { headers: headers(dispatch) });
    });
    const primary = budget(build("gateway", fetch, false));
    const one = caught(() => invoke(primary.provider, method));
    const two = caught(() => invoke(primary.provider, method));
    release();
    const errors = await Promise.all([one, two]);
    expect(errors.every((error) => error !== undefined)).toBe(true);
    expect(primary.settlements.map((row) => row.outcome).sort()).toEqual(["not_dispatched", "outcome_unknown"]);
    expect(errors.map((error) => modelRequestDispatchState(error, true))).toEqual([true, false]);
    for (const row of primary.settlements) expectSettlement(row, row.outcome === "not_dispatched");
    expect(Object.hasOwn(reason, "replaySafe")).toBe(false);
    const direct = build("direct", (async () => { throw reason; }) as typeof globalThis.fetch, false);
    expect(await caught(() => invoke(direct, method))).toBe(reason);
  });
});

describe("Route B header-only settlement boundary", () => {
  for (const sample of [
    { name: "model output", chunk: { choices: [{ delta: { content: "partial" } }] }, visible: true },
    { name: "raw chunk", chunk: { choices: [] }, visible: false }
  ]) it(`false headers followed by ${sample.name} remain conservative`, async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(
      `data: ${JSON.stringify(sample.chunk)}\n\ndata: {\n\n`, { headers: headers("false") }
    ));
    const primary = budget(build("gateway", fetch, false));
    const kinds: string[] = [];
    const error = await caught(async () => {
      for await (const event of primary.provider.stream!(request())) kinds.push(event.kind);
    });
    expect(error).toBeDefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(modelRequestDispatchState(error, true)).toBe(false);
    expect(kinds).toContain("model.stream.started");
    expect(kinds).toContain("model.stream.raw");
    expect(kinds.includes("model.stream.delta")).toBe(sample.visible);
    expect(primary.settlements).toHaveLength(1);
    expectSettlement(primary.settlements[0], false);
  });
});

describe("DEV money: a vendor-prefix gateway cannot enter vendor-only recovery", () => {
  for (const method of METHODS) for (const dispatch of ["true", undefined, "false"] as const) it(`${method} ${dispatch ?? "unknown"}: Groq tool-choice refusal cannot bypass the veto`, async () => {
    let chats = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      if (String(url).endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "groq/openai/gpt-oss-120b" }] }));
      chats += 1;
      return new Response(JSON.stringify({ error: { message: "Tool choice is none, but model called a tool" } }), { status: 400, headers: headers(dispatch) });
    });
    const primary = createProviderFromModel(DIRECT, { env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT }, fetch, retry: false, timeoutMs: 0 });
    expect(await caught(() => invoke(primary, method, { ...request(DIRECT), toolChoice: "none" }))).toBeDefined();
    expect(chats).toBe(1);
  });
  it("a direct-vendor dispatch-looking header has no authority in the shared HTTP helper", async () => {
    const { modelProviderHttpError } = await import("./model-provider-http-error.js");
    for (const dispatch of ["true", "false", undefined]) {
      const error = await modelProviderHttpError(DIRECT, refusal(503, dispatch));
      expect(isRefusedModelRequest(error)).toBe(true);
      expect(Object.hasOwn(error, "replaySafe")).toBe(false);
    }
  });
});
