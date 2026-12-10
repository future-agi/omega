import { describe, expect, it, vi } from "vitest";
import { createModelRateLimiter, withModelRateLimit } from "./model-rate-limiter.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { unknownModelCapabilitySet } from "./model-registry/capabilities.js";
import { OMEGA_MODEL_PROVIDER_SPEND_BINDING, type ModelProvider, type ModelRequest } from "./types.js";

const request: ModelRequest = {
  agent: { id: "limited", name: "Limited", model: "limited", instructions: "Answer." },
  messages: [], tools: [], modalities: ["text"]
};
const response = { content: "ok" };
const firstChunk = { kind: "model.stream.delta", content: "first" } as const;
const secondChunk = { kind: "model.stream.delta", content: "second" } as const;

// Drain bounded promise continuations only: no timers or wall-clock time in these tests.
async function flush(): Promise<void> {
  for (let i = 0; i < 32; i += 1) await Promise.resolve();
}

function manualClock() {
  let time = 0;
  const pending = new Set<{ at: number; finish: () => void }>();
  const sleep = vi.fn((ms: number, signal?: AbortSignal) => new Promise<void>((resolve) => {
    const timer = { at: time + ms, finish: () => {
      pending.delete(timer);
      signal?.removeEventListener("abort", timer.finish);
      resolve();
    } };
    pending.add(timer);
    signal?.addEventListener("abort", timer.finish, { once: true });
    if (signal?.aborted) timer.finish();
  }));
  return {
    now: () => time,
    sleep,
    pending: () => pending.size,
    set: (value: number) => { time = value; },
    async advance(ms: number) {
      time += ms;
      for (const timer of [...pending]) if (timer.at <= time) timer.finish();
      await flush();
    }
  };
}

function provider(generate: ModelProvider["generate"] = async () => response): ModelProvider {
  return { id: "limited", supports: ["text"], generate };
}

