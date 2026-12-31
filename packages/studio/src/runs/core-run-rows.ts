// What a list of runs reads of core's run records: one concern. A record holds every step and every checkpoint of its
// run (and each checkpoint the steps before it), so a list that reads records whole gets slower with the longest run in the
// project, for everybody. Here a list reads one light row per record: its id, its status and a version that moves with every
// save. What else the list needs (the facts below) is read from the record once per version and kept in memory, never on disk.
// A run store Studio does not own has no such rows: its records are read through its own `list` (runs/run-view.ts).

import {
  workflowRunBreakpointPause,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunStatus,
  type WorkflowRunRecord,
  type WorkflowRunStore,
} from "@omega/core";
import { studioChatTurnOf, type StudioChatPosition } from "@omega/studio-protocol";
import type { SqliteConnection } from "../store/sqlite.js";
import { ownField } from "../own-fields.js";

/** One core record's light row. */
export interface StudioCoreRunRow {
  readonly id: string;
  readonly status: AgentWorkflowRunStatus;
  /** Equal versions mean the record was not saved in between. */
  readonly version: string;
  /** Kept in columns beside the record (SQLite): with a run index row of the same end, a list needs no more of the record. */
  readonly columns?: Pick<StudioCoreRunFacts, "workflowId" | "traceId" | "createdAt" | "updatedAt">;
}

/** What a list of runs needs of one core record. */
export interface StudioCoreRunFacts {
  readonly id: string;
  readonly workflowId: string;
  readonly traceId: string;
  readonly status: AgentWorkflowRunStatus;
  /** Stopped at a breakpoint (core's status is then `waiting`). */
  readonly paused: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workflow: AgentWorkflow;
  /** Oldest first. */
  readonly checkpointIds: readonly string[];
  /** Where the run's message stands in its thread's chat, on a chat turn. */
  readonly chat?: StudioChatPosition;
}

export interface StudioCoreRunRows {
  /** Every record's light row (or those of the runs named), oldest first. */
  rows(ids?: readonly string[]): Promise<StudioCoreRunRow[]>;
  /** The facts of these records; one this cannot tell the facts of is left out, and is then read whole. */
  facts?(ids: readonly string[]): Promise<Map<string, StudioCoreRunFacts>>;
  /**
   * The record without its checkpoints and events, which are taken out before it is read here; undefined when it is gone or
   * when core keeps a part of it in rows of its own (core's own read then puts it together).
   */
  withoutCheckpoints(id: string): Promise<WorkflowRunRecord | undefined>;
}

export function coreRunFacts(record: WorkflowRunRecord): StudioCoreRunFacts {
  const chat = studioChatTurnOf(record.input.input)?.chat;
  return {
    id: record.id,
    workflowId: record.workflowId,
    traceId: record.traceId,
    status: record.status,
    paused: workflowRunBreakpointPause(record.run) !== undefined,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    workflow: record.workflow,
    checkpointIds: record.run.checkpoints.map((checkpoint) => checkpoint.id),
    ...(chat === undefined ? {} : { chat }),
  };
}

/** Core's records as a list reads them, with the facts of each kept for as long as its version stands. */
export class StudioCoreRuns {
  private readonly known = new Map<
    string,
    { readonly version: string; readonly facts: StudioCoreRunFacts }
  >();

  constructor(
    private readonly runs: Pick<WorkflowRunStore, "get">,
    private readonly store: StudioCoreRunRows,
  ) {}

  /** Every record's light row by run id; what was kept of records that are gone goes with this. */
  async all(): Promise<Map<string, StudioCoreRunRow>> {
    const rows = new Map((await this.store.rows()).map((row) => [row.id, row] as const));
    for (const id of this.known.keys()) if (!rows.has(id)) this.known.delete(id);
    return rows;
  }

  async some(ids: readonly string[]): Promise<Map<string, StudioCoreRunRow>> {
    return new Map((await this.store.rows(ids)).map((row) => [row.id, row] as const));
  }

