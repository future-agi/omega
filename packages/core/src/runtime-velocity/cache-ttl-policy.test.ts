import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "../types.js";
import {
  cacheRatesOf,
  keepCacheAliveForTools,
  type PromptCacheKeepAliveOptions,
} from "./cache-economics.js";
import {
  CACHE_KEEP_ALIVE_MAX_BEATS,
  chooseCacheWriteTtl,
  keepAliveBeatLimit,
  startCacheKeepAlive,
} from "./cache-ttl-policy.js";

const MINUTE = 60_000;

describe("chooseCacheWriteTtl", () => {
  it.each([
    [undefined, "5m"],
    [30_000, "5m"],
    [5 * MINUTE, "1h"],
    [59 * MINUTE, "1h"],
    // Neither entry lives that long, so the cheaper write is lost as well.
    [60 * MINUTE, "5m"],
  ])("a usual gap of %s ms takes %s", (expectedIdleMs, ttl) => {
    expect(chooseCacheWriteTtl(expectedIdleMs === undefined ? {} : { expectedIdleMs })).toBe(ttl);
  });
});

describe("keepAliveBeatLimit", () => {
  it("allows as many reads as one write costs, and no more than the cap", () => {
    expect(keepAliveBeatLimit({ read: 1, write: 4 })).toBe(3);
    expect(keepAliveBeatLimit({ read: 0.2, write: 5 })).toBe(CACHE_KEEP_ALIVE_MAX_BEATS);
    expect(keepAliveBeatLimit({ read: 1, write: 1 })).toBe(0);
    expect(keepAliveBeatLimit()).toBe(CACHE_KEEP_ALIVE_MAX_BEATS);
  });
});

describe("startCacheKeepAlive", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const start = (
    refresh: (signal: AbortSignal) => Promise<boolean>,
    more: { readonly signal?: AbortSignal; readonly maxBeats?: number } = {},
  ) => startCacheKeepAlive({ lastRequestStartedAtMs: Date.now(), refresh, ...more });

  it("reads 270 seconds after the last start, again and again, until it is stopped", async () => {
    const refresh = vi.fn(async () => true);
    const keepAlive = start(refresh);
    await vi.advanceTimersByTimeAsync(269_999);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(540_000);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(await keepAlive.stop()).toBe(3);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("counts from the start of the request, which the model's own writing time is part of", async () => {
    const refresh = vi.fn(async () => true);
    startCacheKeepAlive({ lastRequestStartedAtMs: Date.now() - 200_000, refresh });
    await vi.advanceTimersByTimeAsync(70_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("does not read an entry that has already ended", async () => {
    const refresh = vi.fn(async () => true);
    startCacheKeepAlive({ lastRequestStartedAtMs: Date.now() - 301_000, refresh });
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    ["a route that cannot", async () => false],
    ["an error", () => Promise.reject(new Error("offline"))],
  ])("ends quietly after %s", async (_name, answer) => {
    const refresh = vi.fn(answer);
    const keepAlive = start(refresh);
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await keepAlive.stop()).toBe(0);
  });

  it("stops at its limit and at the run's signal", async () => {
    const limited = vi.fn(async () => true);
    start(limited, { maxBeats: 2 });
    const cancelled = vi.fn(async () => true);
    const run = new AbortController();
    start(cancelled, { signal: run.signal });
    await vi.advanceTimersByTimeAsync(300_000);
    run.abort();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(limited).toHaveBeenCalledTimes(2);
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("cancels a read that is still running when it is stopped", async () => {
    let seen: AbortSignal | undefined;
    const keepAlive = start(
      (signal) =>
        new Promise((resolve) => {
          seen = signal;
          signal.addEventListener("abort", () => resolve(false));
        }),
    );
    await vi.advanceTimersByTimeAsync(270_000);
    expect(await keepAlive.stop()).toBe(0);
    expect(seen?.aborted).toBe(true);
  });
});

const priced = "anthropic:claude-haiku-4-5";

describe("no caller can lift the limits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const hour = 3_600_000;
  const readsOf = async (option: PromptCacheKeepAliveOptions, id = "unpriced") => {
    const refreshPromptCache = vi.fn(async () => ({ cacheReadInputTokens: 1 }));
    const provider = { id, supports: ["text"], cacheWriteTtl: "5m", refreshPromptCache };
    const keepAlive = keepCacheAliveForTools({
      option,
      provider: provider as unknown as ModelProvider,
      sent: { request: {} as ModelRequest, startedAtMs: Date.now() },
      isHardBudgeted: false,
      signal: undefined,
      onUsage: () => {},
    });
    await vi.advanceTimersByTimeAsync(3 * hour);
    await keepAlive?.stop();
    return refreshPromptCache.mock.calls.length;
  };

  it.each([
    [Number.POSITIVE_INFINITY, 12],
    [Number.NaN, 12],
    [9_999, 12],
    [999_999, 12],
    [undefined, 12],
    ["99" as unknown as number, 12],
    [2.9, 2],
    [2, 2],
    [0, 0],
    [-1, 0],
    [Number.NEGATIVE_INFINITY, 0],
  ])("maxBeats %s gives %i reads", async (maxBeats, reads) => {
    expect(await readsOf({ maxBeats } as PromptCacheKeepAliveOptions)).toBe(reads);
    const refresh = vi.fn(async () => true);
    startCacheKeepAlive({ lastRequestStartedAtMs: Date.now(), refresh, maxBeats: maxBeats! });
    await vi.advanceTimersByTimeAsync(3 * hour);
    expect(refresh).toHaveBeenCalledTimes(reads);
  });

  it("stays under the limit that the price sets", async () => {
    // Priced so that a write costs fewer than 12 reads.
    const limit = keepAliveBeatLimit(cacheRatesOf({ id: priced } as ModelProvider));
    expect(limit).toBeGreaterThan(0);
    expect(limit).toBeLessThan(CACHE_KEEP_ALIVE_MAX_BEATS);
    for (const maxBeats of [Number.POSITIVE_INFINITY, Number.NaN, 9_999, 12])
      expect(await readsOf({ maxBeats }, priced)).toBe(limit);
    expect(await readsOf({ maxBeats: 1 }, priced)).toBe(1);
  });

  it.each([Number.POSITIVE_INFINITY, Number.NaN, Number.NEGATIVE_INFINITY, -5, 0, 1e12])(
    "an interval of %s ms is the usual one",
    async (intervalMs) => {
      const refresh = vi.fn(async () => true);
      const keepAlive = startCacheKeepAlive({
        lastRequestStartedAtMs: Date.now(),
        refresh,
        intervalMs,
      });
      await vi.advanceTimersByTimeAsync(269_999);
      expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(refresh).toHaveBeenCalledTimes(1);
      await keepAlive.stop();
    },
  );
});
