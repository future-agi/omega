import { describe, expect, it } from "vitest";
import { OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL, omegaDurableTaskScheduleDueState } from "@omega/core";
import { terminalBenchScheduleDueState } from "./schedules.js";
import type { TerminalBenchSchedule } from "./types.js";

function rng(seed: number) { let s = seed; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }
const CADENCES = ["manual", "interval", "hourly", "daily", "weekly", "release"] as const;
const BASE = Date.parse("2026-10-01T00:00:00.000Z");

function randomCase(r: () => number) {
  const cadence = CADENCES[Math.floor(r() * CADENCES.length)]!;
  const intervalMs = r() < 0.5 ? undefined : Math.floor(r() * 3 * 86_400_000) + 1;
  const lastRunAt = r() < 0.25 ? undefined : new Date(BASE + Math.floor((r() - 0.5) * 20 * 86_400_000)).toISOString();
  const now = new Date(BASE + Math.floor(r() * 10 * 86_400_000)).toISOString();
  const force = r() < 0.1;
  return { cadence, intervalMs, lastRunAt, now, force };
}

describe("one schedule engine: bench due-state == durable-task due-state", () => {
  it("agrees on 1,000 random cadences (valid specs), including forced runs and never-run", () => {
    const r = rng(7);
    let compared = 0;
    const reasons = new Set<string>();
    for (let i = 0; i < 1000; i++) {
      const c = randomCase(r);
      if (c.cadence === "interval" && c.intervalMs === undefined) continue; // invalid spec: see the rejection test
      const bench: TerminalBenchSchedule = { id: "s", presetId: "p", cadence: c.cadence, ...(c.intervalMs !== undefined ? { intervalMs: c.intervalMs } : {}), ...(c.lastRunAt !== undefined ? { lastRunAt: c.lastRunAt } : {}) };
      const core = omegaDurableTaskScheduleDueState({ protocol: OMEGA_DURABLE_TASK_SCHEDULE_PROTOCOL, scheduleId: "s", taskId: "t", cadence: c.cadence, ...(c.intervalMs !== undefined ? { intervalMs: c.intervalMs } : {}), ...(c.lastRunAt !== undefined ? { lastRunAt: c.lastRunAt } : {}), expectedStepIds: [] }, c.now, c.force);
      expect(terminalBenchScheduleDueState(bench, c.now, c.force)).toEqual(core);
      reasons.add(core.reason);
      compared++;
    }
    expect(compared).toBeGreaterThan(800);
    expect([...reasons].sort()).toEqual(["forced", "interval_elapsed", "manual", "never_run", "not_due", "release_event"]);
  });
  it("an interval schedule with no intervalMs, or a non-positive interval, is rejected rather than silently 'manual'", () => {
    const now = "2026-10-01T00:00:00.000Z";
    expect(() => terminalBenchScheduleDueState({ id: "s", presetId: "p", cadence: "interval" }, now)).toThrow(/interval/i);
    expect(() => terminalBenchScheduleDueState({ id: "s", presetId: "p", cadence: "daily", intervalMs: 0 }, now)).toThrow(/positive/i);
  });
  it("rejects unparseable now / lastRunAt", () => {
    expect(() => terminalBenchScheduleDueState({ id: "s", presetId: "p", cadence: "daily" }, "nope")).toThrow(/now/i);
    expect(() => terminalBenchScheduleDueState({ id: "s", presetId: "p", cadence: "daily", lastRunAt: "nope" }, "2026-10-01T00:00:00.000Z")).toThrow(/lastRunAt/i);
  });
});
