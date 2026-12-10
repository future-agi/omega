// A child step's calls, kept to those its run made: one concern, pure. A child graph's node runs in the child run, whose
// events the parent run's log keeps under the child's own node ids, so its calls are read by that id and kept to the
// ones made while the step's record ran.

import type { NodeCallsState } from "./useNodeCalls.js";

/** Where a node of a child graph ran: its own node id in the child run, and the step record the map read for it. */
export interface CallsInside { readonly localId: string; /** The child run's namespace (`outer`, `fan[2]`, then deeper), when the map knows it: names its live text. */ readonly ns?: readonly string[] | undefined; readonly record: { readonly startedAt: string; readonly endedAt: string } | undefined }

/**
 * A child step's calls: the parent run's events keep the child's own node ids, so its node's calls are those made while
 * its record ran (none when it has no record). Without `inside`, the state as read.
 */
export function callsInside(state: NodeCallsState, inside: CallsInside | undefined): NodeCallsState {
  if (inside === undefined || state.calls === undefined) return state;
  const from = Date.parse(inside.record?.startedAt ?? ""), to = Date.parse(inside.record?.endedAt ?? "");
  return { ...state, calls: { ...state.calls, calls: state.calls.calls.filter((row) => { const at = Date.parse(row.at); return at >= from - 50 && at <= to + 50; }) } };
}
