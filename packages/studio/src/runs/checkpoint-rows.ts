// How a run's checkpoints are stored: one concern, shared by the SQLite run index and the Postgres one.
//
// A run whose checkpoints are small is one row: `studio_runs.checkpoints_json` holds them all, as it always did. Each
// checkpoint of a workflow holds every step so far, so writing them all again at every step costs the square of the run's
// length. Past CHECKPOINTS_IN_ROW_MAX the row therefore holds only the run's first and newest checkpoint, and each earlier
// one is a row of its own in `studio_run_checkpoints`, written once, as its difference to the one before it.
//
// A release from before this table reads and writes such a run by its row alone, as a run with two checkpoints. What it does
// shows in the row, so the earlier rows are read only while they fit it: the first of them is the row's first checkpoint, and
// one of them names the row's second checkpoint as the next one. Checkpoints that release added come after them and are kept; a
// run it pruned, or stored whole again, does not fit any more, and its earlier rows are never read (the next write removes them).
//
// Each earlier checkpoint is read as a row of its own, never as one text of them all: a text past the engine's longest string
// (512 Mi characters) ends the process inside the database driver, where nothing can catch it. What one run's rows hold in all
// is limited too (STORED_CHECKPOINTS_READ_MAX), so that reading one run never takes the server's memory from the others.

import type { AgentWorkflowCheckpoint } from "@omega/core";
import {
  applyDifference,
  differenceBetween,
  sameJson,
  type JsonDifference,
} from "./checkpoint-difference.js";

/** The most JSON (in UTF-16 units) of checkpoints a run's row holds whole: 1 Mi. A longer list is stored in rows. */
export const CHECKPOINTS_IN_ROW_MAX = 1024 * 1024;

/** The most text (in UTF-16 units) of one run's stored checkpoints that is read: 512 Mi. A run with more is stored, and reading it is refused. */
export const STORED_CHECKPOINTS_READ_MAX = 512 * 1024 * 1024;

export const RUN_CHECKPOINTS_TABLE = "studio_run_checkpoints";

/** One earlier checkpoint as stored. `json` is `{"w": checkpoint}`, or `{"d": difference}` to the checkpoint before it. */
export interface StoredCheckpointRow {
  /** The checkpoint's place in the run's list, from 0. */
  readonly seq: number;
  readonly id: string;
  /** The checkpoint after it. */
  readonly nextId: string;
  readonly json: string;
}

/** The first and the last earlier checkpoint a run has stored. */
export interface StoredCheckpointEnds {
  readonly firstId: string;
  readonly last: Pick<StoredCheckpointRow, "seq" | "id" | "nextId">;
}

/**
 * The checkpoints as the row holds them whole, or undefined when they are over the limit. Counted from the newest, the
 * largest one, so a long run's list is not written out only to find that it is too long.
 */
export function checkpointsInRow(
  checkpoints: readonly AgentWorkflowCheckpoint[],
  limit: number = CHECKPOINTS_IN_ROW_MAX,
): string | undefined {
  if (checkpoints.length < 3) return JSON.stringify(checkpoints);
  const parts: string[] = [];
  let length = 1;
  for (let at = checkpoints.length - 1; at >= 0; at -= 1) {
    const part = JSON.stringify(checkpoints[at]);
    length += part.length + 1;
    if (length > limit) return undefined;
    parts.push(part);
  }
  return `[${parts.reverse().join(",")}]`;
}

/** What a long run's row holds: its first and its newest checkpoint. */
export function checkpointEndsJson(checkpoints: readonly AgentWorkflowCheckpoint[]): string {
  return JSON.stringify([checkpoints[0], checkpoints.at(-1)]);
}

/**
 * Where a run that only grows goes on: the place of the first earlier checkpoint that is not stored yet, when the stored
 * ones are the beginning of `checkpoints`; undefined when they are not, and all are written again.
 */
export function nextCheckpointRow(
  checkpoints: readonly AgentWorkflowCheckpoint[],
  stored: StoredCheckpointEnds | undefined,
): number | undefined {
  if (stored === undefined) return undefined;
  const { seq, id, nextId } = stored.last;
  return checkpoints[0]?.id === stored.firstId &&
    checkpoints[seq]?.id === id &&
    checkpoints[seq + 1]?.id === nextId
    ? seq + 1
    : undefined;
}

