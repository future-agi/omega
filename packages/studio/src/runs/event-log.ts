// The durable per-run event log: one concern. Every runner event of a run is appended here, synchronously
// and with the next contiguous seq (1, 2, 3, ...), BEFORE it is fanned out to live subscribers, so the SSE
// `id:` a client saw is always a stored position, and a replay after a restart serves the same ids. Only a power cut can take
// pieces of a streamed answer back (isStreamedPiece); the events after it get their ids, which a client may have seen before.
// A checkpoint holds every step so far, so a long run's checkpointed events, each stored whole, take the square of its length
// (137 MB at 500 small steps). Past LONG_CHECKPOINT such an event is stored with only the difference to the checkpointed event
// before it, and whole again as soon as the differences since the last whole one would be longer than that one: a run then takes
// about twice what is new in it, and reading one event at most about twice what it holds. `list` gives every event back whole.

import type { JsonObject, JsonValue } from "@omega/core";
import { STUDIO_MODEL_DELTA_EVENT_KIND } from "@omega/studio-protocol";
import { changes, sqliteWrite, withoutDiskWait, type SqliteConnection } from "../store/sqlite.js";
import { consumeApprovalDecisions } from "./approval-recovery.js";
import { applyDifference, differenceBetween, sameJson, type JsonDifference } from "./checkpoint-difference.js";
import { BULK_EVENT_KINDS, leavesBulkOut } from "./event-read.js";
import { StudioRunOwnershipLost } from "./run-index.js";

export interface StudioLoggedEvent {
  readonly seq: number;
  readonly event: JsonObject;
}

/** The JSON (in UTF-16 units) of a checkpointed event from which on the next ones are stored as differences: 64 Ki. */
export const LONG_CHECKPOINT = 64 * 1024;

/** How many runs' newest checkpoints the log remembers: a run it has forgotten stores its next one whole. */
const REMEMBERED_RUNS = 64;

/** The newest checkpoint a run has stored, and what the ones since the last whole event take. */
interface StoredCheckpoint {
  readonly seq: number;
  readonly checkpoint: JsonObject;
  readonly whole: number;
  readonly since: number;
}

/** An event's row text, and what is remembered of it once it has its seq. */
interface EventRow {
  readonly text: string;
  readonly checkpoint?: Omit<StoredCheckpoint, "seq">;
}

export class StudioApprovalDispatchMismatch extends Error {
  constructor(readonly runId: string) {
    super(`Approval dispatch execution ID does not match the stored execution ID for Studio run ${runId}. ` +
      "Do not retry the approval. Give this run ID and the approval receipt ID, if available, to the Studio operator.");
    this.name = "StudioApprovalDispatchMismatch";
  }
}

export class StudioEventLog {
  private readonly newest = new Map<string, StoredCheckpoint>();

  constructor(private readonly db: SqliteConnection) {}

  /**
   * Appends one event for the attempt that owns the run and returns its seq: one more than the run's last,
   * starting at 1. An attempt that no longer owns the run (another took it over) appends nothing and throws.
   */
  append(runId: string, ownerAttempt: string, event: JsonObject, approvalDispatch?: string): number {
    if (approvalDispatch === undefined) {
      const append = () => this.appendEvent(runId, ownerAttempt, event);
      return isStreamedPiece(event) ? withoutDiskWait(this.db, append) : append();
    }
    return sqliteWrite(this.db, () => {
      const seq = this.appendEvent(runId, ownerAttempt, event);
      const row = this.db.prepare(`SELECT execution_id, input_json, core_claim_id, last_checkpoint_id FROM studio_runs
        WHERE id = ? AND owner_attempt = ?`).get(runId, ownerAttempt);
      if (row === undefined) throw new StudioRunOwnershipLost(runId);
      if (row.execution_id !== approvalDispatch) throw new StudioApprovalDispatchMismatch(runId);
      const consumed = consumeApprovalDecisions(row.input_json, row.core_claim_id, row.last_checkpoint_id);
      if (consumed !== undefined && changes(this.db.prepare("UPDATE studio_runs SET input_json = ? WHERE id = ? AND owner_attempt = ?")
        .run(consumed, runId, ownerAttempt)) !== 1) throw new StudioRunOwnershipLost(runId);
      return seq;
    });
  }

