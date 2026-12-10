// The tool calls that wait for a person, as clients see them: one concern. Such a call waits in a `tool` interrupt
// that is pending, or that a decision holds (`resolving`) until the run has taken it: clients see that row pending,
// and the run has not begun the call. A run's trace, a node's Calls and every thread's status read these rows, so
// none of them can count a wait another does not.

import { isStudioToolWait } from "@omega/studio-protocol";
import { publicInterruptStatus, type StudioInterruptRow, type StudioInterruptStore } from "../interrupts/interrupt-store.js";

/** Whether this row is a tool call waiting for a person, as clients see it. */
export function isToolWaitRow(row: Pick<StudioInterruptRow, "kind" | "status">): boolean {
  return isStudioToolWait({ kind: row.kind, status: publicInterruptStatus(row) });
}

/** One run's tool calls waiting for a person, oldest first. */
export function runToolWaits(store: StudioInterruptStore, runId: string): StudioInterruptRow[] {
  return store.forRun(runId).filter(isToolWaitRow);
}

/** The runs with a tool call waiting for a person now, by id: what a thread's status reads. */
export function toolWaitingRunIds(store: StudioInterruptStore): Set<string> {
  return new Set(store.list(["pending", "resolving"]).filter(isToolWaitRow).map((row) => row.runId));
}
