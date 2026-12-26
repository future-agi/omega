// The run event log (runs/event-log.ts) on the Postgres store: contiguous seqs from 1 per run, appended only by the
// attempt that owns the run. Every write that allocates seqs first takes the run's transaction advisory lock (held
// whether or not the run has an index row yet: a log is caught up before the row exists when a stored record is resumed),
// so two replicas writing at once queue on it and each reads the seqs the other just wrote: unique, gap-free and in
// order. An append also locks the run's row with its owner fence. The (run_id, seq) primary key backs both up.

import type { JsonObject } from "@omega/core";
import { consumeApprovalDecisions } from "./approval-recovery.js";
import { isStreamedPiece, StudioApprovalDispatchMismatch, type StudioLoggedEvent } from "./event-log.js";
import { BULK_EVENT_KINDS, leavesBulkOut } from "./event-read.js";
import { inAmbientTransaction, query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { StudioRunOwnershipLost } from "./run-index.js";
import type { StudioRunEventStore } from "./run-store.js";

/** The run's event-log lock, for the rest of the transaction. `streamed`: a transaction whose commit does not wait for the disk (event-log.ts isStreamedPiece). */
function lockRunLog(sql: Transact, runId: string, streamed = false): Promise<unknown> {
  return sql(`SELECT pg_advisory_xact_lock(hashtext($1))${streamed ? ", set_config('synchronous_commit', 'off', true)" : ""}`, [`omega-studio-run-events:${runId}`]);
}

function eventKind(event: JsonObject): string {
  return typeof event.kind === "string" ? event.kind : "workflow.event";
}

/** One event appended inside the caller's transaction (its own, or a revision gate's): the log lock, the owner fence, the next seq. */
export async function appendRunEvent(sql: Transact, runId: string, ownerAttempt: string, event: JsonObject, approvalDispatch?: string, ownerRuntime?: string | null, streamed = false): Promise<number> {
  await lockRunLog(sql, runId, streamed);
  // The owner fence, holding the row so the owner cannot change before the event and its consumption marker commit.
  // A checkpoint commit also fences the runtime here, instead of waiting for a different runtime's row lock.
  const columns = approvalDispatch === undefined ? "1" : "execution_id, core_claim_id, last_checkpoint_id, input_json";
  const fence = `SELECT ${columns} FROM studio_runs WHERE id = $1 AND owner_attempt = $2`;
  const owner = ownerRuntime === undefined
    ? (await sql(`${fence} FOR UPDATE`, [runId, ownerAttempt])).rows[0]
    : (await sql(`${fence} AND owner_runtime IS NOT DISTINCT FROM $3 FOR UPDATE`, [runId, ownerAttempt, ownerRuntime])).rows[0];
  if (owner === undefined) throw new StudioRunOwnershipLost(runId);
  if (approvalDispatch !== undefined) {
    if (owner.execution_id !== approvalDispatch) throw new StudioApprovalDispatchMismatch(runId);
    const consumed = consumeApprovalDecisions(owner.input_json, owner.core_claim_id, owner.last_checkpoint_id);
    if (consumed !== undefined && (await sql("UPDATE studio_runs SET input_json = $1 WHERE id = $2 AND owner_attempt = $3 RETURNING id",
      [consumed, runId, ownerAttempt])).rows.length !== 1) throw new StudioRunOwnershipLost(runId);
  }
  const row = (await sql(`INSERT INTO studio_run_events (run_id, seq, kind, event_json)
    SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3 FROM studio_run_events WHERE run_id = $1
    RETURNING seq`, [runId, eventKind(event), JSON.stringify(event)])).rows[0];
  const seq = Number(row?.seq);
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Studio could not append an event for run ${runId}`);
  return seq;
}

/** The full copies of events stored without their checkpoint, written inside the caller's transaction. */
export async function completeUnsavedRunEvents(sql: Transact, runId: string, events: readonly StudioLoggedEvent[]): Promise<void> {
  for (const item of events) {
    await sql("UPDATE studio_run_events SET event_json = $1 WHERE run_id = $2 AND seq = $3", [JSON.stringify(item.event), runId, item.seq]);
  }
}

/** Brings the log up to a stored record's events inside the caller's transaction; returns the run's event count. */
export async function catchUpRunEvents(sql: Transact, runId: string, recorded: readonly JsonObject[]): Promise<number> {
  await lockRunLog(sql, runId);
  const existing = Number((await sql("SELECT COUNT(*)::integer AS n FROM studio_run_events WHERE run_id = $1", [runId])).rows[0]?.n ?? 0);
  if (recorded.length <= existing) return existing;
  for (const [index, event] of recorded.slice(existing).entries()) {
    await sql("INSERT INTO studio_run_events (run_id, seq, kind, event_json) VALUES ($1, $2, $3, $4)",
      [runId, existing + index + 1, eventKind(event), JSON.stringify(event)]);
  }
  return recorded.length;
}

export class PostgresStudioRunEventStore implements StudioRunEventStore {
  constructor(private readonly pool: PostgresPool) {}

  append(runId: string, ownerAttempt: string, event: JsonObject, approvalDispatch?: string): Promise<number> {
    const streamed = approvalDispatch === undefined && isStreamedPiece(event) && !inAmbientTransaction(this.pool);
    return transaction(this.pool, "append a run event", (sql) => appendRunEvent(sql, runId, ownerAttempt, event, approvalDispatch, undefined, streamed));
  }

  /** `alongside` runs first, inside the transaction: when it throws, no event changes. */
  completeUnsaved(runId: string, events: readonly StudioLoggedEvent[], alongside: () => void): Promise<void> {
    return transaction(this.pool, "complete unsaved run events", async (sql) => {
      alongside();
      await completeUnsavedRunEvents(sql, runId, events);
    });
  }

  async list(runId: string, afterSeq = 0): Promise<StudioLoggedEvent[]> {
    const without = leavesBulkOut(arguments) ? BULK_EVENT_KINDS : [];
    const result = await query(this.pool, "read run events",
      `SELECT seq, event_json FROM studio_run_events WHERE run_id = $1 AND seq > $2${without.map((_, at) => ` AND kind <> $${String(at + 3)}`).join("")} ORDER BY seq ASC`, [runId, afterSeq, ...without]);
    return result.rows.map((row) => ({ seq: Number(row.seq), event: JSON.parse(String(row.event_json)) as JsonObject }));
  }

  async workflowRunOfAgent(agentRunId: string): Promise<string | undefined> {
    // Match the complete agent run portion of a Studio model call ID, even before the workflow step closes.
    const prefix = `model_${agentRunId}_`;
    const { rows } = await query(this.pool, "look up the workflow run of an agent run", `SELECT DISTINCT e.run_id FROM studio_run_events AS e
      JOIN studio_runs AS r ON r.id = e.run_id
      WHERE strpos(e.event_json, $1) > 0 AND CASE
        -- JSON functions refuse a text with a NUL or half of an emoji. A field and its value in quotes can stand in it only as such.
        WHEN e.event_json ~ '\\\\u(0000|d[89a-f])' THEN strpos(e.event_json, '"callId":"' || $2) > 0 OR (e.kind <> 'studio.model.called' AND strpos(e.event_json, '"runtimeRunId":"' || $1 || '"') > 0)
        WHEN e.kind = 'studio.model.called' THEN left(e.event_json::json#>>'{metadata,modelCall,callId}', length($2)) = $2
        WHEN e.kind IN ('workflow.step.finished', 'workflow.step.failed', 'workflow.step.waiting') THEN e.event_json::json#>>'{step,runtimeRunId}' = $1
        WHEN e.kind = 'studio.subgraph' THEN coalesce(e.event_json::json#>>'{metadata,event,runtimeRunId}', e.event_json::json#>>'{metadata,event,step,runtimeRunId}') = $1 OR
          left(e.event_json::json#>>'{metadata,event,metadata,modelCall,callId}', length($2)) = $2 END
      LIMIT 2`, [agentRunId, prefix]);
    return rows.length === 1 ? String(rows[0]!.run_id) : undefined;
  }

  async count(runId: string): Promise<number> {
    const row = (await query(this.pool, "count run events", "SELECT COUNT(*)::integer AS n FROM studio_run_events WHERE run_id = $1", [runId])).rows[0];
    return Number(row?.n ?? 0);
  }

  catchUp(runId: string, recorded: readonly JsonObject[]): Promise<number> {
    return transaction(this.pool, "catch up run events", (sql) => catchUpRunEvents(sql, runId, recorded));
  }
}
