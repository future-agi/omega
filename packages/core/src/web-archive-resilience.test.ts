import { describe, expect, it } from "vitest";
import {
  ArchiveReadError,
  createArchiveResilientFetcher,
  readArchiveSnapshot,
} from "./web-archive-resilience.js";

const response = (status: number, body = "ok") => ({
  ok: status >= 200 && status < 300,
  status,
  headers: {
    get(name: string) {
      return name.toLowerCase() === "content-length" ? String(Buffer.byteLength(body)) : null;
    },
  },
  async text() {
    return body;
  },
});

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
};

describe("archive resilience", () => {
  it("deduplicates in-flight and completed reads", async () => {
    let calls = 0;
    const fetch = createArchiveResilientFetcher({
      fetch: async () => {
        calls += 1;
        return new Response("shared-body", {
          headers: { "content-length": "11", "x-fixture": "yes" },
        });
      },
      minIntervalMs: 0,
    });
    const [first, second] = await Promise.all([
      fetch("https://web.archive.org/a"),
      fetch("https://web.archive.org/a"),
    ]);
    expect(first).not.toBe(second);
    expect(await first.text()).toBe("shared-body");
    expect(await second.text()).toBe("shared-body");
    const cached = await fetch("https://web.archive.org/a");
    expect(cached).not.toBe(first);
    expect(await cached.text()).toBe("shared-body");
    expect(calls).toBe(1);
  });

  it("reserves at most two concurrent requests and spaces every start", async () => {
    let active = 0;
    let maximum = 0;
    const starts: number[] = [];
    const fetch = createArchiveResilientFetcher({
      fetch: async () => {
        starts.push(Date.now());
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 12));
        active -= 1;
        return response(200);
      },
      maxConcurrentPerHost: 2,
      minIntervalMs: 10,
      cacheTtlMs: 1,
    });
    await Promise.all(
      Array.from({ length: 10 }, (_, index) => fetch(`https://web.archive.org/${index}`)),
    );
    expect(maximum).toBeLessThanOrEqual(2);
    expect(starts).toHaveLength(10);
    for (let index = 1; index < starts.length; index += 1)
      expect(starts[index]! - starts[index - 1]!).toBeGreaterThanOrEqual(9);
  });

  it("uses the newest CDX row on or before the requested day", async () => {
    const out = await readArchiveSnapshot("https://example.test/a", "2026-01-01", async () =>
      response(
        200,
        JSON.stringify([
          ["timestamp", "original"],
          ["20251201000000", "https://example.test/old"],
          ["20251231120000", "https://example.test/latest"],
          ["20251101000000", "https://example.test/older"],
        ]),
      ),
    );
    expect(out).toEqual({
      snapshotUrl:
        "https://web.archive.org/web/20251231120000id_/https%3A%2F%2Fexample.test%2Flatest",
      capturedAt: "20251231120000",
    });
  });

  it("does not cache transient HTTP or transport failures", async () => {
    let calls = 0;
    const fetch = createArchiveResilientFetcher({
      fetch: async () => {
        calls += 1;
        return response(503);
      },
      retries: 1,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    await expect(fetch("https://web.archive.org/busy")).rejects.toMatchObject({
      code: "archive_temporarily_unavailable",
    });
    await expect(fetch("https://web.archive.org/busy")).rejects.toMatchObject({
      code: "archive_temporarily_unavailable",
    });
    expect(calls).toBe(4);
  });

  it("classifies redirects separately from temporary outages", async () => {
    await expect(
      readArchiveSnapshot("https://example.test/a", "2026-01-01", async () => response(302)),
    ).rejects.toMatchObject({ code: "archive_redirect" });
    await expect(
      readArchiveSnapshot("https://example.test/a", "2026-01-01", async () => response(503)),
    ).rejects.toMatchObject({ code: "archive_temporarily_unavailable" });
    await expect(
      readArchiveSnapshot("https://example.test/a", "2026-01-01", async () => response(200, "[]")),
    ).rejects.toMatchObject({ code: "no_archived_snapshot" });
  });

  it("decouples caller cancellation from shared in-flight work", async () => {
    const pending = deferred<ReturnType<typeof response>>();
    let upstreamSignal: AbortSignal | undefined;
    const fetch = createArchiveResilientFetcher({
      fetch: async (_url, init) => {
        upstreamSignal = init?.signal;
        return pending.promise;
      },
      minIntervalMs: 0,
    });
    const firstController = new AbortController();
    const first = fetch("https://web.archive.org/shared", { signal: firstController.signal });
    const second = fetch("https://web.archive.org/shared");
    firstController.abort();
    await expect(first).rejects.toBeDefined();
    pending.resolve(response(200));
    await expect(second).resolves.toBeDefined();
    expect(upstreamSignal?.aborted).toBe(false);
  });

  it("evicts a cancelled last subscriber so a later caller starts a fresh request", async () => {
    let calls = 0;
    const firstAbort = deferred<void>();
    const fetch = createArchiveResilientFetcher({
      fetch: async (_url, init) => {
        calls += 1;
        if (calls === 1) {
          await new Promise<void>((resolve, reject) => {
            init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
              once: true,
            });
            firstAbort.resolve();
          });
        }
        return new Response(`fresh-${calls}`, { headers: { "content-length": "7" } });
      },
      minIntervalMs: 0,
    });
    const controller = new AbortController();
    const first = fetch("https://web.archive.org/cancelled", { signal: controller.signal });
    await firstAbort.promise;
    controller.abort();
    await expect(first).rejects.toBeDefined();
    const second = await fetch("https://web.archive.org/cancelled");
    expect(calls).toBe(2);
    expect(await second.text()).toBe("fresh-2");
  });

  it("stops retrying immediately after the sole subscriber aborts", async () => {
    let calls = 0;
    const sleepStarted = deferred<void>();
    const releaseSleep = deferred<void>();
    const fetch = createArchiveResilientFetcher({
      fetch: async () => {
        calls += 1;
        return response(503);
      },
      retries: 3,
      baseDelayMs: 1,
      random: () => 0,
      sleep: async () => {
        sleepStarted.resolve();
        await releaseSleep.promise;
      },
    });
    const controller = new AbortController();
    const request = fetch("https://web.archive.org/abort-retry", { signal: controller.signal });
    await sleepStarted.promise;
    controller.abort();
    releaseSleep.resolve();
    await expect(request).rejects.toBeDefined();
    expect(calls).toBe(1);
  });

  it("does zero upstream work for an already-aborted caller", async () => {
    let calls = 0;
    const fetch = createArchiveResilientFetcher({
      fetch: async () => {
        calls += 1;
        return response(200);
      },
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      fetch("https://web.archive.org/pre-aborted", { signal: controller.signal }),
    ).rejects.toBeDefined();
    expect(calls).toBe(0);
  });

  it("keeps connection refusal in the temporary-unavailable class after retries", async () => {
    const fetch = createArchiveResilientFetcher({
      fetch: async () => {
        throw Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      },
      retries: 1,
      baseDelayMs: 1,
      sleep: async () => undefined,
    });
    await expect(fetch("https://web.archive.org/refused")).rejects.toBeInstanceOf(ArchiveReadError);
    await expect(fetch("https://web.archive.org/refused-again")).rejects.toMatchObject({
      code: "archive_temporarily_unavailable",
    });
  });
});