  /** The facts of these rows' records by run id; a record deleted since is left out. */
  async facts(rows: readonly StudioCoreRunRow[]): Promise<Map<string, StudioCoreRunFacts>> {
    const found = new Map<string, StudioCoreRunFacts>(),
      unread: StudioCoreRunRow[] = [];
    for (const row of rows) {
      const known = this.known.get(row.id);
      if (known?.version === row.version) found.set(row.id, known.facts);
      else unread.push(row);
    }
    if (unread.length === 0) return found;
    const read = await this.store.facts?.(unread.map((row) => row.id));
    for (const row of unread) {
      let facts = read?.get(row.id);
      if (facts === undefined) {
        const record = await this.runs.get(row.id);
        if (record === undefined) continue;
        facts = coreRunFacts(record);
      }
      this.known.set(row.id, { version: row.version, facts });
      found.set(row.id, facts);
    }
    return found;
  }

  /** The record with no checkpoints and no events; read whole where it cannot be had without them. */
  async withoutCheckpoints(id: string): Promise<WorkflowRunRecord | undefined> {
    return (await this.store.withoutCheckpoints(id)) ?? (await this.runs.get(id));
  }

  async lastCheckpoint(id: string): Promise<AgentWorkflowCheckpoint | undefined> {
    return (await this.runs.get(id))?.run.checkpoints.at(-1);
  }
}

/** Core's own table in the dev store's SQLite file. Its light columns stand before the record, so none of the record is read. */
export function sqliteCoreRunRows(db: SqliteConnection): StudioCoreRunRows {
  const columns = `id, workflow_id, trace_id, status, created_at, updated_at, ended_at, supersteps, step_count, checkpoint_count, stream_event_count`;
  const rowOf = (row: Record<string, unknown>): StudioCoreRunRow => ({
    id: String(row.id),
    status: String(ownField(row, "status")) as AgentWorkflowRunStatus,
    version: JSON.stringify(
      [
        ownField(row, "status"),
        row.updated_at,
        row.ended_at,
        row.trace_id,
        row.supersteps,
        row.step_count,
        row.checkpoint_count,
        row.stream_event_count,
      ].map(String),
    ),
    columns: {
      workflowId: String(row.workflow_id),
      traceId: String(row.trace_id),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    },
  });
  return {
    rows: async (ids) => {
      if (ids === undefined)
        return db
          .prepare(`SELECT ${columns} FROM omega_workflow_runs ORDER BY created_at ASC, rowid ASC`)
          .all()
          .map(rowOf);
      const one = db.prepare(`SELECT ${columns} FROM omega_workflow_runs WHERE id = ?`);
      return ids
        .map((id) => one.get(id))
        .filter((row) => row !== undefined)
        .map(rowOf);
    },
    withoutCheckpoints: async (id) => {
      const read = db.prepare(
        `SELECT json_remove(payload_json, '$.run.checkpoints', '$.streamEvents') AS record FROM omega_workflow_runs
        WHERE id = ? AND NOT EXISTS (SELECT 1 FROM omega_workflow_run_checkpoints WHERE run_id = ?)`,
      );
      let record: unknown;
      // SQLite's JSON functions refuse a value nested over 1000 levels deep, which core's own read takes.
      try {
        record = read.get(id, id)?.record;
      } catch {
        return undefined;
      }
      return recordWithoutCheckpoints(record);
    },
  };
}

/** A stored record that was read without its checkpoints and events, or undefined when it is not one. */
export function recordWithoutCheckpoints(stored: unknown): WorkflowRunRecord | undefined {
  const record = (typeof stored === "string" ? JSON.parse(stored) : stored) as
    | WorkflowRunRecord
    | null
    | undefined;
  if (typeof record !== "object" || record === null || !Array.isArray(record.run?.steps))
    return undefined;
  return { ...record, streamEvents: [], run: { ...record.run, checkpoints: [] } };
}
