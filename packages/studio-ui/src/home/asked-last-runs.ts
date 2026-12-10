// The runs agents' asks started in other agents, for Home's cards: one concern, pure. The server names an asked run only
// on the asking turn's trace tree (`askedRuns`, protocol trace-tree.ts), not in the change stream, so Home reads the
// newest turns of each agent (`askingRuns`) and an asked agent's card counts the newest run an ask started in it
// (`askedLastRuns`): when its ask call ended, who asked, and how the ask went as a run status.

import type { StudioAskedRun, StudioChangeRun, StudioRunStatus, StudioTraceToolCall, StudioTraceTree } from "@omega/studio-protocol/client";
import type { LastRun } from "./home-model.js";

/** A turn whose trace may name asked runs: its run, its agent and its status (a new status is a new read). */
export interface AskingRun { readonly runId: string; readonly entryId: string; readonly status: StudioRunStatus }

/** An asked agent's last run: an ask started it, from the agent `askedBy` names. */
export type AskedLastRun = LastRun & { readonly askedBy: string };

/** How many of each agent's newest turns are read: an ask in an older turn counts after turns that asked nobody. */
export const ASKING_TURNS_PER_AGENT = 10;

/**
 * The newest turns of each of `agentIds` (up to `ASKING_TURNS_PER_AGENT`, newest first), in the agents' order; none with
 * fewer than two agents (an ask needs a peer).
 */
export function askingRuns(runs: Readonly<Record<string, StudioChangeRun>>, agentIds: readonly string[]): AskingRun[] {
  if (agentIds.length < 2) return [];
  const byAgent = new Map<string, StudioChangeRun[]>();
  for (const run of Object.values(runs)) {
    if (run.entryId === null || !agentIds.includes(run.entryId)) continue;
    byAgent.set(run.entryId, [...(byAgent.get(run.entryId) ?? []), run]);
  }
  return agentIds.flatMap((id) => (byAgent.get(id) ?? [])
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, ASKING_TURNS_PER_AGENT)
    .map((run) => ({ runId: run.id, entryId: id, status: run.status })));
}

/** An ask's outcome as its run's status: answered, no answer, still open, or a timed-out ask that stopped or can still be collected. */
function runStatus(status: StudioAskedRun["status"], open: boolean): StudioRunStatus {
  switch (status) {
    case "done": return "succeeded";
    case "open":
    case "running": return "running";
    case "timed_out": return open ? "running" : "cancelled";
    default: return "failed";
  }
}

/** Each asked agent's newest asked run in `read` (the asking turns' trees, by the asking agent), named by `label`. */
export function askedLastRuns(read: readonly { readonly entryId: string; readonly tree: StudioTraceTree }[], label: (entryId: string) => string): ReadonlyMap<string, AskedLastRun> {
  const last = new Map<string, AskedLastRun>();
  for (const { entryId, tree } of read) {
    for (const asked of tree.askedRuns ?? []) {
      if (asked.agentId === null || asked.agentId === "") continue;
      const senders = tree.nodes.filter((item): item is StudioTraceToolCall =>
        item.kind === "tool" && item.call.toolName === "ask_agent" && item.call.callId === (asked.askCallId ?? asked.callId));
      const childId = (node: (typeof senders)[number]) => node.call.ask?.runId ?? node.call.askedRunId;
      const node = senders.find((item) => childId(item) === (asked.toRunId ?? asked.runId)) ??
        (senders.length === 1 && childId(senders[0]!) === undefined ? senders[0] : undefined);
      const at = node?.endedAt ?? node?.startedAt ?? tree.endedAt ?? tree.startedAt;
      if (at === null) continue;
      const held = last.get(asked.agentId);
      if (held !== undefined && Date.parse(held.at) > Date.parse(at)) continue;
      const status = runStatus(asked.status, node?.call.ask?.open === true);
      last.set(asked.agentId, { at, status, askedBy: label(entryId) });
    }
  }
  return last;
}
