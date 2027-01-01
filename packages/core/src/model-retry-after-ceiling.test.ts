import { afterEach, describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import {
  createRetryingModelProvider,
  DEFAULT_MODEL_MAX_RETRY_AFTER_MS,
  MODEL_MAX_RETRY_AFTER_LIMIT_MS,
  resolveModelMaxRetryAfterMs,
  resolveModelTransportRetryPolicy,
  withModelMaxRetryAfterFromEnv,
  type ModelRetryOptions,
} from "./model-retry.js";
import type { ModelProvider, ModelRequest } from "./types.js";

/** The longest wait `setTimeout` keeps: past it the timer fires at once. */
const LONGEST_TIMER_MS = 2 ** 31 - 1;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

const request = (signal?: AbortSignal): ModelRequest =>
  ({
    agent: { id: "a", name: "a", instructions: "x", model: "m" },
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    ...(signal === undefined ? {} : { signal }),
  }) as never;

/** A provider that refuses `times` calls with a 429 that asks for `retryAfterMs`, then answers. */
function limited(retryAfterMs: number, times = 1) {
  const seen = { calls: 0 };
  const provider: ModelProvider = {
    id: "limited",
    supports: ["text"],
    generate: async () => {
      seen.calls += 1;
      if (seen.calls <= times) throw new ModelProviderHttpError("busy", 429, retryAfterMs);
      return { content: "ok" };
    },
  };
  return { provider, seen };
}

/** Options that send a 429 again and note each wait instead of waiting. */
function noting(options: ModelRetryOptions = {}) {
  const waits: number[] = [];
  return {
    waits,
    options: {
      jitter: "none" as const,
      isAdditionalReplaySafe: () => true,
      sleep: async (ms: number) => {
        waits.push(ms);
      },
      ...options,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("the ceiling for a Retry-After wait", () => {
  it("is a minute unless the caller sets one", async () => {
    const short = noting();
    const inside = limited(MINUTE_MS);
    await createRetryingModelProvider(inside.provider, short.options).generate(request());
    expect(short.waits).toEqual([MINUTE_MS]);

    const long = noting();
    const past = limited(MINUTE_MS + 1);
    await expect(
      createRetryingModelProvider(past.provider, long.options).generate(request()),
    ).rejects.toThrow("busy");
    expect(long.waits).toEqual([]);
    expect(past.seen.calls).toBe(1);
  });

  it("is the caller's when it is set, up and down", async () => {
    const raised = noting({ maxRetryAfterMs: 10 * MINUTE_MS });
    const five = limited(5 * MINUTE_MS);
    await createRetryingModelProvider(five.provider, raised.options).generate(request());
    expect(raised.waits).toEqual([5 * MINUTE_MS]);

    const lowered = noting({ maxRetryAfterMs: 1_000 });
    await expect(
      createRetryingModelProvider(limited(2_000).provider, lowered.options).generate(request()),
    ).rejects.toThrow("busy");
    expect(lowered.waits).toEqual([]);
  });

  it("never lets a wait through that a timer would cut to nothing", async () => {
    // Without a bound, 2^31 ms goes to setTimeout, which fires at once: the longest wait becomes a storm of resends.
    const { waits, options } = noting({ maxRetryAfterMs: Number.MAX_SAFE_INTEGER });
    const { provider, seen } = limited(LONGEST_TIMER_MS + 1);
    await expect(
      createRetryingModelProvider(provider, options).generate(request()),
    ).rejects.toThrow("busy");
    expect(waits).toEqual([]);
    expect(seen.calls).toBe(1);
  });

  it("holds the random part of a wait at the highest ceiling inside what a timer keeps", async () => {
    for (const rateLimitBackoff of [undefined, { totalMs: MINUTE_MS }]) {
      const { waits, options } = noting({
        maxRetryAfterMs: Number.MAX_SAFE_INTEGER,
        jitter: "full",
        random: () => 0.999_999,
        rateLimitBackoff,
      });
      const { provider } = limited(MODEL_MAX_RETRY_AFTER_LIMIT_MS);
      await createRetryingModelProvider(provider, options).generate(request());
      expect(waits).toHaveLength(1);
      expect(waits[0]).toBeGreaterThanOrEqual(MODEL_MAX_RETRY_AFTER_LIMIT_MS);
      expect(waits[0]).toBeLessThanOrEqual(LONGEST_TIMER_MS);
    }
  });

  it("stays with a provider that is wrapped again, until the new options set another", async () => {
    const outer = noting();
    const built = createRetryingModelProvider(limited(5 * MINUTE_MS).provider, {
      ...noting().options,
      maxRetryAfterMs: 10 * MINUTE_MS,
    });
    await createRetryingModelProvider(built, { ...outer.options, maxRetries: 2 }).generate(
      request(),
    );
    expect(outer.waits).toEqual([5 * MINUTE_MS]);

    const twice = noting();
    const again = createRetryingModelProvider(
      createRetryingModelProvider(
        createRetryingModelProvider(limited(5 * MINUTE_MS).provider, {
          maxRetryAfterMs: 10 * MINUTE_MS,
        }),
        { maxRetries: 2 },
      ),
      twice.options,
    );
    await again.generate(request());
    expect(twice.waits).toEqual([5 * MINUTE_MS]);

    const replaced = noting({ maxRetryAfterMs: 1_000 });
    const lower = createRetryingModelProvider(limited(5 * MINUTE_MS).provider, {
      maxRetryAfterMs: 10 * MINUTE_MS,
    });
    await expect(
      createRetryingModelProvider(lower, replaced.options).generate(request()),
    ).rejects.toThrow("busy");
  });

  it("ends a long wait as soon as the request is aborted, and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const { provider, seen } = limited(30 * MINUTE_MS);
    const stop = new AbortController();
    const call = createRetryingModelProvider(provider, {
      jitter: "none",
      isAdditionalReplaySafe: () => true,
      maxRetryAfterMs: HOUR_MS,
    }).generate(request(stop.signal));
    const ended = expect(call).rejects.toThrow("stopped by the person");
    await vi.advanceTimersByTimeAsync(20 * MINUTE_MS);
    expect(seen.calls).toBe(1);
    stop.abort(new Error("stopped by the person"));
    await ended;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(seen.calls).toBe(1);
  });

  it("waits a raised ceiling out and then sends the call again", async () => {
    vi.useFakeTimers();
    const { provider, seen } = limited(30 * MINUTE_MS);
    const call = createRetryingModelProvider(provider, {
      jitter: "none",
      isAdditionalReplaySafe: () => true,
      maxRetryAfterMs: HOUR_MS,
    }).generate(request());
    await vi.advanceTimersByTimeAsync(30 * MINUTE_MS - 1);
    expect(seen.calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect((await call).content).toBe("ok");
    expect(seen.calls).toBe(2);
  });

  it("does not enter the retry policy that names a controller", () => {
    const policy = resolveModelTransportRetryPolicy({
      maxRetryAfterMs: HOUR_MS,
    } as ModelRetryOptions);
    expect(Object.keys(policy).sort()).toEqual([
      "baseDelayMs",
      "maxDelayMs",
      "maxRetries",
      "protocol",
    ]);
  });
});

describe("resolveModelMaxRetryAfterMs", () => {
  it("takes the caller's number first, then the environment's, then the default", () => {
    expect(resolveModelMaxRetryAfterMs()).toBe(DEFAULT_MODEL_MAX_RETRY_AFTER_MS);
    expect(resolveModelMaxRetryAfterMs(undefined, "300000")).toBe(300_000);
    expect(resolveModelMaxRetryAfterMs(5_000, "300000")).toBe(5_000);
    expect(resolveModelMaxRetryAfterMs(0, "300000")).toBe(0);
    expect(resolveModelMaxRetryAfterMs(undefined, " 0 ")).toBe(0);
  });

  it("keeps both inside the bounds", () => {
    expect(resolveModelMaxRetryAfterMs(-1)).toBe(0);
    expect(resolveModelMaxRetryAfterMs(Number.MAX_SAFE_INTEGER)).toBe(
      MODEL_MAX_RETRY_AFTER_LIMIT_MS,
    );
    expect(resolveModelMaxRetryAfterMs(undefined, "9".repeat(400))).toBe(
      MODEL_MAX_RETRY_AFTER_LIMIT_MS,
    );
  });

  it("ignores what is no number", () => {
    for (const given of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
      expect(resolveModelMaxRetryAfterMs(given)).toBe(DEFAULT_MODEL_MAX_RETRY_AFTER_MS);
    for (const text of ["", "  ", "5m", "-5", "1e9", "0x10", "Infinity", "1.5", "5 000"])
      expect(resolveModelMaxRetryAfterMs(undefined, text)).toBe(DEFAULT_MODEL_MAX_RETRY_AFTER_MS);
  });
});

describe("withModelMaxRetryAfterFromEnv", () => {
  it("adds the environment's ceiling only where the options have none", () => {
    const env = { OMEGA_MODEL_MAX_RETRY_AFTER_MS: "300000" };
    expect(withModelMaxRetryAfterFromEnv({ maxRetries: 2 }, env)).toEqual({
      maxRetries: 2,
      maxRetryAfterMs: 300_000,
    });
    const own = { maxRetryAfterMs: 5_000 };
    expect(withModelMaxRetryAfterFromEnv(own, env)).toBe(own);
  });

  it("leaves the options alone without a usable value, so a re-wrapped provider keeps its ceiling", () => {
    const options = { maxRetries: 2 };
    for (const env of [
      {},
      { OMEGA_MODEL_MAX_RETRY_AFTER_MS: "" },
      { OMEGA_MODEL_MAX_RETRY_AFTER_MS: "soon" },
    ])
      expect(withModelMaxRetryAfterFromEnv(options, env)).toBe(options);
  });
});
