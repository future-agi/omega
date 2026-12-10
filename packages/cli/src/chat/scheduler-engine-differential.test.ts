import { describe, expect, it } from "vitest";
import { afterFire, dueTasks, type ScheduledTask } from "./scheduler.js";

function rng(seed: number) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const T0 = Date.parse("2026-10-01T00:00:00Z");

describe("chat scheduler recurring cadence == the shared engine's rule", () => {
  it("1,000 random every-tasks: dueTasks agrees with 'nextAt <= now', and afterFire re-arms exactly one interval later", () => {
    const r = rng(11);
    let due = 0;
    for (let i = 0; i < 1000; i++) {
      const intervalMs = Math.floor(r() * 3 * 86_400_000) + 1_000;
      const nextAt = T0 + Math.floor(r() * 5 * 86_400_000);
      const now = T0 + Math.floor(r() * 5 * 86_400_000);
      const task: ScheduledTask = { id: "t" + i, prompt: "p", trigger: { kind: "every", intervalMs, nextAt }, status: "recurring", createdAt: T0, fireCount: 0 };
      const isDue = dueTasks([task], now).length === 1;
      expect(isDue).toBe(nextAt <= now);
      if (isDue) {
        due++;
        const after = afterFire(task, now);
        expect(dueTasks([after], now)).toHaveLength(0);
        expect(dueTasks([after], now + intervalMs)).toHaveLength(1);
        expect(dueTasks([after], now + intervalMs - 1)).toHaveLength(0);
      }
    }
    expect(due).toBeGreaterThan(200);
  });
  it("exact boundary: due at nextAt, not 1ms before; a non-positive interval is never due", () => {
    const mk = (intervalMs: number): ScheduledTask => ({ id: "x", prompt: "p", trigger: { kind: "every", intervalMs, nextAt: T0 + 5000 }, status: "recurring", createdAt: T0, fireCount: 0 });
    expect(dueTasks([mk(1000)], T0 + 4999)).toHaveLength(0);
    expect(dueTasks([mk(1000)], T0 + 5000)).toHaveLength(1);
    expect(dueTasks([mk(0)], T0 + 9999)).toHaveLength(0);
  });
});