  private appendEvent(runId: string, ownerAttempt: string, event: JsonObject): number {
    const stored = eventRow(event, this.storedCheckpoint(runId, event));
    // The fence is the outer WHERE: an aggregate alone always yields a row, even for a refused owner.
    const row = this.db.prepare(`
      INSERT INTO studio_run_events (run_id, seq, kind, event_json)
      SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM studio_run_events WHERE run_id = ?), ?, ?
      WHERE EXISTS (SELECT 1 FROM studio_runs WHERE id = ? AND owner_attempt = ?)
      RETURNING seq
    `).get(runId, runId, eventKind(event), stored.text, runId, ownerAttempt);
    if (row === undefined) throw new StudioRunOwnershipLost(runId);
    const seq = Number(row.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Studio could not append an event for run ${runId}`);
    this.remember(runId, event, stored.checkpoint === undefined ? undefined : { ...stored.checkpoint, seq });
    return seq;
  }

  private remember(runId: string, event: JsonObject, stored: StoredCheckpoint | undefined): void {
    if (stored === undefined && !(ENDS.has(eventKind(event)) && isOwnEvent(event))) return;
    this.newest.delete(runId);
    if (stored === undefined || stored.whole < LONG_CHECKPOINT) return;
    this.newest.set(runId, stored);
    if (this.newest.size > REMEMBERED_RUNS) this.newest.delete(this.newest.keys().next().value!);
  }

  /** The checkpoint `event`'s own can be a difference to. A transaction that was taken back took its row too, so the row is looked at. */
  private storedCheckpoint(runId: string, event: JsonObject): StoredCheckpoint | undefined {
    const before = ownCheckpoint(event) === undefined ? undefined : this.newest.get(runId);
    if (before === undefined) return undefined;
    const row = this.db.prepare("SELECT instr(event_json, ?) AS at FROM studio_run_events WHERE run_id = ? AND seq = ? AND kind = 'workflow.checkpointed'")
      .get(JSON.stringify(before.checkpoint.id), runId, before.seq);
    return Number(row?.at ?? 0) > 0 ? before : undefined;
  }

  /**
   * Appends one event as `append` does, and runs `alongside` (the index saving the same event's checkpoint) in the same
   * transaction, or in a savepoint of one the caller holds: one commit stores both, and a throw from either stores
   * neither. Returns the event's seq.
   */
  appendWith(runId: string, ownerAttempt: string, event: JsonObject, alongside: () => void, approvalDispatch?: string): number {
    return sqliteWrite(this.db, () => {
      const seq = this.append(runId, ownerAttempt, event, approvalDispatch);
      alongside();
      return seq;
    });
  }

  /**
   * Stores the full form of events that were stored without their checkpoint (durability `exit`), in one
   * transaction with `alongside` (the index saving the same checkpoints), so the two never disagree on disk.
   */
  completeUnsaved(runId: string, events: readonly StudioLoggedEvent[], alongside: () => void): void {
    sqliteWrite(this.db, () => {
      alongside();
      const update = this.db.prepare("UPDATE studio_run_events SET event_json = ? WHERE run_id = ? AND seq = ?");
      let before: StoredCheckpoint | undefined;
      for (const { seq, event } of events) {
        const { text, checkpoint } = eventRow(event, before);
        changes(update.run(text, runId, seq));
        if (checkpoint !== undefined) before = { ...checkpoint, seq };
      }
    });
  }

  /** The run's events after `afterSeq`, in seq order. A long run's checkpoints share their unchanged parts: nothing may write to them. */
  list(runId: string, afterSeq = 0): StudioLoggedEvent[] {
    const without = leavesBulkOut(arguments) ? BULK_EVENT_KINDS : [];
    return this.db.prepare(`SELECT seq, event_json FROM studio_run_events WHERE run_id = ? AND seq > ?${" AND kind <> ?".repeat(without.length)} ORDER BY seq ASC`)
      .all(runId, afterSeq, ...without)
      .map(this.wholeEvents(runId));
  }

  /** Reads a run's rows, given in seq order, as the events that were appended. */
  private wholeEvents(runId: string): (row: Record<string, unknown>) => StudioLoggedEvent {
    let before: { readonly seq: number; readonly checkpoint: JsonObject } | undefined;
    return (row) => {
      const seq = Number(row.seq);
      let event = JSON.parse(String(row.event_json)) as JsonObject;
      const delta = storedDelta(event);
      if (delta !== undefined) event = wholeEvent(event, delta, before?.seq === delta.seq ? before.checkpoint : this.checkpointAt(runId, delta.seq));
      const checkpoint = ownCheckpoint(event);
      if (checkpoint !== undefined) before = { seq, checkpoint };
      return { seq, event };
    };
  }

  /** The checkpoint of one stored event: from the last whole one before it on. */
  private checkpointAt(runId: string, seq: number): JsonObject {
    const read = this.db.prepare("SELECT event_json FROM studio_run_events WHERE run_id = ? AND seq = ?");
    const differences: JsonDifference[] = [];
    for (let at = seq; ;) {
      const row = read.get(runId, at);
      const event = row === undefined ? undefined : JSON.parse(String(row.event_json)) as JsonObject;
      const delta = event === undefined ? undefined : storedDelta(event);
      if (delta !== undefined && delta.seq < at) { differences.push(delta.difference); at = delta.seq; continue; }
      const whole = event === undefined ? undefined : ownCheckpoint(event);
      if (whole === undefined) throw new Error(`A stored checkpoint of Studio run ${runId} cannot be read`);
      return differences.reduceRight<JsonObject>((checkpoint, difference) => applyDifference(checkpoint, difference) as JsonObject, whole);
    }
  }

  workflowRunOfAgent(agentRunId: string): string | undefined {
    // A Studio model call ID starts with its full agent run ID, even before its workflow step closes (calls/model-calls.ts).
    const prefix = `model_${agentRunId}_`;
    const ids = this.db.prepare(`SELECT DISTINCT e.run_id FROM studio_run_events AS e
      JOIN studio_runs AS r ON r.id = e.run_id
      WHERE ((e.kind = 'studio.model.called' AND substr(json_extract(e.event_json, '$.metadata.modelCall.callId'), 1, ?) = ?) OR
        (e.kind IN ('workflow.step.finished', 'workflow.step.failed', 'workflow.step.waiting') AND json_extract(e.event_json, '$.step.runtimeRunId') = ?) OR
        (e.kind = 'studio.subgraph' AND (coalesce(json_extract(e.event_json, '$.metadata.event.runtimeRunId'),
          json_extract(e.event_json, '$.metadata.event.step.runtimeRunId')) = ? OR
          substr(json_extract(e.event_json, '$.metadata.event.metadata.modelCall.callId'), 1, ?) = ?)))
      LIMIT 2`).all(prefix.length, prefix, agentRunId, agentRunId, prefix.length, prefix);
    return ids.length === 1 ? String(ids[0]!.run_id) : undefined;
  }

  count(runId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM studio_run_events WHERE run_id = ?").get(runId);
    return Number(row?.n ?? 0);
  }

  /**
   * Brings the log up to a stored record's events when the record has more (a run that predates the log, or
   * one another tool continued): those events get the next seqs, in order. A log already as long as the
   * record, or longer (an interrupted attempt's events), is left alone. Returns the run's event count.
   */
  catchUp(runId: string, recorded: readonly JsonObject[]): number {
    return sqliteWrite(this.db, () => {
      const existing = this.count(runId);
      if (recorded.length <= existing) return existing;
      const insert = this.db.prepare("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES (?, ?, ?, ?)");
      recorded.slice(existing).forEach((event, index) => { changes(insert.run(runId, existing + index + 1, eventKind(event), JSON.stringify(event))); });
      return recorded.length;
    });
  }
}

/**
 * A piece of a model's answer as it streams. There are hundreds in one answer, each stands in the call's own event again when
 * the answer ends, and the run waits for each to be stored: a store does not make them wait for the disk.
 */
export function isStreamedPiece(event: JsonObject): boolean {
  return event.kind === "workflow.model.stream" || event.kind === STUDIO_MODEL_DELTA_EVENT_KIND;
}

function eventKind(event: JsonObject): string {
  return typeof event.kind === "string" ? event.kind : "workflow.event";
}

/** The events after which a run stores no more checkpoints, unless it is taken up again. */
const ENDS: ReadonlySet<string> = new Set(["workflow.finished", "workflow.failed"]);

const isObject = (value: JsonValue | undefined): value is JsonObject => typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether the event is the run's, and not one of a run inside it. */
const isOwnEvent = (event: JsonObject): boolean => !(Array.isArray(event.path) && event.path.length > 0);

/** The run's own checkpoint in a checkpointed event. */
function ownCheckpoint(event: JsonObject): JsonObject | undefined {
  const { checkpoint } = event;
  return event.kind === "workflow.checkpointed" && isOwnEvent(event) && isObject(checkpoint) && typeof checkpoint.id === "string" ? checkpoint : undefined;
}

/** The event as it is stored: its checkpoint as the difference to `before` when that is shorter, else whole. */
function eventRow(event: JsonObject, before: StoredCheckpoint | undefined): EventRow {
  const checkpoint = ownCheckpoint(event);
  if (checkpoint === undefined) return { text: JSON.stringify(event) };
  const text = before === undefined || before.whole < LONG_CHECKPOINT ? undefined : differenceText(event, checkpoint, before);
  if (text !== undefined && before!.since + text.length < before!.whole) {
    return { text, checkpoint: { checkpoint, whole: before!.whole, since: before!.since + text.length } };
  }
  const whole = JSON.stringify(event);
  return { text: whole, checkpoint: { checkpoint, whole: whole.length, since: 0 } };
}

/**
 * `{ ..., checkpointId, checkpointDelta: { seq, difference } }` with the id where the checkpoint was: to a release from before
 * this, an event whose checkpoint was not saved (runs/durability.ts). Undefined when it would not read back as the same event.
 */
function differenceText(event: JsonObject, checkpoint: JsonObject, before: StoredCheckpoint): string | undefined {
  if (Object.hasOwn(event, "checkpointId") || Object.hasOwn(event, "checkpointDelta")) return undefined;
  const difference = differenceBetween(before.checkpoint, checkpoint) ?? { o: {} };
  const fields = Object.entries(event).map(([key, value]): [string, JsonValue] => key === "checkpoint" ? ["checkpointId", checkpoint.id!] : [key, value]);
  const text = JSON.stringify({ ...Object.fromEntries(fields), checkpointDelta: { seq: before.seq, difference } });
  try {
    const read = JSON.parse(text) as JsonObject;
    return sameJson(wholeEvent(read, storedDelta(read)!, before.checkpoint), event) ? text : undefined;
  } catch { return undefined; }
}

function storedDelta(event: JsonObject): { readonly seq: number; readonly difference: JsonDifference } | undefined {
  const { checkpointDelta } = event;
  return event.kind === "workflow.checkpointed" && event.checkpoint === undefined && isObject(checkpointDelta)
    && typeof checkpointDelta.seq === "number" && isObject(checkpointDelta.difference)
    ? { seq: checkpointDelta.seq, difference: checkpointDelta.difference as JsonDifference } : undefined;
}

function wholeEvent(event: JsonObject, delta: { readonly difference: JsonDifference }, before: JsonObject): JsonObject {
  const checkpoint = applyDifference(before, delta.difference) as JsonObject;
  return Object.fromEntries(Object.entries(event).flatMap(([key, value]): [string, JsonValue][] =>
    key === "checkpointDelta" ? [] : [key === "checkpointId" ? ["checkpoint", checkpoint] : [key, value]]));
}
