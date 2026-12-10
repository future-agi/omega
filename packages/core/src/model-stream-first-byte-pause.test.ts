/**
 * `pauseModelStreamFirstByte`: a transport that sends again inside one stream-guarded model-call request (Connect's
 * Codex fetch and its pre-header retry wait) stops the first-byte limit while it waits with no request out. Fake
 * timers and an in-process fake transport: no socket and no model.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { modelCall } from "./model-call-deadline.js";
import { isModelStreamStalledError, pauseModelStreamFirstByte } from "./model-stream-stall.js";

const URL = "http://127.0.0.1:9/v1/responses";
const sleep = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("pauseModelStreamFirstByte", () => {
  it("a resend wait longer than the first-byte limit is not a stall; the next send gets a full limit", async () => {
    vi.useFakeTimers();
    let sends = 0;
    const transport = (async () => {
      sends += 1; // the first send fails before any response header
      const resume = pauseModelStreamFirstByte();
      try { await sleep(500); } finally { resume(); }
      sends += 1; // the second send answers 150 ms later, inside a fresh 200 ms limit
      await sleep(150);
      return new Response("data: answered\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch;
    const call = modelCall(transport, undefined, { timeoutMs: 0, firstByteTimeoutMs: 200, streamIdleTimeoutMs: 0 }, undefined, { providerId: "fake" });
    const pending = call.fetch(URL, { method: "POST" });
    const outcome = pending.then((response) => response.text(), (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1); // the transport's wait alone
    await vi.advanceTimersByTimeAsync(650);
    expect(await outcome).toBe("data: answered\n\n");
    expect(sends).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("the next send that sends no first byte within the limit still stalls", async () => {
    vi.useFakeTimers();
    const transport = (async (_input: unknown, init?: RequestInit) => {
      const resume = pauseModelStreamFirstByte();
      try { await sleep(500); } finally { resume(); }
      await sleep(10_000, init?.signal ?? undefined);
      throw init?.signal?.reason;
    }) as unknown as typeof fetch;
    const call = modelCall(transport, undefined, { timeoutMs: 5_000, firstByteTimeoutMs: 200, streamIdleTimeoutMs: 0 }, undefined, { providerId: "fake" });
    const outcome = call.fetch(URL, { method: "POST", signal: call.signal }).then(() => undefined, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(699);
    expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    const error = await outcome;
    expect(isModelStreamStalledError(error)).toBe(true);
    expect(error).toMatchObject({ phase: "first-byte", afterMs: 200 });
  });

  it("a caller abort during the wait starts no first-byte limit and leaves no timer", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const transport = (async (_input: unknown, init?: RequestInit) => {
      const resume = pauseModelStreamFirstByte();
      try { await sleep(500, init?.signal ?? undefined); } finally { resume(); }
      throw init?.signal?.reason;
    }) as unknown as typeof fetch;
    const call = modelCall(transport, controller.signal, { timeoutMs: 0, firstByteTimeoutMs: 200, streamIdleTimeoutMs: 0 }, undefined, { providerId: "fake" });
    const outcome = call.fetch(URL, { method: "POST", signal: call.signal }).then(() => undefined, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    controller.abort();
    expect(await outcome).toBe(controller.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("outside a stream-guarded request the pause and its resume do nothing", () => {
    const resume = pauseModelStreamFirstByte();
    expect(resume()).toBeUndefined();
  });
});