describe("createModelRateLimiter", () => {
  it("admits the initial burst then waits for a new token", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 2, burst: 3, ...clock });
    const admitted: number[] = [];
    const calls = [0, 1, 2, 3].map((i) => limiter.acquire().then(() => { admitted.push(i); }));
    await flush();
    expect(admitted).toEqual([0, 1, 2]);
    expect(clock.sleep.mock.calls[0]?.[0]).toBe(500);
    await clock.advance(499);
    expect(admitted).toEqual([0, 1, 2]);
    await clock.advance(1);
    await Promise.all(calls);
    expect(admitted).toEqual([0, 1, 2, 3]);
  });

  it("enforces the configured request rate over time with the default burst", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 2, ...clock });
    const times: number[] = [];
    const calls = Array.from({ length: 4 }, () => limiter.acquire().then(() => { times.push(clock.now()); }));
    await flush();
    expect(times).toEqual([0]);
    for (let i = 0; i < 3; i += 1) await clock.advance(500);
    await Promise.all(calls);
    expect(times).toEqual([0, 500, 1000, 1500]);
  });

  it("caps tokens accumulated during an idle period at the burst", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 2, burst: 2, ...clock });
    await limiter.acquire();
    await limiter.acquire();
    await clock.advance(10_000);
    const admitted: number[] = [];
    const calls = [0, 1, 2].map((i) => limiter.acquire().then(() => { admitted.push(i); }));
    await flush();
    expect(admitted).toEqual([0, 1]);
    await clock.advance(500);
    await Promise.all(calls);
    expect(admitted).toEqual([0, 1, 2]);
  });

  it("admits concurrent and later callers in FIFO order", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, ...clock });
    await limiter.acquire();
    const order: string[] = [];
    const a = limiter.acquire().then(() => { order.push("a"); });
    const b = limiter.acquire().then(() => { order.push("b"); });
    await flush();
    await clock.advance(999);
    const c = limiter.acquire().then(() => { order.push("c"); });
    await clock.advance(1);
    expect(order).toEqual(["a"]);
    await clock.advance(1000);
    expect(order).toEqual(["a", "b"]);
    await clock.advance(1000);
    await Promise.all([a, b, c]);
    expect(order).toEqual(["a", "b", "c"]);
  });

  it("rejects aborted head and queued callers with their reasons without refunding or spending tokens", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, ...clock });
    await limiter.acquire();
    const head = new AbortController();
    const queued = new AbortController();
    const headReason = { why: "head cancelled" };
    const queuedReason = "queued cancelled";
    const headRejected = expect(limiter.acquire(head.signal)).rejects.toBe(headReason);
    const queuedRejected = expect(limiter.acquire(queued.signal)).rejects.toBe(queuedReason);
    const admitted: number[] = [];
    const survivor = limiter.acquire().then(() => { admitted.push(clock.now()); });
    await flush();
    await clock.advance(250);
    head.abort(headReason);
    queued.abort(queuedReason);
    await Promise.all([headRejected, queuedRejected]);
    await flush();
    expect(admitted).toEqual([]);
    expect(clock.pending()).toBe(1);
    await clock.advance(749);
    expect(admitted).toEqual([]);
    await clock.advance(1);
    await survivor;
    expect(admitted).toEqual([1000]);
    expect(clock.pending()).toBe(0);
  });

  it("does not let a later caller overtake a live head when a queued caller aborts", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, ...clock });
    await limiter.acquire();
    const order: string[] = [];
    const head = limiter.acquire().then(() => { order.push("head"); });
    const cancelled = new AbortController();
    const rejected = expect(limiter.acquire(cancelled.signal)).rejects.toBe("cancelled");
    await flush();
    cancelled.abort("cancelled");
    await rejected;
    const late = limiter.acquire().then(() => { order.push("late"); });
    await flush();
    await clock.advance(1000);
    expect(order).toEqual(["head"]);
    await clock.advance(1000);
    await Promise.all([head, late]);
    expect(order).toEqual(["head", "late"]);
  });

  it("rejects pre-aborted and immediately aborted calls without consuming the initial token", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, ...clock });
    const pre = new AbortController();
    pre.abort(null);
    await expect(limiter.acquire(pre.signal)).rejects.toBeNull();
    const immediate = new AbortController();
    const rejected = expect(limiter.acquire(immediate.signal)).rejects.toBe(0);
    immediate.abort(0);
    await rejected;
    await limiter.acquire();
    expect(clock.sleep).not.toHaveBeenCalled();
  });

  it("cancels promptly even when injected sleep ignores its signal", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, now: clock.now, sleep: (ms) => clock.sleep(ms) });
    await limiter.acquire();
    const controller = new AbortController();
    const reason = new Error("stop waiting");
    const rejected = expect(limiter.acquire(controller.signal)).rejects.toBe(reason);
    await flush();
    controller.abort(reason);
    await rejected;
    let admitted = false;
    const next = limiter.acquire().then(() => { admitted = true; });
    await flush();
    expect(admitted).toBe(false);
    expect(clock.sleep).toHaveBeenCalledTimes(2);
    await clock.advance(1000);
    await next;
    expect(admitted).toBe(true);
  });

  it("propagates a sleep failure without poisoning subsequent acquisitions", async () => {
    const clock = manualClock();
    const failure = new Error("sleep failed");
    const sleep = vi.fn(clock.sleep).mockRejectedValueOnce(failure);
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, now: clock.now, sleep });
    await limiter.acquire();
    await expect(limiter.acquire()).rejects.toBe(failure);
    const next = limiter.acquire();
    await flush();
    await clock.advance(1000);
    await next;
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("supports fractional rates and fractional bucket capacity of at least one", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 0.5, burst: 1.5, ...clock });
    await limiter.acquire();
    const next = limiter.acquire();
    await flush();
    expect(clock.sleep.mock.calls[0]?.[0]).toBe(1000);
    await clock.advance(1000);
    await next;
    const third = limiter.acquire();
    await flush();
    expect(clock.sleep.mock.calls[1]?.[0]).toBe(2000);
    await clock.advance(2000);
    await third;
  });

  it("does not create extra tokens when the injected clock moves backwards", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 2, burst: 2, ...clock });
    await limiter.acquire();
    await clock.advance(500);
    await limiter.acquire();
    await limiter.acquire();
    clock.set(0);
    let admitted = false;
    const next = limiter.acquire().then(() => { admitted = true; });
    await flush();
    await clock.advance(500);
    expect(admitted).toBe(false);
    await clock.advance(500);
    await next;
    expect(admitted).toBe(true);
  });

  it("bounds sleeps for very small finite rates", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: Number.MIN_VALUE, ...clock });
    await limiter.acquire();
    const controller = new AbortController();
    const rejected = expect(limiter.acquire(controller.signal)).rejects.toBe("done");
    await flush();
    expect(clock.sleep.mock.calls[0]?.[0]).toBe(2_147_483_647);
    controller.abort("done");
    await rejected;
    expect(clock.pending()).toBe(0);
  });

  it.each([0, -1, NaN, Infinity, -Infinity])("rejects invalid requestsPerSecond %s", (requestsPerSecond) => {
    expect(() => createModelRateLimiter({ requestsPerSecond })).toThrow(/requestsPerSecond.*finite.*greater than 0/);
  });

  it.each([0, -1, NaN, Infinity, -Infinity])("rejects invalid burst %s", (burst) => {
    expect(() => createModelRateLimiter({ requestsPerSecond: 1, burst })).toThrow(/burst.*finite.*greater than 0/);
  });

  it("rejects a bucket too small to hold a single request", () => {
    expect(() => createModelRateLimiter({ requestsPerSecond: 1, burst: 0.5 })).toThrow(/burst.*at least 1/);
  });
});

