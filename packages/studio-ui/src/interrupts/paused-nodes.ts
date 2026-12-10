// Where a LangGraph pause stopped, in the map's names: one concern, pure. The DECISION panel lists a bridged pause's
// pending nodes; the bar under the turns reads a waiting run paused at a bridged static breakpoint as the pause it is
// ("Paused before X"), with the row its Continue decides.

import type { StudioInterrupt, StudioRunStatus } from "@omega/studio-protocol/client";
import { humanize, nodeTitle } from "../story/step-rows.js";
import { isOpenDecision } from "../story/primary.js";
import type { RunPhase } from "../run/status.js";

/** The most pending nodes a pause line names; the rest are counted. */
const MAX_PAUSED_NAMES = 5;

/**
 * The nodes a LangGraph bridged pause reported, with the side it paused on, when that is more than one or a subgraph's
 * (`parent:child`). None for a native breakpoint, for a pause from an older process, and for a single root node.
 */
export function pausedNodes(breakpoint: { readonly before: readonly string[]; readonly after: readonly string[]; readonly listed?: true }):
  { readonly side: "before" | "after"; readonly ids: readonly string[] } | undefined {
  if (breakpoint.listed !== true) return undefined;
  const side = breakpoint.before.length > 0 ? "before" : "after";
  const ids = breakpoint[side];
  return ids.length > 1 || ids.some((id) => id.includes(":")) ? { side, ids } : undefined;
}

/**
 * A pending node's name. A drawn node, a root id, or a declared subgraph node keeps the map's own name; any other qualified
 * id is named by its parent's title and its own segments ("Parent › child"), so a child is not given a root node's label.
 */
export function pausedNodeTitle(graph: Parameters<typeof nodeTitle>[0], id: string): string {
  const titled = nodeTitle(graph, id);
  const drawn = graph?.nodes.some((node) => node.id === id) === true;
  if (drawn || !id.includes(":") || titled !== humanize(id)) return titled;
  const [head, ...rest] = id.split(":");
  return [nodeTitle(graph, head!), ...rest.map(humanize)].join(" › ");
}

/**
 * The bridged static breakpoint a waiting run is paused at: its oldest pending, undecided breakpoint row that carries the
 * pause's lists. None for a run that is not waiting, and none while a decision that is not a breakpoint is open (the run
 * then waits for that decision's card).
 */
export function bridgedPause(status: RunPhase | StudioRunStatus | undefined, decisions: readonly StudioInterrupt[]): StudioInterrupt | undefined {
  if (status !== "waiting" || decisions.some(isOpenDecision)) return undefined;
  return decisions
    .filter((item) => item.kind === "breakpoint" && item.status === "pending" && item.resolution === null && item.breakpoint !== null)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0];
}

/**
 * Where a breakpoint row paused, named: before its `before` nodes, else after its `after` nodes, else at its own node. It
 * reads the row's lists whether or not they were listed, so a row from an older process is named too.
 */
export function pausedWhere(row: Pick<StudioInterrupt, "nodeId" | "breakpoint">, graph: Parameters<typeof nodeTitle>[0]):
  { readonly side: "before" | "after"; readonly names: string } {
  const before = row.breakpoint?.before ?? [], after = row.breakpoint?.after ?? [];
  const side = before.length > 0 ? "before" : "after";
  const listed = side === "before" ? before : after;
  const ids = listed.length > 0 ? listed : [row.nodeId];
  const names = ids.slice(0, MAX_PAUSED_NAMES).map((id) => pausedNodeTitle(graph, id)).join(", ");
  return { side, names: ids.length > MAX_PAUSED_NAMES ? `${names} and ${ids.length - MAX_PAUSED_NAMES} more` : names };
}
