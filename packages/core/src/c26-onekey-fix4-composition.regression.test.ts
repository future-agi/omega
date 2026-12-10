import { afterEach, describe, expect, it, vi } from "vitest";
import { modelRouter } from "./framework.js";
import { createProviderFromModel, withModelProviderOperationDeadline } from "./models.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { createRetryingModelProvider, type ModelRetryOptions } from "./model-retry.js";
import { isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Synthetic values only. No real network: every transport is injected.
const KEY = ["sk", "agentcc", "fix4-public-fixture"].join("-");
const ROOT = "https://fix4.example.invalid/v1";
const PATHS = ["generate", "buffered", "live", "nonstream"] as const;
type Path = (typeof PATHS)[number];
const SHAPES = ["deadline-inside-inner", "deadline-around-inner", "device-failover"] as const;
type Shape = (typeof SHAPES)[number];
const request = (): ModelRequest => ({ agent: { name: "fix4", instructions: "", model: "fix4" },
  messages: [{ role: "user", content: "hello" }], modalities: ["text"], tools: [], maxOutputTokens: 16 });
function provider(fetch: typeof globalThis.fetch, direct = false, implicit = false, retry: false | ModelRetryOptions = false): ModelProvider {
  return createProviderFromModel(direct || implicit ? "openai:gpt-4o-mini" : "futureagi:openai/gpt-4o-mini", {
    env: direct ? { OPENAI_API_KEY: ["public", "direct", "fixture"].join("-") }
      : { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT },
    ...(implicit ? { oneKey: true } : {}), fetch, retry, timeoutMs: 0
  });
}
function generatedOnly(inner: ModelProvider): ModelProvider {
  return { id: inner.id, supports: inner.supports,
    ...(inner.billingSource !== undefined ? { billingSource: inner.billingSource } : {}),
    generate: (input) => inner.generate(input) };
}
function backup(id: string) {
  return { id, supports: ["text"] as const, billing: "paid" as const,
    generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "backup" }) };
}
function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((done) => { resolve = done; }), resolve: () => resolve() };
}
async function caught(work: () => Promise<unknown>): Promise<unknown> {
  try { await work(); return undefined; } catch (error) { return error; }
}
async function invoke(inner: ModelProvider, path: Path, input = request(), events: ModelStreamEvent[] = []): Promise<void> {
  if (path === "generate") { await inner.generate(input); return; }
  for await (const event of inner.stream!(input)) events.push(event);
}
function hooks() {
  return { maxRetries: 1, baseDelayMs: 0, maxDelayMs: 0,
    sleep: vi.fn<(ms: number) => Promise<void>>().mockResolvedValue(undefined),
    isTransient: vi.fn(() => true), isAdditionalReplaySafe: vi.fn(() => true),
    onRetry: vi.fn<NonNullable<ModelRetryOptions["onRetry"]>>() } satisfies ModelRetryOptions;
}
function compose(leaf: ModelProvider, shape: Shape, path: Path, fallbackOnError: boolean) {
  const paid = backup("paid-backup");
  const outerPaid = backup("outer-paid-backup");
  const hard = vi.fn(() => true);
  const projected = path === "nonstream" ? generatedOnly(leaf) : leaf;
  const inner = shape === "deadline-inside-inner"
    ? modelRouter({ id: "inner", providers: [withModelProviderOperationDeadline(projected, 10)], fallbackOnError, streamLive: path === "live" })
    : shape === "deadline-around-inner"
      ? withModelProviderOperationDeadline(modelRouter({ id: "inner", providers: [projected], fallbackOnError, streamLive: path === "live" }), 10)
      : createProviderFailover({ providers: [withModelProviderOperationDeadline(projected, 10), paid], isHardFailure: hard });
  return { paid, outerPaid, hard, outer: modelRouter({ id: "outer", providers: [inner, shape === "device-failover" ? outerPaid : paid], fallbackOnError, streamLive: path === "live" }) };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4 physical attempt terminality crosses supported composition boundaries", () => {
  for (const shape of SHAPES) for (const path of PATHS) for (const phase of ["preheaders", "body", "error-body"] as const) {
    for (const dispatch of ["true", undefined]) for (const fallbackOnError of [true, false]) {
      it(`${shape}/${path}/${phase}/${dispatch ?? "unknown"}/fallback=${fallbackOnError}: no next send or outer retry`, async () => {
        vi.useFakeTimers();
        const entered = deferred();
        let body: ReadableStreamDefaultController<Uint8Array> | undefined;
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
          entered.resolve();
          if (phase === "preheaders") return new Promise<Response>((_resolve, reject) => {
            if (init?.signal?.aborted === true) reject(init.signal.reason);
            else init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
          });
          return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), {
            status: phase === "error-body" ? 503 : 200,
            headers: { ...(dispatch === undefined ? {} : { "x-agentcc-dispatched": dispatch }), "x-agentcc-request-id": "chat-fixture" }
          });
        });
        const tree = compose(provider(fetch), shape, path, fallbackOnError);
        const retry = hooks();
        const events: ModelStreamEvent[] = [];
        const pending = caught(() => invoke(createRetryingModelProvider(tree.outer, retry), path, request(), events));
        await entered.promise;
        await vi.advanceTimersByTimeAsync(11);
        const error = await pending;
        try { body?.error(new Error("fixture cleanup")); } catch { /* already closed */ }
        expect(error).toBeDefined();
        expect(isOneKeyReplayForbidden(error)).toBe(true);
        expect(modelRequestDispatchState(error, true)).toBe(phase === "preheaders" || dispatch === undefined ? "unknown" : true);
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(tree.paid.generate).not.toHaveBeenCalled();
        expect(tree.outerPaid.generate).not.toHaveBeenCalled();
        expect(tree.hard).not.toHaveBeenCalled();
        expect(retry.isAdditionalReplaySafe).not.toHaveBeenCalled();
        expect(retry.isTransient).not.toHaveBeenCalled();
        expect(retry.onRetry).not.toHaveBeenCalled();
        expect(events.some((event) => event.kind === "model.stream.retracted")).toBe(false);
      });
    }
  }

  // Direct vendor timeouts are not gateway authority, even when headers look like gateway headers.
  for (const shape of SHAPES) for (const path of PATHS) for (const phase of ["preheaders", "error-body"] as const) {
    it(`${shape}/${path}/${phase}: direct-vendor deadline still falls back`, async () => {
      vi.useFakeTimers();
      const entered = deferred();
      let body: ReadableStreamDefaultController<Uint8Array> | undefined;
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
        entered.resolve();
        if (phase === "preheaders") return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
        return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), { status: 503, headers: { "x-agentcc-dispatched": "true" } });
      });
      const tree = compose(provider(fetch, true), shape, path, true);
      const pending = caught(() => invoke(tree.outer, path));
      await entered.promise; await vi.advanceTimersByTimeAsync(11);
      expect(await pending).toBeUndefined();
      try { body?.error(new Error("fixture cleanup")); } catch { /* already closed */ }
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(tree.paid.generate).toHaveBeenCalledTimes(1);
      expect(tree.outerPaid.generate).not.toHaveBeenCalled();
    });
  }

  for (const path of PATHS) it(`${path}: catalogue success cannot veto false chat fallback or supply chat identity`, async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      if (String(input).endsWith("/models")) return new Response(JSON.stringify({ data: [{ id: "openai/gpt-4o-mini" }] }), {
        headers: { "x-agentcc-request-id": "catalogue-not-chat" }
      });
      return new Response(JSON.stringify({ error: { message: "fixture unavailable" } }), { status: 503,
        headers: { "x-agentcc-dispatched": "false", "x-agentcc-request-id": "chat-false" } });
    });
    const leaf = provider(fetch, false, true);
    const paid = backup("catalogue-backup");
    const router = modelRouter({ providers: [path === "nonstream" ? generatedOnly(leaf) : leaf, paid], streamLive: path === "live" });
    expect(await caught(() => invoke(router, path))).toBeUndefined();
    expect(paid.generate).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
    const error = await caught(() => withModelProviderOperationDeadline(leaf, 1000).generate(request()));
    expect(isOneKeyReplayForbidden(error)).toBe(false);
    expect(oneKeyGatewayEvidenceOf(error)?.requestId).toBe("chat-false");
  });

  it("deadline during catalogue only does not invent a physical chat attempt", async () => {
    vi.useFakeTimers();
    const entered = deferred();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      entered.resolve();
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
    });
    const paid = backup("catalogue-only-backup");
    const router = modelRouter({ providers: [withModelProviderOperationDeadline(provider(fetch, false, true), 10), paid] });
    const pending = caught(() => router.generate(request()));
    await entered.promise; await vi.advanceTimersByTimeAsync(11);
    expect(await pending).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(paid.generate).toHaveBeenCalledTimes(1);
  });

  it("new send after a false in-flight refusal owns unknown, never the first response's free identity", async () => {
    vi.useFakeTimers();
    const entered = deferred();
    let count = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      if (++count === 1) return new Response(JSON.stringify({ error: { code: "managed_credits_insufficient", message: "fixture",
        metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" } } }), { status: 402,
        headers: { "x-agentcc-dispatched": "false", "x-agentcc-request-id": "first-free", "retry-after": "0" } });
      entered.resolve();
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
    });
    const retry = hooks();
    const tree = compose(provider(fetch, false, false, retry), "deadline-around-inner", "generate", true);
    const pending = caught(() => tree.outer.generate(request()));
    await entered.promise; await vi.advanceTimersByTimeAsync(11);
    const error = await pending;
    expect(isOneKeyReplayForbidden(error)).toBe(true);
    expect(modelRequestDispatchState(error, true)).toBe("unknown");
    expect(oneKeyGatewayEvidenceOf(error)?.requestId).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(tree.paid.generate).not.toHaveBeenCalled();
  });
});
