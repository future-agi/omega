import { afterEach, describe, expect, it, vi } from "vitest";
import { openReplyPreview } from "./channel-stream.js";

// Deterministic fixtures on a faked clock: a stand-in run stream and a scripted onPreview. Decision D2: a preview call that is
// throttled with Retry-After R is repeated with the newest text at R plus at most 150 ms, not at the next cadence tick.
afterEach(() => { vi.useRealTimers(); });

const piece = (text: string) => ({ mode: "messages", runId: "run-1", seq: 1, ns: [], data: { nodeId: "agent", text, model: null, turn: 1, callId: "call-1" } });

const harness = () => {
  // setTimeout is faked too, so a resume timer the engine arms follows the same clock as its interval.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"] });
  let onFrame!: (frame: { event: string; data: string }) => void;
  const client = { streamRunModes: vi.fn((_id: string, _modes: readonly string[], handlers: { onFrame: typeof onFrame }) => {
    onFrame = handlers.onFrame;
    let end!: () => void; const done = new Promise<void>(resolve => { end = resolve; });
    return { done, close: () => end() };
  }) };
  const push = (text: string) => onFrame({ event: "messages", data: JSON.stringify(piece(text)) });
  return { client, push };
};

/** Opens a preview whose first call is throttled with `retryAfterMs`; every later call is accepted. Calls are logged with the clock. */
const open = (options: { interval: number; firstInterval?: number; retryAfterMs: number }) => {
  const { client, push } = harness();
  const calls: Array<{ text: string; at: number }> = [];
  const preview = openReplyPreview({ client: client as never, runId: "run-1", interval: options.interval, maxLength: 200, random: () => 0.999,
    ...(options.firstInterval === undefined ? {} : { firstInterval: options.firstInterval }),
    onPreview: async update => {
      calls.push({ text: update.text, at: Date.now() });
      return calls.length === 1 ? { success: false, retryable: true, retryAfterMs: options.retryAfterMs } : { success: true, messageId: "900" };
    } });
  return { preview, push, calls };
};

describe("r8: a preview throttled with Retry-After resumes at its expiry", () => {
  it("r8: with interval 1500 and no firstInterval, the next preview call lands at most 150 ms after Retry-After", async () => {
    for (const retryAfterMs of [1000, 2000]) {
      const { preview, push, calls } = open({ interval: 1500, retryAfterMs });
      push("One "); await vi.advanceTimersByTimeAsync(1500);
      expect(calls).toHaveLength(1);
      push("two "); await vi.advanceTimersByTimeAsync(10_000);
      expect(calls.length).toBeGreaterThanOrEqual(2);
      const delta = calls[1]!.at - calls[0]!.at;
      // R = 2000 has a 10 percent jitter of up to 200 ms, more than the 150 ms allowed: the jitter must be capped.
      expect(delta, `Retry-After ${retryAfterMs}`).toBeGreaterThanOrEqual(retryAfterMs);
      expect(delta, `Retry-After ${retryAfterMs}`).toBeLessThanOrEqual(retryAfterMs + 150);
      await preview.finish();
    }
  });

  it("r8: with a 3500 ms interval and a 100 ms firstInterval, the next preview call lands at most 150 ms after Retry-After even though the interval has not elapsed since the throttled call", async () => {
    const { preview, push, calls } = open({ interval: 3500, firstInterval: 100, retryAfterMs: 1000 });
    push("One "); await vi.advanceTimersByTimeAsync(100);
    expect(calls).toHaveLength(1);
    push("two "); await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    const delta = calls[1]!.at - calls[0]!.at;
    expect(delta).toBeGreaterThanOrEqual(1000);
    expect(delta).toBeLessThanOrEqual(1000 + 150);
    await preview.finish();
  });

  it("r8: the retry carries the newest text", async () => {
    const { preview, push, calls } = open({ interval: 1000, retryAfterMs: 1000 });
    push("One "); await vi.advanceTimersByTimeAsync(1000);
    expect(calls.map(call => call.text)).toEqual(["One"]);
    // The text grows while the preview waits for Retry-After to pass.
    push("two "); await vi.advanceTimersByTimeAsync(300);
    push("three four "); await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[1]!.text).toBe("One two three four");
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1000);
    expect(calls[1]!.at - calls[0]!.at).toBeLessThanOrEqual(1000 + 150);
    await preview.finish();
  });
});
