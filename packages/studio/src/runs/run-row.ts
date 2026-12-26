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

/**
 * Which runs belong to a chat session, wherever they were started: those whose input holds the name of the `session` anywhere, and
 * those with these ids. The caller asks each one's input which session it names; of every other run nothing leaves the database.
 */
export interface SessionRuns {
  readonly session: string;
  readonly runs: readonly string[];
}

/** How much is read of many runs. */
type ManyRead = "whole" | "row" | SessionRuns;

/** A run of a session's own, with its input. */
export type StudioSessionRun = Omit<StudioListedRun, "checkpoints"> &
  Pick<StudioRunIndexEntry, "input">;

/** Every indexed run (`list`, newest first), or those some process says it executes now, read as asked. */
export function readRuns<Index extends { readonly [one in Many]: () => unknown }, One extends Many>(
  index: Index,
  which: One,
  read: ManyRead,
): ReturnType<Index[One]> {
  return (index[which] as unknown as (read: ManyRead) => ReturnType<Index[One]>).call(index, read);
}

/** Every indexed run, newest first, as a list needs it: a thousand long runs take no more memory than their names and graphs. */
export function listedRuns(
  index: Pick<StudioRunIndexStore, "list" | "running">,
): Promise<readonly StudioListedRun[]> {
  return readRuns(index, "list", "row");
}

/** The runs that may belong to the session, newest first. An index that does not look at what is asked says every run, which is right as well. */
export function sessionRuns(
  index: Pick<StudioRunIndexStore, "list" | "running">,
  of: SessionRuns,
): Promise<readonly StudioSessionRun[]> {
  return readRuns(index, "list", of);
}

/** The same on the SQLite core, for a caller that cannot wait. */
export function sessionRunsSync(
  index: Pick<StudioRunIndex, "list" | "running">,
  of: SessionRuns,
): readonly StudioSessionRun[] {
  return readRuns(index, "list", of);
}

/** The kind of read a call of an index's `list` or `running` asked for: `given` is that call's `arguments`. */
export function listOf(given: ArrayLike<unknown>): ManyRead {
  const read = given[0] as ManyRead | undefined;
  return read === "row" || (typeof read === "object" && read !== null) ? read : "whole";
}
