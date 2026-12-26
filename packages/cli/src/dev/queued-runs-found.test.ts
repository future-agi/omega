// What a start of omega dev makes of the runs that an earlier one left waiting, read from the store's own rows.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type QueuedRunsFound, watchQueuedRuns } from "./queued-runs-found.js";

interface Row {
  status: string;
  queuedBy: { pid: number; server: string };
  startAfter?: string;
}
const old = { pid: process.pid + 1, server: "studio_old" };
const mine = { pid: process.pid, server: "studio_new" };
let rows: Map<string, Row>;
const watch = (found: (found: QueuedRunsFound) => void) =>
  watchQueuedRuns(
    {
      policies: {
        // As the store has it: the note of a run that waited stays when the run has ended.
        queued: () => [...rows].map(([runId, row]) => ({ runId, ...row })),
        get: (runId: string) => ({ runId, ...rows.get(runId)! }),
      },
      index: { get: (runId: string) => rows.get(runId) },
    } as never,
    found,
  );
const put = (runId: string, change: Partial<Row>) => {
  const row = { status: "queued", queuedBy: old, ...rows.get(runId), ...change };
  rows.set(runId, row);
};
beforeEach(() => {
  rows = new Map();
  vi.useFakeTimers({ now: Date.parse("2026-12-26T02:00:00.000Z") });
});
afterEach(() => vi.useRealTimers());

describe("the runs an earlier omega dev left waiting", () => {
  it("are told once all are decided: taken over, with a time that lies ahead, or cancelled", () => {
    const later = "2026-12-26T03:44:00.000Z";
    put("next", {});
    put("later", { startAfter: later });
    put("missed", { startAfter: "2026-12-26T01:00:00.000Z" });
    put("gone", {});
    const found = vi.fn();
    watch(found);
    for (const runId of ["next", "later", "missed"]) put(runId, { queuedBy: mine });
    vi.advanceTimersByTime(100);
    expect(found).not.toHaveBeenCalled();
    put("gone", { status: "cancelled" });
    vi.advanceTimersByTime(10_000);
    expect(found.mock.calls).toEqual([
      [
        {
          resumed: [
            { runId: "next", startsAt: null },
            { runId: "later", startsAt: later },
            { runId: "missed", startsAt: null },
          ],
          cancelledRunIds: ["gone"],
        },
      ],
    ]);
  });

  it("are not waited for when another omega dev still has them, and none is not told", () => {
    const found = vi.fn();
    watch(found);
    put("asked for later", { queuedBy: mine });
    vi.advanceTimersByTime(10_000);
    expect(found).not.toHaveBeenCalled();
    rows.clear();
    put("theirs", {});
    put("ours", {});
    watch(found);
    put("ours", { queuedBy: mine });
    vi.advanceTimersByTime(10_000);
    expect(found.mock.calls).toEqual([
      [{ resumed: [{ runId: "ours", startsAt: null }], cancelledRunIds: [] }],
    ]);
  });

  it("are not those that ended before: stopped by a person, or cancelled by an earlier start", () => {
    const found = vi.fn();
    put("stopped", { status: "cancelled" });
    put("cancelled before", { status: "cancelled" });
    watch(found);
    vi.advanceTimersByTime(10_000);
    expect(found).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    put("waits", {});
    watch(found);
    put("waits", { status: "cancelled" });
    vi.advanceTimersByTime(10_000);
    expect(found.mock.calls).toEqual([[{ resumed: [], cancelledRunIds: ["waits"] }]]);
  });

  it("are not looked for after omega dev has stopped or its store is closed", () => {
    const found = vi.fn();
    put("one", {});
    const stop = watch(found);
    stop();
    put("one", { queuedBy: mine });
    vi.advanceTimersByTime(10_000);
    put("one", { queuedBy: old });
    watch(found);
    vi.spyOn(rows, "get").mockImplementation(() => {
      throw new Error("The database connection is not open");
    });
    vi.advanceTimersByTime(10_000);
    expect(found).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