/** The rows of the earlier checkpoints from `from` on: every one but the newest, which the run's row holds. */
export function* checkpointRows(
  checkpoints: readonly AgentWorkflowCheckpoint[],
  from: number,
): Generator<StoredCheckpointRow> {
  for (let seq = from; seq < checkpoints.length - 1; seq += 1) {
    const checkpoint = checkpoints[seq]!;
    yield {
      seq,
      id: checkpoint.id,
      nextId: checkpoints[seq + 1]!.id,
      json: rowJson(seq === 0 ? undefined : checkpoints[seq - 1], checkpoint),
    };
  }
}

// The difference is kept only when reading it back gives the same checkpoint; otherwise the checkpoint is stored whole.
function rowJson(
  previous: AgentWorkflowCheckpoint | undefined,
  checkpoint: AgentWorkflowCheckpoint,
): string {
  const json =
    previous === undefined
      ? undefined
      : JSON.stringify({ d: differenceBetween(previous, checkpoint) ?? { o: {} } });
  return json !== undefined && readsBack(json, previous, checkpoint)
    ? json
    : JSON.stringify({ w: checkpoint });
}

// A value JSON has no word for (undefined, a function) is lost in the text, and a difference made with it may not even apply.
function readsBack(json: string, previous: unknown, checkpoint: AgentWorkflowCheckpoint): boolean {
  try {
    return sameJson(
      applyDifference(previous, (JSON.parse(json) as { readonly d: JsonDifference }).d),
      checkpoint,
    );
  } catch {
    return false;
  }
}

/** Reading a run whose stored checkpoints are more than one read takes. The run and its rows stay as they are. */
export class StoredCheckpointsTooLarge extends Error {
  constructor(limit: number) {
    super(
      `This run's stored checkpoints are too large to read: more than ${String(Math.floor(limit / (1024 * 1024)))} MB. They stay stored.`,
    );
    this.name = "StoredCheckpointsTooLarge";
  }
}

/**
 * Puts a run's stored checkpoints to those its row holds: `take` gets the rows one by one from `wants` on, and `result` is every
 * checkpoint of the run, or undefined when the rows do not fit the row (see the top of this file). The rows can be younger than
 * the row: a step that came between the two reads added rows after the last one that fits, and that one ends the reading. The
 * checkpoints share their unchanged parts: nothing may write to them.
 */
export class StoredCheckpointsReader {
  private readonly earlier: AgentWorkflowCheckpoint[] = [];
  private next: string | undefined;
  private size = 0;
  private joined = false;

  constructor(
    private readonly inRow: readonly AgentWorkflowCheckpoint[],
    private readonly limit: number = STORED_CHECKPOINTS_READ_MAX,
  ) {
    this.next = inRow.length < 2 ? undefined : inRow[0]!.id;
  }

  /** The place of the row to read next; undefined when no more is wanted. */
  get wants(): number | undefined {
    return this.next === undefined ? undefined : this.earlier.length;
  }

  take(row: StoredCheckpointRow): void {
    if (this.next === undefined) return;
    if (row.id !== this.next || row.seq !== this.earlier.length) {
      this.next = undefined;
      return;
    }
    this.size += row.json.length;
    if (this.size > this.limit) throw new StoredCheckpointsTooLarge(this.limit);
    this.earlier.push(checkpointFromText(row.json, this.earlier.at(-1)));
    this.joined = row.nextId === this.inRow[1]!.id;
    this.next = this.joined ? undefined : row.nextId;
  }

  result(): AgentWorkflowCheckpoint[] | undefined {
    return this.joined ? [...this.earlier, ...this.inRow.slice(1)] : undefined;
  }
}

/** A list of checkpoints as one text each, a stored row's `json`: together far shorter than the list's own JSON. */
export function checkpointTexts(checkpoints: readonly AgentWorkflowCheckpoint[]): string[] {
  return checkpoints.map((checkpoint, at) =>
    rowJson(at === 0 ? undefined : checkpoints[at - 1], checkpoint),
  );
}

/** The checkpoints `checkpointTexts` was given. They share their unchanged parts: nothing may write to them. */
export function checkpointsFromTexts(texts: readonly string[]): AgentWorkflowCheckpoint[] {
  const checkpoints: AgentWorkflowCheckpoint[] = [];
  for (const text of texts) checkpoints.push(checkpointFromText(text, checkpoints.at(-1)));
  return checkpoints;
}

function checkpointFromText(
  text: string,
  previous: AgentWorkflowCheckpoint | undefined,
): AgentWorkflowCheckpoint {
  const { w, d } = JSON.parse(text) as {
    readonly w?: AgentWorkflowCheckpoint;
    readonly d?: JsonDifference;
  };
  if (w === undefined && d === undefined)
    throw new Error("A stored checkpoint of this run cannot be read");
  return w ?? (applyDifference(previous, d!) as AgentWorkflowCheckpoint);
}
