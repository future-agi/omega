// A small plain-words mark on a thread in the rail: "2 branches" when the thread has forks or replays.
import type { ReactElement } from "react";
import { listedTurns } from "../story/turn-model.js";
import type { RailRun } from "./shown-thread.js";

type BranchRuns = readonly (Pick<RailRun, "relation"> & Partial<RailRun>)[];
/** How many branches a thread has: its first line plus each fork or replay, and in a chat each message edited or answered again; 1 means no branching. */
export function branchCount(runs: BranchRuns): number {
  if (runs.some((run) => run.chat !== undefined)) return listedTurns(runs as readonly RailRun[]).reduce((sum, turn) => sum + turn.versions.length - 1, 1);
  let extra = 0;
  for (const run of runs) {
    if (Object.hasOwn(run, "relation") && (run.relation === "fork" || run.relation === "replay")) extra += 1;
  }
  return extra + 1;
}

export function BranchCount({ runs }: { readonly runs: BranchRuns }): ReactElement | null {
  const count = branchCount(runs);
  if (count < 2) return null;
  return <span className="thread-branches" data-testid="thread-branches" title="This chat has branches">{count} branches</span>;
}
