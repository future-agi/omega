// Runs that an earlier omega dev left waiting start by themselves with the next one, and they may send something: the start
// says how many there are, when they begin and how to cancel them, and the stop says how many are left.
import { describe, expect, it } from "vitest";
import { queuedRunsFoundLines, queuedRunsLeftLine } from "./dev-print.js";

const now = new Date(2026, 11, 26, 2, 0).getTime();
const at = (day: number, hour: number, minute: number) =>
  new Date(2026, 11, day, hour, minute).toISOString();
const run = (runId: string, startsAt: string | null = null) => ({ runId, startsAt });
const HOW = "To cancel such runs at a start: omega dev --queued-runs-on-restart cancel";
const line = (...resumed: ReturnType<typeof run>[]) =>
  queuedRunsFoundLines({ resumed, cancelledRunIds: [] }, undefined, now);

describe("the runs an earlier omega dev left waiting", () => {
  it("are counted, with when they start and how to cancel them", () => {
    expect(line(run("a"))).toEqual([
      `1 run of an earlier omega dev was still waiting: it starts now. ${HOW}`,
    ]);
    expect(line(run("a"), run("b"))).toEqual([
      `2 runs of an earlier omega dev were still waiting: they start now, in their order. ${HOW}`,
    ]);
    expect(line(run("a"), run("b", at(26, 3, 44)))).toEqual([
      `2 runs of an earlier omega dev were still waiting: 1 starts now, one starts at 03:44. ${HOW}`,
    ]);
    expect(line(run("a", at(27, 3, 44)))).toEqual([
      `1 run of an earlier omega dev was still waiting: it starts at Dec 27, 03:44. ${HOW}`,
    ]);
    expect(line(run("a", at(26, 5, 0)), run("b", at(26, 3, 44)))).toEqual([
      `2 runs of an earlier omega dev were still waiting: the next starts at 03:44. ${HOW}`,
    ]);
  });

  it("are said when they were cancelled, and why", () => {
    const cancelled = (ids: string[], mode: "cancel" | undefined) =>
      queuedRunsFoundLines({ resumed: [], cancelledRunIds: ids }, mode, now);
    expect(cancelled(["a", "b"], "cancel")).toEqual([
      "2 runs of an earlier omega dev were still waiting and are cancelled (--queued-runs-on-restart cancel)",
    ]);
    expect(cancelled(["a"], undefined)).toEqual([
      "1 run of an earlier omega dev was still waiting and is cancelled: the agent no longer loads here, or a test had asked for it",
    ]);
    expect(cancelled([], undefined)).toEqual([]);
  });

  it("are named as omega dev stops, while some are left", () => {
    expect(queuedRunsLeftLine(1, undefined)).toBe(
      "1 run still waits. The next omega dev here starts it; with --queued-runs-on-restart cancel it cancels it.",
    );
    expect(queuedRunsLeftLine(3, "cancel")).toBe(
      "3 runs still wait. The next omega dev here without --queued-runs-on-restart cancel starts them.",
    );
  });
});
