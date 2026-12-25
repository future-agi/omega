/**
 * quick-shell-ends — how the last `!` commands ended, for the background list under the composer.
 *
 * That list reads the live rows, and a row that is simply gone was taken as done: `!false` left a green check. So a
 * `!` command that ended stays in the rows for a moment and says how it ended, under the id its live row had.
 */
import type { SnapshotShellJob } from "../process-registry.js";
import type { QuickShellLiveRun } from "./quick-shell-cancel.js";

/** The list re-reads the rows every 10 s and must see how each command ended. */
const JUST_ENDED_MS = 20_000;

export interface QuickShellEnds {
  /** The row that stands for a live run: its own, or that of its process. */
  shownAs(run: number, row: string): void;
  /** The run ended. `how` says how when it did not end well. */
  add(run: QuickShellLiveRun, how: string | undefined, now?: number): void;
  /** The commands that ended a moment ago. */
  rows(now?: number): SnapshotShellJob[];
}

export function createQuickShellEnds(): QuickShellEnds {
  const shown = new Map<number, string>();
  let ended: { readonly at: number; readonly row: SnapshotShellJob }[] = [];
  const recent = (now: number) => ended.filter(({ at }) => now - at < JUST_ENDED_MS);
  return {
    shownAs(run, row) {
      shown.set(run, row);
    },
    add(run, how, now = Date.now()) {
      const row: SnapshotShellJob = {
        id: shown.get(run.id) ?? `qs-${run.id}`,
        command: run.command,
        state: how === undefined ? "done" : "failed",
        startedAt: new Date(run.startedAt).toISOString(),
        detail: "! shell",
        ...(how !== undefined ? { ended: how } : {}),
        reportsEnd: true,
      };
      shown.delete(run.id);
      ended = [...recent(now), { at: now, row }];
    },
    rows(now = Date.now()) {
      ended = recent(now);
      return ended.map(({ row }) => row);
    },
  };
}
