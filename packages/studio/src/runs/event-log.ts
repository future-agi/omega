// The durable per-run event log: one concern. Every runner event of a run is appended here, synchronously
// and with the next contiguous seq (1, 2, 3, ...), BEFORE it is fanned out to live subscribers, so the SSE
// `id:` a client saw is always a stored position, and a replay after a restart serves the same ids. Only a power cut can take
// pieces of a streamed answer back (isStreamedPiece); the events after it get their ids, which a client may have seen before.

import type { JsonObject } from "@omega/core";
import { STUDIO_MODEL_DELTA_EVENT_KIND } from "@omega/studio-protocol";
import { changes, sqliteWrite, withoutDiskWait, type SqliteConnection } from "../store/sqlite.js";
import { consumeApprovalDecisions } from "./approval-recovery.js";
import { BULK_EVENT_KINDS, leavesBulkOut } from "./event-read.js";
import { StudioRunOwnershipLost } from "./run-index.js";

export interface StudioLoggedEvent {
  readonly seq: number;
  readonly event: JsonObject;
}

export class StudioApprovalDispatchMismatch extends Error {
  constructor(readonly runId: string) {
    super(`Approval dispatch execution ID does not match the stored execution ID for Studio run ${runId}. ` +
      "Do not retry the approval. Give this run ID and the approval receipt ID, if available, to the Studio operator.");
    this.name = "StudioApprovalDispatchMismatch";
  }
}

export class StudioEventLog {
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
    // The fence is the outer WHERE: an aggregate alone always yields a row, even for a refused owner.
    const row = this.db.prepare(`
      INSERT INTO studio_run_events (run_id, seq, kind, event_json)
      SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM studio_run_events WHERE run_id = ?), ?, ?
      WHERE EXISTS (SELECT 1 FROM studio_runs WHERE id = ? AND owner_attempt = ?)
      RETURNING seq
    `).get(runId, runId, eventKind(event), JSON.stringify(event), runId, ownerAttempt);
    if (row === undefined) throw new StudioRunOwnershipLost(runId);
    const seq = Number(row.seq);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Studio could not append an event for run ${runId}`);
    return seq;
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
      for (const item of events) changes(update.run(JSON.stringify(item.event), runId, item.seq));
    });
  }

  /** The run's events after `afterSeq`, in seq order. */
  list(runId: string, afterSeq = 0): StudioLoggedEvent[] {
    const without = leavesBulkOut(arguments) ? BULK_EVENT_KINDS : [];
    return this.db.prepare(`SELECT seq, event_json FROM studio_run_events WHERE run_id = ? AND seq > ?${" AND kind <> ?".repeat(without.length)} ORDER BY seq ASC`)
      .all(runId, afterSeq, ...without)
      .map((row) => ({ seq: Number(row.seq), event: JSON.parse(String(row.event_json)) as JsonObject }));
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
