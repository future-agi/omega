// A run as its row says it, without its checkpoints: one concern. A long run's checkpoints are many rows
// (runs/checkpoint-rows.ts), and most reads of a run ask only for its status, input, workflow or owner. Those read the row
// alone, so they take the same time for a run of any length, and a run whose checkpoints are too large to read can still be
// listed, waited for, stopped and deleted. `StudioRunRow` has no `checkpoints`: a read that needs them asks the index's `get`.

import type { StudioRunIndex, StudioRunIndexEntry } from "./run-index.js";
import type { StudioRunIndexStore } from "./run-store.js";

/** How much of a run is read: `row` leaves its checkpoints out, however many, and `light` its steps and published metadata too. */
export type StudioRunRead = "whole" | "row" | "light";

export type StudioRunRow = Omit<StudioRunIndexEntry, "checkpoints">;

export type StudioLightRun = Omit<StudioRunRow, "steps" | "publishedMetadata" | "startMetadata">;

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
  return given[1] === "row" || given[1] === "light" ? given[1] : "whole";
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

/** The run's status, owner, input and times: a long run's steps are some megabytes too. */
export function lightRun(
  index: Pick<StudioRunIndexStore, "get">,
  id: string,
): Promise<StudioLightRun | undefined> {
  return readRun(index, id, "light");
}

/**
 * What a list says of a run: its row without its input, its steps and its checkpoints, but for the newest checkpoint of a bridge
 * run, which says whether its agent waits at a question of its own (threads/run-views.ts).
 */
export type StudioListedRun = Pick<
  StudioRunIndexEntry,
  | "id"
  | "workflowId"
  | "status"
  | "owner"
  | "traceId"
  | "createdAt"
  | "updatedAt"
  | "lastCheckpointId"
  | "workflow"
  | "checkpoints"
>;

type Many = "list" | "running";

/** Every indexed run (`list`, newest first), or those some process says it executes now, read as asked. */
export function readRuns<Index extends { readonly [one in Many]: () => unknown }, One extends Many>(
  index: Index,
  which: One,
  read: StudioRunRead,
): ReturnType<Index[One]> {
  return (index[which] as unknown as (read: StudioRunRead) => ReturnType<Index[One]>).call(index, read);
}

/** Every indexed run, newest first, as a list needs it: a thousand long runs take no more memory than their names and graphs. */
export function listedRuns(
  index: Pick<StudioRunIndexStore, "list" | "running">,
): Promise<readonly StudioListedRun[]> {
  return readRuns(index, "list", "row");
}

/** The kind of read a call of an index's `list` or `running` asked for: `given` is that call's `arguments`. */
export function listOf(given: ArrayLike<unknown>): StudioRunRead {
  return given[0] === "row" ? "row" : "whole";
}
