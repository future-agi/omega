// A small plain-words mark on a thread in the rail: "2 branches" when the thread has forks or replays.
import type { ReactElement } from "react";
import type { RailRun } from "./shown-thread.js";

/** How many branches a thread has: its first line plus each fork or replay; 1 means no branching. */
export function branchCount(runs: readonly Pick<RailRun, "relation">[]): number {
  let extra = 0;
  for (const run of runs) {
    if (Object.hasOwn(run, "relation") && (run.relation === "fork" || run.relation === "replay")) extra += 1;
  }
  return extra + 1;
}

export function BranchCount({ runs }: { readonly runs: readonly Pick<RailRun, "relation">[] }): ReactElement | null {
  const count = branchCount(runs);
  if (count < 2) return null;
  return <span className="thread-branches" data-testid="thread-branches" title="This chat has branches">{count} branches</span>;
}
