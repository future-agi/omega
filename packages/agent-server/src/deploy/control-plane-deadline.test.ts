import { stat } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectBundle } from "./bundle.js";
import { ControlPlaneError, deployToControlPlane, type ControlPlaneDeployOptions } from "./control-plane.js";

const VIEW = { id: "dep-deadline", name: "sample", revision: 1, status: "building", url: null, studioUrl: null, message: null };
const BUNDLE: ProjectBundle = {
  root: "/fixed-fake-project", files: [], excluded: [], archive: Buffer.from("fixed-fake-bundle"),
  sha256: "a".repeat(64), contentSha256: "b".repeat(64)
};
const OPTIONS = { baseUrl: "https://control.example", token: "synthetic-token", name: "sample", bundle: BUNDLE, timeoutMs: 100, pollMs: 10 };
const MAX_TIMER_MS = 2_147_483_647;
const response = (status = "building") => new Response(JSON.stringify({ ...VIEW, status }));

function observe(options: ControlPlaneDeployOptions) {
  const outcome: { state: "pending" | "resolved" | "rejected"; error?: unknown } = { state: "pending" };
  void deployToControlPlane(options).then(
    () => { outcome.state = "resolved"; },
    (error: unknown) => { outcome.state = "rejected"; outcome.error = error; }
  );
  return outcome;
}

/** Real time. Without an enforced deadline, the guard settles first with a sentinel instead of hanging the test. */
async function settled(options: ControlPlaneDeployOptions): Promise<{ error: unknown; elapsed: number }> {
  const started = performance.now();
  let guard: ReturnType<typeof setTimeout> | undefined;
  const error = await Promise.race([
    deployToControlPlane(options).then(() => undefined, (caught: unknown) => caught),
    new Promise<unknown>((resolve) => { guard = setTimeout(() => resolve("DEADLINE_NOT_ENFORCED"), 5_000); })
  ]).finally(() => clearTimeout(guard));
  return { error, elapsed: performance.now() - started };
}

// Restore spies before uninstalling fake timers, so no spy re-installs a fake setTimeout afterwards.
afterEach(() => { vi.restoreAllMocks(); vi.clearAllTimers(); vi.useRealTimers(); });

// Real time: the deadline is measured on the monotonic clock, which fake timers do not move.
describe("control-plane total deployment deadline", () => {
  it.each([
    ["create", "headers"], ["create", "body"], ["status", "headers"], ["status", "body"]
  ] as const)("bounds stalled %s %s and preserves the latest view", async (stage, stall) => {
    const cancel = vi.fn();
    const signals: (AbortSignal | null | undefined)[] = [];
    const onStatus = vi.fn();
    const fetch = vi.fn(async (_url: string, init: RequestInit): Promise<Response> => {
      signals.push(init.signal);
      if (stage === "status" && init.method === "POST") return response();
      // Intentionally ignore the fetch signal: SDK-provided transports must still be bounded.
      if (stall === "headers") return new Promise<Response>(() => undefined);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"id":"dep-deadline",')); },
        cancel
      }));
    });
    const { error, elapsed } = await settled({ ...OPTIONS, fetch, onStatus });
    expect(elapsed).toBeGreaterThanOrEqual(OPTIONS.timeoutMs - 1);
    expect(error).toBeInstanceOf(ControlPlaneError);
    expect(error).toMatchObject({ timedOut: true, deployment: stage === "status" ? VIEW : undefined });
    expect(signals.length).toBe(stage === "status" ? 2 : 1);
    expect(signals.every((signal) => signal?.aborted === true)).toBe(true);
    expect(new Set(signals).size).toBe(1);
    expect(onStatus).toHaveBeenCalledTimes(stage === "status" ? 1 : 0);
    if (stall === "body") expect(cancel).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(stage === "status" ? 2 : 1);
  });

  it("counts creation time and cuts off a polling delay longer than the remaining budget", async () => {
    const fetch = vi.fn(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 60));
      return response();
    });
    // A 10-minute polling delay would outlast the 5 s guard if the deadline did not cut it off.
    const { error, elapsed } = await settled({ ...OPTIONS, fetch, pollMs: 600_000 });
    expect(elapsed).toBeGreaterThanOrEqual(OPTIONS.timeoutMs - 1);
    expect(error).toMatchObject({ timedOut: true, deployment: VIEW });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("cancels an ignored late response without consuming its credential or reporting success", async () => {
    let finish: ((value: Response) => void) | undefined;
    const cancel = vi.fn();
    const onStatus = vi.fn();
    const onAccessToken = vi.fn();
    const { error } = await settled({ ...OPTIONS, onStatus, onAccessToken, fetch: () => new Promise<Response>((resolve) => { finish = resolve; }) });
    expect(error).toMatchObject({ timedOut: true });
    finish!(new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ ...VIEW, status: "live", accessToken: "synthetic-create-token" }))); },
      cancel
    })));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(onAccessToken).not.toHaveBeenCalled();
    expect(onStatus).not.toHaveBeenCalled();
  });

  it("does not relabel an ordinary transport failure as deadline expiration", async () => {
    const { error } = await settled({ ...OPTIONS, fetch: async () => { throw new Error("synthetic-transport-error"); } });
    expect(error).toMatchObject({ name: "ControlPlaneError", timedOut: false });
  });
});

describe("control-plane deadline under fake timers", () => {
  it("keeps successful polling and create-only credential delivery unchanged and clears the deadline", async () => {
    vi.useFakeTimers();
    const onAccessToken = vi.fn();
    const fetch = vi.fn(async (_url: string, init: RequestInit) => init.method === "POST"
      ? new Response(JSON.stringify({ ...VIEW, accessToken: "synthetic-create-token" })) : response("live"));
    const result = deployToControlPlane({ ...OPTIONS, fetch, onAccessToken });
    await vi.advanceTimersByTimeAsync(10);
    await expect(result).resolves.toMatchObject({ status: "live" });
    expect(onAccessToken).toHaveBeenCalledExactlyOnceWith("synthetic-create-token", VIEW.id);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls.every(([, init]) => init.signal?.aborted === false)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not expire a status reply that is still arriving while every pending fake timer runs", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "POST") return response();
      // Real I/O, like the CLI's token-file read: runAllTimersAsync fires every pending timer meanwhile.
      const began = performance.now();
      while (performance.now() - began < 20) await stat(fileURLToPath(import.meta.url));
      return response("live");
    });
    const result = deployToControlPlane({ ...OPTIONS, timeoutMs: 600_000, pollMs: 1_000, fetch });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ status: "live" });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-arms a deadline longer than the largest setTimeout delay instead of expiring after 1 ms", async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    let calls = 0;
    const fetch = vi.fn(async () => (++calls >= 3 ? response("live") : response()));
    const outcome = observe({ ...OPTIONS, timeoutMs: MAX_TIMER_MS + 60_000, pollMs: 1_000, fetch });
    await vi.advanceTimersByTimeAsync(5_000);
    const delays = setTimeoutSpy.mock.calls.map(([, delay]) => delay);
    setTimeoutSpy.mockRestore();
    expect(outcome.state).toBe("resolved");
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(delays).toContain(MAX_TIMER_MS);
    expect(delays.every((delay) => typeof delay === "number" && delay <= MAX_TIMER_MS)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
