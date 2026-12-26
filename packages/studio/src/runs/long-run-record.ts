// Core's record of a very long run: one concern. A record holds a run's checkpoints and its events, and each checkpointed
// event holds its checkpoint once more, so past LONG_RECORD_MIN it can no longer be saved (SQLite's is one JavaScript string,
// about 512 Mi characters at most; Postgres takes 255 MiB in one JSON value), and every list of runs would read it whole.
// Such a record names what Studio stores beside it instead of holding it again:
// - an event keeps the id of its checkpoint; the run's event log, which streams replay, has every event whole;
// - a run that ended keeps its first and its newest checkpoint, the form its index row has (runs/checkpoint-rows.ts), and a
//   reader takes those between them from the index (runs/completed-checkpoints.ts). A run that waits keeps them all: its resume reads them from the record.

import type { AgentWorkflowCheckpoint, JsonObject, WorkflowRunCreate } from "@omega/core";

/** The JSON (in UTF-16 units) of events and checkpoints from which a record is a long run's: 192 Mi. */
export const LONG_RECORD_MIN = 192 * 1024 * 1024;

/** The lists of checkpoints the run index holds, every one, as the writer of the record said. */
const stored = new WeakSet<readonly AgentWorkflowCheckpoint[]>();

/** Says that the run index holds each of these checkpoints, so a long run's record need not. */
export function markCheckpointsStored(checkpoints: readonly AgentWorkflowCheckpoint[]): void {
  stored.add(checkpoints);
}

export function checkpointsAreStored(checkpoints: readonly AgentWorkflowCheckpoint[]): boolean {
  return stored.has(checkpoints);
}

/** The record as it is saved: as given, or, of a very long run, without the second copies (see the top of this file). */
export function recordToSave(
  record: WorkflowRunCreate,
  limit: number = LONG_RECORD_MIN,
): WorkflowRunCreate {
  const { run, streamEvents: events = [] } = record;
  if (fits(run.checkpoints, events, limit)) return record;
  const held = new Set(run.checkpoints.map((checkpoint) => checkpoint.id));
  const ended =
    run.status !== "waiting" && run.checkpoints.length > 2 && checkpointsAreStored(run.checkpoints);
  return {
    ...record,
    ...(ended
      ? { run: { ...run, checkpoints: [run.checkpoints[0]!, run.checkpoints.at(-1)!] } }
      : {}),
    streamEvents: events.map((event) => {
      const id = checkpointIdOf(event);
      if (id === undefined || !held.has(id)) return event;
      const { checkpoint: _checkpoint, ...rest } = event;
      return { ...rest, checkpointId: id };
    }),
  };
}

function checkpointIdOf(event: JsonObject): string | undefined {
  const checkpoint = Object.hasOwn(event, "checkpoint") ? event.checkpoint : undefined;
  if (typeof checkpoint !== "object" || checkpoint === null || Array.isArray(checkpoint))
    return undefined;
  const id = Object.hasOwn(checkpoint, "id") ? checkpoint.id : undefined;
  return typeof id === "string" ? id : undefined;
}

// Counted up to the limit only. A value past the engine's longest string is over it too.
function fits(checkpoints: readonly unknown[], events: readonly unknown[], limit: number): boolean {
  let length = 0;
  try {
    for (const list of [checkpoints, events])
      for (const item of list) {
        length += JSON.stringify(item).length + 1;
        if (length > limit) return false;
      }
  } catch (error) {
    if (error instanceof RangeError) return false;
    throw error;
  }
  return true;
}
