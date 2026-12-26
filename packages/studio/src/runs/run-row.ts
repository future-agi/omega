// A run as its row says it, without its checkpoints: one concern. A long run's checkpoints are many rows
// (runs/checkpoint-rows.ts), and most reads of a run ask only for its status, input, workflow or owner. Those read the row
// alone, so they take the same time for a run of any length, and a run whose checkpoints are too large to read can still be
// listed, waited for, stopped and deleted. `StudioRunRow` has no `checkpoints`: a read that needs them asks the index's `get`.

import type { StudioRunIndex, StudioRunIndexEntry } from "./run-index.js";
import type { StudioRunIndexStore } from "./run-store.js";

/** How much of a run is read: `row` leaves its checkpoints out, however many. */
export type StudioRunRead = "whole" | "row";

export type StudioRunRow = Omit<StudioRunIndexEntry, "checkpoints">;

// The kind of read is an index's second argument, which its type does not name: a patch adds nothing to the types of
// `@omega/studio`. An index that does not look at it (another store's, a test's) answers with the checkpoints, which nobody reads.
type Get<Index extends { get: unknown }> = Index["get"] extends (id: string) => infer Answer
  ? (id: string, read: StudioRunRead) => Answer
  : never;

/** The run as `index` has it, read as asked. */
export function readRun<
  Index extends Pick<StudioRunIndexStore, "get"> | Pick<StudioRunIndex, "get">,
>(index: Index, id: string, read: StudioRunRead): ReturnType<Index["get"]> {
  return (index.get as unknown as Get<Index>).call(index, id, read) as ReturnType<Index["get"]>;
}

/** The kind of read a call of an index's `get` asked for: `given` is that call's `arguments`. */
export function readOf(given: ArrayLike<unknown>): StudioRunRead {
  return given[1] === "row" ? "row" : "whole";
}

export function runRow(
  index: Pick<StudioRunIndexStore, "get">,
  id: string,
): Promise<StudioRunRow | undefined> {
  return readRun(index, id, "row");
}

/** The same on the SQLite core, for a caller that cannot wait. */
export function runRowSync(
  index: Pick<StudioRunIndex, "get">,
  id: string,
): StudioRunRow | undefined {
  return readRun(index, id, "row");
}
