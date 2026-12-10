import { describe, expect, it, vi } from "vitest";
import { createRetryingModelProvider, isModelTransportFinal, resolveModelTransportRetryPolicy, type ModelRetryOptions } from "./model-retry.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

const request = { agent: {}, messages: [], tools: [], modalities: ["text"] } as unknown as ModelRequest;
const failure = () => Object.assign(new Error("transient"), { status: 429, replaySafe: true, retryAfterMs: 1000 });
// Structural extension keeps the RED suite runnable/typecheckable against the old public type.
const budget = (totalRetryBudgetMs: number, options: ModelRetryOptions = {}): ModelRetryOptions => ({ ...options, totalRetryBudgetMs } as ModelRetryOptions);
const provider = (generate: ModelProvider["generate"]): ModelProvider => ({ id: "fixture", supports: ["text"], generate });

describe("transport total wait budget", () => {
  const fetchFailure = (code: string) => new TypeError("fetch failed", { cause: { code } });

  it.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ENETDOWN"])(
    "does not replay an unproven connection failure (%s)", async (code) => {
      const err = fetchFailure(code);
      const fetch = vi.fn().mockRejectedValue(err);
      const sleep = vi.fn(async () => {});
      await expect(createRetryingModelProvider(provider(fetch), budget(500, { sleep })).generate(request)).rejects.toBe(err);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    });

  it.each(["ECONNRESET", "ETIMEDOUT", "EPIPE"])("does not resend ambiguous fetch failure %s", async (code) => {
    const err = fetchFailure(code);
    const fetch = vi.fn().mockRejectedValue(err);
    const sleep = vi.fn(async () => {});
    await expect(createRetryingModelProvider(provider(fetch), budget(500, { sleep })).generate(request)).rejects.toBe(err);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it.each([
    ["socket hang up", new Error("socket hang up", { cause: { code: "ENOTFOUND" } })],
    ["response headers without status", Object.assign(new Error("failed", { cause: { code: "ENOTFOUND" } }), { response: { headers: new Headers() } })],
    ["mixed aggregate", new AggregateError([fetchFailure("ECONNREFUSED"), fetchFailure("ECONNRESET")])],
    ["timeout", Object.assign(new Error("timeout", { cause: fetchFailure("ENOTFOUND") }), { name: "TimeoutError" })],
    ["HTTP response", Object.assign(new Error("failed", { cause: fetchFailure("ENOTFOUND") }), { status: 502 })],
    ["explicit veto", Object.assign(fetchFailure("ENOTFOUND"), { replaySafe: false })],
    ["inherited code", new TypeError("fetch failed", { cause: Object.create({ code: "ENOTFOUND" }) })],
  ] as const)("does not treat %s as a connection-establishment failure", async (_label, err) => {
    const fetch = vi.fn().mockRejectedValue(err);
    await expect(createRetryingModelProvider(provider(fetch), budget(500, { sleep: async () => {} })).generate(request)).rejects.toBe(err);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not replay a refused connection after visible stream text", async () => {
    const err = fetchFailure("ECONNREFUSED");
    const stream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.delta", content: "seen" };
      throw err;
    });
    const p = createRetryingModelProvider({ ...provider(vi.fn()), stream }, budget(500, { sleep: async () => {} }));
    const seen: ModelStreamEvent[] = [];
    await expect((async () => { for await (const event of p.stream!(request)) seen.push(event); })()).rejects.toBe(err);
    expect(seen).toEqual([{ kind: "model.stream.delta", content: "seen" }]);
    expect(stream).toHaveBeenCalledTimes(1);
  });

  it("stops explicitly permitted connection retries at the cumulative wait limit", async () => {
    const err = Object.assign(new Error("connection refused"), { code: "ECONNREFUSED", replaySafe: true });
    const fetch = vi.fn().mockRejectedValue(err);
    const sleep = vi.fn(async (_ms: number) => {});
    await expect(createRetryingModelProvider(provider(fetch), budget(1500, { sleep })).generate(request)).rejects.toBe(err);
    expect(sleep.mock.calls).toEqual([[500], [1000]]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("recovers after 56 refusals with full jitter and Retry-After floors", async () => {
    const waits: number[] = [];
    const generate = vi.fn().mockRejectedValue(failure());
    generate.mockImplementation(async () => { if (generate.mock.calls.length <= 56) throw failure(); return { content: "ok" }; });
    const p = createRetryingModelProvider(provider(generate), budget(600000, {
      jitter: "full", random: () => 0.5, sleep: async (ms) => { waits.push(ms); }
    }));
    await expect(p.generate(request)).resolves.toEqual({ content: "ok" });
    expect(generate).toHaveBeenCalledTimes(57);
    expect(waits.slice(0, 6)).toEqual([1000, 1000, 1000, 2000, 4000, 4000]);
    expect(waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(600000);
  });

  it("stops before a wait exceeds the remaining budget without shortening Retry-After", async () => {
    const err = failure();
    const generate = vi.fn(async () => { throw err; });
    const waits: number[] = [];
    const p = createRetryingModelProvider(provider(generate), budget(2500, { sleep: async (ms) => { waits.push(ms); } }));
    await expect(p.generate(request)).rejects.toBe(err);
    expect(waits).toEqual([1000, 1000]);
    expect(generate).toHaveBeenCalledTimes(3);
    expect(isModelTransportFinal(err)).toBe(true);
  });

  it.each([0, 1])("bounds zero-delay configurations with a positive minimum wait (random=%s)", async (sample) => {
    const generate = vi.fn(async () => { throw { status: 502, replaySafe: true, retryAfterMs: 0 }; });
    const waits: number[] = [];
    const p = createRetryingModelProvider(provider(generate), budget(5, {
      baseDelayMs: 0, jitter: "full", random: () => sample,
      sleep: async (ms) => { waits.push(ms); }
    }));
    await expect(p.generate(request)).rejects.toMatchObject({ status: 502 });
    expect(waits).toEqual([1, 1, 1, 1, 1]);
    expect(generate).toHaveBeenCalledTimes(6);
  });

  it("retains explicit retry-count limits and core's default three retries", async () => {
    for (const [options, count] of [[{}, 4], [budget(600000, { maxRetries: 1 }), 2], [budget(0), 1]] as const) {
      const generate = vi.fn(async () => { throw failure(); });
      await expect(createRetryingModelProvider(provider(generate), { ...options, sleep: async () => {} }).generate(request)).rejects.toThrow();
      expect(generate).toHaveBeenCalledTimes(count);
    }
  });

  it("normalizes only own finite budgets including nonenumerable options", async () => {
    for (const value of [undefined, NaN, Infinity]) {
      expect(resolveModelTransportRetryPolicy(budget(value as number))).not.toHaveProperty("totalRetryBudgetMs");
    }
    expect(resolveModelTransportRetryPolicy(Object.create({ totalRetryBudgetMs: 600000 }))).not.toHaveProperty("totalRetryBudgetMs");
    const options = Object.defineProperty({}, "totalRetryBudgetMs", { value: 2500 });
    expect(resolveModelTransportRetryPolicy(options)).toMatchObject({ totalRetryBudgetMs: 2500 });
    const generate = vi.fn(async () => { throw failure(); });
    await expect(createRetryingModelProvider(provider(generate), Object.defineProperty({ sleep: async () => {} }, "totalRetryBudgetMs", { value: 2500 })).generate(request)).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(3);
  });

  it.each([400, 401, 403, 404, 422])("never retries status %s", async (status) => {
    const generate = vi.fn(async () => { throw { status, replaySafe: true }; });
    const sleep = vi.fn(async () => {});
    await expect(createRetryingModelProvider(provider(generate), budget(600000, { sleep })).generate(request)).rejects.toMatchObject({ status });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("fails fast above the per-wait Retry-After cap", async () => {
    const generate = vi.fn(async () => { throw { ...failure(), status: 429, replaySafe: true, retryAfterMs: 60001 }; });
    const sleep = vi.fn(async () => {});
    await expect(createRetryingModelProvider(provider(generate), budget(600000, { sleep })).generate(request)).rejects.toMatchObject({ status: 429 });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("aborts promptly during a budgeted wait", async () => {
    const controller = new AbortController();
    const generate = vi.fn(async () => { throw failure(); });
    const sleep = vi.fn(() => new Promise<void>(() => {}));
    const pending = createRetryingModelProvider(provider(generate), budget(600000, { sleep })).generate({ ...request, signal: controller.signal });
    await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("does not multiply nested wrapper budgets", async () => {
    const generate = vi.fn(async () => { throw failure(); });
    const sleep = vi.fn(async () => {});
    const inner = createRetryingModelProvider(provider(generate), budget(600000, { sleep }));
    const outer = createRetryingModelProvider(inner, budget(2500, { sleep }));
    await expect(outer.generate(request)).rejects.toThrow();
    expect(generate).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("stream budget retries only before observable chunks (visible=%s)", async (visible) => {
    let calls = 0;
    const p = createRetryingModelProvider({ ...provider(async () => ({ content: "unused" })),
      async *stream(): AsyncIterable<ModelStreamEvent> {
        calls++;
        if (visible) yield { kind: "model.stream.delta", content: "seen" };
        if (calls <= 5) throw failure();
        yield { kind: "model.stream.completed", response: { content: "ok" } };
      }
    }, budget(600000, { sleep: async () => {} }));
    const consume = async () => { for await (const _event of p.stream!(request)) { /* consume */ } };
    if (visible) await expect(consume()).rejects.toThrow();
    else await expect(consume()).resolves.toBeUndefined();
    expect(calls).toBe(visible ? 1 : 6);
  });
});
