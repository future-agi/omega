import { afterEach, describe, expect, it, vi } from "vitest";
import { createProviderFromModel, withModelProviderOperationDeadline } from "./models.js";
import { modelRouter } from "./framework.js";
import { createProviderFailover } from "./harness-os/device/failover.js";
import { isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { modelRequestDispatchState } from "./model-provider-http-error.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const request = (): ModelRequest => ({ agent: { name: "state", instructions: "", model: "state" }, messages: [], tools: [], modalities: ["text"] });
function build(fetch: typeof globalThis.fetch) {
  return createProviderFromModel("futureagi:openai/gpt-4o-mini", { fetch, retry: false, timeoutMs: 0,
    env: { AGENTCC_API_KEY: ["sk", "agentcc", "fix4-state-public"].join("-"), AGENTCC_BASE_URL: "https://fix4-state.example.invalid/v1" } });
}
function backup() { return { id: "backup", supports: ["text"] as const, generate: vi.fn<ModelProvider["generate"]>().mockResolvedValue({ content: "backup" }) }; }
async function caught(work: () => Promise<unknown>): Promise<unknown> { try { await work(); return undefined; } catch (error) { return error; } }
function deferred() { let resolve!: () => void; return { promise: new Promise<void>((r) => { resolve = r; }), resolve: () => resolve() }; }
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); resetOneKeyCatalogueCacheForTests(); resetKnownSecretValuesSourcesForTests(); });

describe("FIX4 attempt state is immutable on outgoing errors and scoped to an invocation", () => {
  for (const fallbackOnError of [true, false]) it(`authoritative false headers release before a pending body; fallback=${fallbackOnError}`, async () => {
    vi.useFakeTimers();
    const entered = deferred();
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(new ReadableStream<Uint8Array>({
      start(value) { body = value; }, pull() { entered.resolve(); }
    }, { highWaterMark: 0 }), { status: 503,
      headers: { "x-agentcc-dispatched": "false", "x-agentcc-request-id": "false-pending" } }));
    const other = backup();
    const wrapped = withModelProviderOperationDeadline(build(fetch), 10);
    const router = modelRouter({ providers: [modelRouter({ providers: [wrapped], fallbackOnError }), other], fallbackOnError });
    const pending = caught(() => router.generate(request()));
    await entered.promise; await vi.advanceTimersByTimeAsync(11);
    const error = await pending;
    expect(isOneKeyReplayForbidden(error)).toBe(false);
    if (fallbackOnError) { expect(error).toBeUndefined(); expect(other.generate).toHaveBeenCalledTimes(1); }
    else { expect(error).toBeDefined(); expect(other.generate).not.toHaveBeenCalled(); }
    // Late body completion cannot turn a proven non-dispatch into dispatch uncertainty.
    try { body.enqueue(new TextEncoder().encode("{}")); body.close(); } catch { /* canceled */ }
    await Promise.resolve(); await Promise.resolve();
    expect(isOneKeyReplayForbidden(error)).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a complete false terminal refusal stays terminal while preserving false accounting evidence", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(JSON.stringify({ error: { code: "permission_denied", message: "fixture" } }), {
      status: 403, headers: { "x-agentcc-dispatched": "false" }
    }));
    const other = backup();
    const error = await caught(() => modelRouter({ providers: [build(fetch), other] }).generate(request()));
    expect(isOneKeyReplayForbidden(error)).toBe(true);
    expect(modelRequestDispatchState(error, true)).toBe(false);
    expect(other.generate).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("concurrent and subsequent invocations do not inherit another attempt's unknown state", async () => {
    vi.useFakeTimers();
    const entered = deferred();
    let count = 0;
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      if (++count === 1) {
        entered.resolve();
        return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true }));
      }
      return new Response(JSON.stringify({ error: { message: "fixture unavailable" } }), { status: 503, headers: { "x-agentcc-dispatched": "false" } });
    });
    const other = backup();
    const shared = createProviderFailover({ providers: [withModelProviderOperationDeadline(build(fetch), 10), other], isHardFailure: () => true });
    const first = caught(() => shared.generate(request()));
    await entered.promise;
    expect(await caught(() => shared.generate(request()))).toBeUndefined();
    expect(other.generate).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(11);
    expect(isOneKeyReplayForbidden(await first)).toBe(true);
    expect(await caught(() => shared.generate(request()))).toBeUndefined();
    expect(other.generate).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("false gateway fallback followed by direct deadline does not lend gateway identity to the direct attempt", async () => {
    vi.useFakeTimers();
    const directEntered = deferred();
    const falseFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => new Response(JSON.stringify({ error: { message: "fixture unavailable" } }), {
      status: 503, headers: { "x-agentcc-dispatched": "false", "x-agentcc-request-id": "previous-free" }
    }));
    const direct: ModelProvider = { id: "direct-pending", supports: ["text"], generate: (input) => {
      directEntered.resolve();
      return new Promise((_resolve, reject) => input.signal?.addEventListener("abort", () => reject(input.signal?.reason), { once: true }));
    } };
    const other = backup();
    const inner = modelRouter({ providers: [build(falseFetch), direct] });
    const outer = modelRouter({ providers: [withModelProviderOperationDeadline(inner, 10), other] });
    const pending = caught(() => outer.generate(request()));
    await directEntered.promise; await vi.advanceTimersByTimeAsync(11);
    expect(await pending).toBeUndefined();
    expect(other.generate).toHaveBeenCalledTimes(1);
    expect(falseFetch).toHaveBeenCalledTimes(1);
  });
});
