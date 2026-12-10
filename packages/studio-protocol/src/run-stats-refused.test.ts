import { describe, expect, it } from "vitest";
import { parseStudioRunStats, STUDIO_RUN_STATS_STATUSES } from "./run-stats.js";

// A stats answer from a server older than the refused status carries eight counts. The reader takes the missing refused
// count as 0; any other missing or extra key is refused with 502, as for every malformed answer.

const EIGHT = { succeeded: 2, failed: 1, waiting: 0, running: 1, paused: 0, interrupted: 0, cancelled: 0, queued: 3 };
const answer = (runs: Record<string, number>) => ({ runs, lifecycle: { count: 3, sumSeconds: 4.5 }, queue: { pending: 3, running: 1 } });

describe("run stats reader and the refused count", () => {
  it("reads an answer without the refused count as refused 0", () => {
    expect(parseStudioRunStats(answer(EIGHT)).runs).toEqual({ ...EIGHT, refused: 0 });
  });

  it("reads the refused count a server sends", () => {
    expect(parseStudioRunStats(answer({ ...EIGHT, refused: 4 })).runs).toEqual({ ...EIGHT, refused: 4 });
    expect(Object.keys(parseStudioRunStats(answer({ ...EIGHT, refused: 4 })).runs).sort()).toEqual([...STUDIO_RUN_STATS_STATUSES].sort());
  });

  it("refuses an unknown extra count, a missing count other than refused, and a bad refused count", () => {
    expect(() => parseStudioRunStats(answer({ ...EIGHT, archived: 1 }))).toThrow(/Invalid run stats: runs/);
    const { failed: _failed, ...seven } = EIGHT;
    expect(() => parseStudioRunStats(answer(seven))).toThrow(/Invalid run stats: runs/);
    expect(() => parseStudioRunStats(answer({ ...seven, refused: 0 }))).toThrow(/Invalid run stats: runs/);
    expect(() => parseStudioRunStats(answer({ ...EIGHT, refused: -1 }))).toThrow(/Invalid run stats: runs.refused/);
  });
});
