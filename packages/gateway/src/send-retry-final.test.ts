import { describe, expect, it } from "vitest";
import { sendWithRetry, SEND_RETRY_FINAL_MAX_ATTEMPTS } from "./send-retry.js";
import type { SendResult } from "./types.js";

const ok: SendResult = { success: true, messageId: "1" };
const later = (retryAfterMs?: number): SendResult => ({ success: false, error: "throttled", retryable: true, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) });
function harness(results: SendResult[]) {
  const waits: number[] = []; let calls = 0;
  return { waits, calls: () => calls, run: (options: Parameters<typeof sendWithRetry>[1] = {}) => sendWithRetry(async () => { calls += 1; return results.shift() ?? ok; },
    { random: () => 0, sleep: async ms => { waits.push(ms); }, ...options }) };
}

describe("sendWithRetry for a final reply", () => {
  it("allows up to five retries (six attempts) when the caller asks for them, and no more", async () => {
    expect(SEND_RETRY_FINAL_MAX_ATTEMPTS).toBe(6);
    const h = harness([later(1), later(1), later(1), later(1), later(1), ok]);
    expect(await h.run({ maxAttempts: SEND_RETRY_FINAL_MAX_ATTEMPTS })).toEqual(ok);
    expect(h.calls()).toBe(6);
    const g = harness(Array.from({ length: 12 }, () => later(1)));
    expect((await g.run({ maxAttempts: 99 })).success).toBe(false);
    expect(g.calls()).toBe(6);
  });
  it("keeps three attempts by default", async () => {
    const h = harness(Array.from({ length: 6 }, () => later(1)));
    await h.run(); expect(h.calls()).toBe(3);
  });
  it("gives up at once when the platform asks to wait longer than maxAskedMs", async () => {
    const h = harness([later(31_000), ok]);
    const result = await h.run({ maxAskedMs: 30_000 });
    expect(result.success).toBe(false); expect(result.retryAfterMs).toBe(31_000);
    expect(h.calls()).toBe(1); expect(h.waits).toEqual([]);
    const g = harness([later(30_000), ok]);
    expect(await g.run({ maxAskedMs: 30_000 })).toEqual(ok); expect(g.waits).toEqual([30_000]);
  });
  it("adds at most 10 percent of a stated wait as jitter when asked to", async () => {
    const low = harness([later(2_000), ok]); await low.run({ retryAfterJitter: 0.1, random: () => 0 }); expect(low.waits).toEqual([2_000]);
    const high = harness([later(2_000), ok]); await high.run({ retryAfterJitter: 0.1, random: () => 0.999 }); expect(high.waits[0]).toBeGreaterThan(2_000); expect(high.waits[0]).toBeLessThanOrEqual(2_200);
    const capped = harness([later(2_000), ok]); await capped.run({ retryAfterJitter: 5, random: () => 0.999 }); expect(capped.waits[0]).toBeLessThanOrEqual(2_200);
    const none = harness([later(2_000), ok]); await none.run({ random: () => 0.999 }); expect(none.waits).toEqual([2_000]);
  });
});
