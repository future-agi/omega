// Which subagents still run, as the chip, the panel and the conversation list read them: one concern, pure and small
// (the conversation list loads it with the page). A child has a start and no end, and after its turn ended it counts
// as running only until SUBAGENT_FOLLOW_FOR_MS after its own recorded start: a child whose process died records no end,
// so the reads stop and its row says its status is unknown. A child with no recorded start is not followed after its turn.

import type { StudioSubagent } from "@omega/studio-protocol/client";

/** How soon the tree is read again while a child has a start and no end. */
export const SUBAGENT_FOLLOW_MS = 2_000;
/** How long after its own recorded start a child with no end is followed. */
export const SUBAGENT_FOLLOW_FOR_MS = 30 * 60_000;

type Open = Pick<StudioSubagent, "status" | "endedAt" | "startedAt">;

/** Whether a session has a start and no end: running while its turn runs, or with no end recorded after it (`interrupted`). */
export function subagentStillRunning(node: Pick<StudioSubagent, "status" | "endedAt">): boolean {
  return (node.status === "running" || node.status === "interrupted") && node.endedAt == null;
}

/** Whether a child with no end after its turn is past the follow window at `at` (or has no start to time it from). */
export function subagentPastFollow(node: Pick<StudioSubagent, "startedAt">, at: number): boolean {
  const started = node.startedAt == null ? Number.NaN : Date.parse(node.startedAt);
  return !Number.isFinite(started) || at - started > SUBAGENT_FOLLOW_FOR_MS;
}

/** Whether a child runs at `at`: a child of a live turn; one after its turn, within the follow window. */
export function subagentRunningAt(node: Open, at: number): boolean {
  return subagentStillRunning(node) && (node.status === "running" || !subagentPastFollow(node, at));
}

/** How many children of the tree, at any depth, run at `at`. */
export function subagentsRunningAt(tree: readonly StudioSubagent[], at: number): number {
  let running = 0;
  for (const node of tree) running += (subagentRunningAt(node, at) ? 1 : 0) + subagentsRunningAt(node.children ?? [], at);
  return running;
}
