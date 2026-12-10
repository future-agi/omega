import { afterEach, describe, expect, it, vi } from "vitest";
import { createTokenBucket, startCue } from "./channel-cue.js";

afterEach(() => { vi.useRealTimers(); });
const stamps = () => { const at: number[] = [], t0 = Date.now(); return { at, send: async () => { at.push(Date.now() - t0); return true; } }; };
const setup = () => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); };

describe("a working cue", () => {
  it("sends one at once, then another whenever 2.5 s pass with no change", async () => {
    setup(); const { at, send } = stamps();
    const cue = startCue({ send });
    await vi.advanceTimersByTimeAsync(0); expect(at).toEqual([0]);
    await vi.advanceTimersByTimeAsync(7_500);
    expect(at).toEqual([0, 2_500, 5_000, 7_500]);
    cue.stop(); await vi.advanceTimersByTimeAsync(10_000); expect(at).toHaveLength(4);
  });
  it("can start without the first cue", async () => {
    setup(); const { at, send } = stamps();
    startCue({ send, sendFirst: false }).change("text");
    await vi.advanceTimersByTimeAsync(2_500); expect(at).toEqual([2_500]);
  });
  it("counts an accepted text change as a change: the next cue waits 2.5 s after it", async () => {
    setup(); const { at, send } = stamps();
    const cue = startCue({ send });
    await vi.advanceTimersByTimeAsync(2_000); cue.change("text");
    await vi.advanceTimersByTimeAsync(2_400); expect(at).toEqual([0]);
    await vi.advanceTimersByTimeAsync(200); expect(at).toEqual([0, 4_500]);
  });
  it("phases a cue afterText after each text change when asked (a Telegram group: 1.5 s after an edit)", async () => {
    setup(); const { at, send } = stamps();
    const cue = startCue({ send, afterText: 1_500 });
    await vi.advanceTimersByTimeAsync(1_000); cue.change("text");
    await vi.advanceTimersByTimeAsync(1_500); expect(at).toEqual([0, 2_500]);
    await vi.advanceTimersByTimeAsync(1_000); cue.change("text"); // an edit at 3.5 s
    await vi.advanceTimersByTimeAsync(1_499); expect(at).toEqual([0, 2_500]);
    await vi.advanceTimersByTimeAsync(2); expect(at).toEqual([0, 2_500, 5_000]);
    await vi.advanceTimersByTimeAsync(2_500); expect(at).toEqual([0, 2_500, 5_000, 7_500]);
    cue.stop();
  });
  it("ends when the platform refuses a cue, and on abort, and after maxMs", async () => {
    setup(); let calls = 0;
    startCue({ send: async () => { calls += 1; return false; } });
    await vi.advanceTimersByTimeAsync(10_000); expect(calls).toBe(1);
    let thrown = 0; startCue({ send: async () => { thrown += 1; throw new Error("down"); } });
    await vi.advanceTimersByTimeAsync(10_000); expect(thrown).toBe(1);
    const controller = new AbortController(); const { at, send } = stamps();
    startCue({ send, signal: controller.signal });
    await vi.advanceTimersByTimeAsync(2_600); controller.abort(); await vi.advanceTimersByTimeAsync(10_000); expect(at).toHaveLength(2);
    const long = stamps(); startCue({ send: long.send, maxMs: 6_000 });
    await vi.advanceTimersByTimeAsync(30_000); expect(long.at).toEqual([0, 2_500, 5_000]);
  });
  it("never has two cues in flight", async () => {
    setup(); let flying = 0, peak = 0;
    startCue({ send: () => new Promise<boolean>(resolve => { flying += 1; peak = Math.max(peak, flying); setTimeout(() => { flying -= 1; resolve(true); }, 4_000); }) });
    await vi.advanceTimersByTimeAsync(20_000); expect(peak).toBe(1);
  });
});

describe("a cue that ends, and a clock that steps back", () => {
  it("calls onEnd when the cue ends on its own (refused, thrown, maxMs) but not when it is stopped or aborted", async () => {
    setup(); const ended: string[] = [];
    startCue({ send: async () => false, onEnd: () => ended.push("refused") });
    startCue({ send: async () => { throw new Error("down"); }, onEnd: () => ended.push("thrown") });
    startCue({ send: async () => true, maxMs: 4_000, onEnd: () => ended.push("maxMs") });
    const stopped = startCue({ send: async () => true, onEnd: () => ended.push("stopped") });
    const controller = new AbortController(); startCue({ send: async () => true, signal: controller.signal, onEnd: () => ended.push("aborted") });
    await vi.advanceTimersByTimeAsync(3_000); stopped.stop(); controller.abort(); await vi.advanceTimersByTimeAsync(10_000);
    expect(ended.sort()).toEqual(["maxMs", "refused", "thrown"]);
  });
  it("keeps cueing when the wall clock steps back", async () => {
    setup(); const { at, send } = stamps();
    const cue = startCue({ send });
    await vi.advanceTimersByTimeAsync(2_600); expect(at).toEqual([0, 2_500]);
    vi.setSystemTime(Date.now() - 60_000);
    await vi.advanceTimersByTimeAsync(2_600);
    expect(at.length).toBeGreaterThanOrEqual(3);
    cue.stop();
  });
  it("does not stall a token bucket when the wall clock steps back", async () => {
    setup(); const bucket = createTokenBucket({ capacity: 2, refillPerSec: 1 }); await bucket.take(); await bucket.take();
    vi.setSystemTime(Date.now() - 3_600_000);
    const began = Date.now(); const taken = bucket.take().then(() => Date.now() - began);
    await vi.advanceTimersByTimeAsync(1_100); expect(await taken).toBeLessThanOrEqual(1_100);
  });
  it("rejects an aborted take at once, even when it is queued behind a waiter", async () => {
    setup(); const bucket = createTokenBucket({ capacity: 1, refillPerSec: 0.05 }); await bucket.take();
    const ahead = bucket.take(); const controller = new AbortController(); const behind = bucket.take(controller.signal).then(() => "taken", () => "aborted");
    await vi.advanceTimersByTimeAsync(100); controller.abort(); await vi.advanceTimersByTimeAsync(0);
    expect(await behind).toBe("aborted"); void ahead.catch(() => undefined);
  });
});

describe("a token bucket", () => {
  it("lets a burst through, then one per refill interval, in order", async () => {
    setup(); const bucket = createTokenBucket({ capacity: 2, refillPerSec: 1 }); const at: number[] = [], t0 = Date.now();
    const take = (label: number) => bucket.take().then(() => { at.push(Date.now() - t0 + label * 0); });
    void take(0); void take(1); void take(2); void take(3);
    await vi.advanceTimersByTimeAsync(0); expect(at).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(1_000); expect(at).toEqual([0, 0, 1_000]);
    await vi.advanceTimersByTimeAsync(1_000); expect(at).toEqual([0, 0, 1_000, 2_000]);
  });
  it("stops waiting when its signal aborts", async () => {
    setup(); const bucket = createTokenBucket({ capacity: 1, refillPerSec: 0.1 }); await bucket.take();
    const controller = new AbortController(); const waiting = bucket.take(controller.signal).then(() => "taken", () => "aborted");
    await vi.advanceTimersByTimeAsync(500); controller.abort(); await vi.advanceTimersByTimeAsync(0);
    expect(await waiting).toBe("aborted");
  });
});