describe("withModelRateLimit", () => {
  it("acquires before generate, forwards the request and preserves metadata and this", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, ...clock });
    await limiter.acquire();
    const inner: ModelProvider = {
      ...provider(), billing: "paid", billingSource: "caller", honorsMaxOutputTokens: true,
      capabilities: unknownModelCapabilitySet(),
      limits: { outputTokens: { value: 2048, source: "inferred" } },
      route: { providerId: "test", endpointId: "default", modelId: "limited" },
      hardBudget: { estimateInputTokens: () => 1 }, toolResultMedia: ["image"],
      smokeContract: { description: "deterministic test provider", expectedResponse: () => "ok" },
      [OMEGA_MODEL_PROVIDER_SPEND_BINDING]: { protocol: "omega-spend-budget/v1", ledgerId: "test", ledger: {} },
      generate: vi.fn(async function(this: ModelProvider, received: ModelRequest) {
        expect(this).toBe(inner);
        expect(received).toBe(request);
        return response;
      })
    };
    const wrapped = withModelRateLimit(inner, limiter);
    for (const key of ["id", "supports", "capabilities", "limits", "route", "billing", "billingSource", "honorsMaxOutputTokens", "hardBudget", "toolResultMedia", "smokeContract"] as const) {
      expect(wrapped[key]).toBe(inner[key]);
    }
    expect(wrapped[OMEGA_MODEL_PROVIDER_SPEND_BINDING]).toBe(inner[OMEGA_MODEL_PROVIDER_SPEND_BINDING]);
    expect(wrapped.stream).toBeUndefined();
    const result = wrapped.generate(request);
    await flush();
    expect(inner.generate).not.toHaveBeenCalled();
    await clock.advance(1000);
    await expect(result).resolves.toBe(response);
    expect(inner.generate).toHaveBeenCalledTimes(1);
  });

  it("acquires once before starting a stream and never between chunks", async () => {
    let release!: () => void;
    const permit = new Promise<void>((resolve) => { release = resolve; });
    const limiter = { acquire: vi.fn(() => permit) };
    const controller = new AbortController();
    const streamRequest = { ...request, signal: controller.signal };
    const inner: ModelProvider = { ...provider(), stream: vi.fn(function(this: ModelProvider, received: ModelRequest) {
      expect(this).toBe(inner);
      expect(received).toBe(streamRequest);
      return (async function* () { yield firstChunk; yield secondChunk; })();
    }) };
    const wrapped = withModelRateLimit(inner, limiter);
    const iterator = wrapped.stream!(streamRequest)[Symbol.asyncIterator]();
    expect(limiter.acquire).not.toHaveBeenCalled();
    const next = iterator.next();
    await flush();
    expect(inner.stream).not.toHaveBeenCalled();
    release();
    expect(await next).toEqual({ done: false, value: firstChunk });
    expect(await iterator.next()).toEqual({ done: false, value: secondChunk });
    expect((await iterator.next()).done).toBe(true);
    expect(limiter.acquire).toHaveBeenCalledTimes(1);
    expect(limiter.acquire).toHaveBeenCalledWith(controller.signal);
    expect(inner.stream).toHaveBeenCalledTimes(1);
    // Generate also forwards the caller's signal to the shared limiter.
    await wrapped.generate(streamRequest);
    expect(limiter.acquire).toHaveBeenLastCalledWith(controller.signal);
  });

  it("does not dispatch generate or stream if cancellation wins just after acquisition", async () => {
    const controller = new AbortController();
    const reason = { stop: true };
    const limiter = { acquire: vi.fn(async () => { controller.abort(reason); }) };
    const inner = { ...provider(vi.fn(async () => response)), stream: vi.fn(async function* () { yield firstChunk; }) };
    const wrapped = withModelRateLimit(inner, limiter);
    const cancelledRequest = { ...request, signal: controller.signal };
    await expect(wrapped.generate(cancelledRequest)).rejects.toBe(reason);
    await expect(wrapped.stream!(cancelledRequest)[Symbol.asyncIterator]().next()).rejects.toBe(reason);
    expect(inner.generate).not.toHaveBeenCalled();
    expect(inner.stream).not.toHaveBeenCalled();
  });

  it("charges failed physical requests without changing their error or refunding the token", async () => {
    const clock = manualClock();
    const limiter = createModelRateLimiter({ requestsPerSecond: 1, ...clock });
    const failure = new Error("provider failed");
    const generate = vi.fn(async () => response).mockRejectedValueOnce(failure);
    const wrapped = withModelRateLimit(provider(generate), limiter);
    await expect(wrapped.generate(request)).rejects.toBe(failure);
    const next = wrapped.generate(request);
    await flush();
    expect(generate).toHaveBeenCalledTimes(1);
    await clock.advance(1000);
    await expect(next).resolves.toBe(response);
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it("acquires once per physical generate attempt inside a retry wrapper", async () => {
    const order: string[] = [];
    let attempts = 0;
    const inner = provider(async () => {
      order.push("generate");
      if (++attempts === 1) throw { status: 503, replaySafe: true };
      return response;
    });
    const retrying = createRetryingModelProvider(inner, { maxRetries: 1, baseDelayMs: 0, sleep: async () => {} });
    const wrapped = withModelRateLimit(retrying, { acquire: async () => { order.push("acquire"); } });
    await expect(wrapped.generate(request)).resolves.toBe(response);
    expect(order).toEqual(["acquire", "generate", "acquire", "generate"]);
  });

  it("acquires once per physical stream attempt inside a retry wrapper", async () => {
    const order: string[] = [];
    let attempts = 0;
    const inner: ModelProvider = { ...provider(), async *stream() {
      order.push("stream");
      if (++attempts === 1) throw { status: 503, replaySafe: true };
      yield firstChunk;
      yield secondChunk;
    } };
    const retrying = createRetryingModelProvider(inner, { maxRetries: 1, baseDelayMs: 0, sleep: async () => {} });
    const wrapped = withModelRateLimit(retrying, { acquire: async () => { order.push("acquire"); } });
    const chunks = [];
    for await (const chunk of wrapped.stream!(request)) chunks.push(chunk);
    expect(chunks).toEqual([firstChunk, secondChunk]);
    expect(order).toEqual(["acquire", "stream", "acquire", "stream"]);
  });

  it("preserves a caller's generate override over an inherited composite map", async () => {
    const generate = vi.fn(async () => response);
    const composite = createRetryingModelProvider(provider(generate));
    const opaque = Object.create(composite) as ModelProvider;
    opaque.generate = vi.fn(async () => ({ content: "override" }));
    const limiter = { acquire: vi.fn(async () => {}) };
    await expect(withModelRateLimit(opaque, limiter).generate(request)).resolves.toEqual({ content: "override" });
    expect(opaque.generate).toHaveBeenCalledTimes(1);
    expect(generate).not.toHaveBeenCalled();
    expect(limiter.acquire).toHaveBeenCalledTimes(1);
  });

  it("allows two explicitly composed limiters without recursively remapping each other", async () => {
    const a = { acquire: vi.fn(async () => {}) };
    const b = { acquire: vi.fn(async () => {}) };
    const wrapped = withModelRateLimit(withModelRateLimit(provider(), a), b);
    await expect(wrapped.generate(request)).resolves.toBe(response);
    expect(a.acquire).toHaveBeenCalledTimes(1);
    expect(b.acquire).toHaveBeenCalledTimes(1);
  });
});
