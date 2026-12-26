// Core's records of runs in the short form a list needs: one concern. A record holds a whole run, its input, steps, events and
// every checkpoint, some megabytes for a long one. A list of runs or threads needs of it its times, its status, its graph and its
// newest checkpoint's id. The short form of every record is kept in memory and read again when the record was written again,
// whoever wrote it: a store of many runs is read through once after a start, and not at every list. The database takes the short
// form out of the record, so this process never holds a whole one for it, and it answers others between two of them. What the row of
// a list shows of a run beside that (summary/run-record.ts) is small as well and comes with it: a page reads no whole record either.

import {
  workflowRunBreakpointPause,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type JsonObject,
  type JsonValue,
  type WorkflowRunRecord,
  type WorkflowRunStore,
} from "@omega/core";
import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import type { StudioRunStatus } from "@omega/studio-protocol";
import type { SqliteConnection } from "../store/sqlite.js";
import type { Transact } from "./postgres-connection.js";

/** What a list says of a record. Runs of one graph share it: nothing may write to it. */
export interface ShortRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly traceId: string;
  /** Core's status, or `paused` for a run that waits at a breakpoint. */
  readonly status: StudioRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastCheckpointId?: string;
  readonly workflow: AgentWorkflow;
  /** The newest checkpoint of a bridge run, which says whether its agent waits at a question of its own. */
  readonly newest?: AgentWorkflowCheckpoint;
  /** What the row of a list shows of it beside that. Missing where only the whole record says it, or where it is not small. */
  readonly row?: ShortRecordRow;
}

export interface ShortRecordRow {
  readonly startedAt: string;
  readonly endedAt: string;
  readonly metadata?: JsonObject;
  readonly stopReason?: NonNullable<AgentWorkflowRunOutput["stopReason"]>;
  /** The step whose input the run's title is made of. */
  readonly first?: { readonly kind: string; readonly input?: JsonValue };
}

/** One record's short form as the database gives it. */
interface ShortRow {
  readonly id: string;
  /** Another text each time the record was written. */
  readonly version: string;
  readonly workflow_id: string;
  readonly trace_id: string;
  readonly status: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly started_at: string;
  readonly ended_at: string;
  readonly last: string | null;
  /** What a waiting run waits for, as JSON. */
  readonly waiting: string | null;
  /** The graph, as JSON. */
  readonly workflow: string;
  readonly metadata: string | null;
  readonly refusal: string | null;
  readonly stop: string | null;
  readonly steps: number | null;
  readonly first_kind: string | null;
  /** The first step's input, as JSON. */
  readonly first_input: string | null;
  /** Some of its checkpoints are rows of their own: only core puts them together. */
  readonly apart: boolean | number;
}

type RowPart = Pick<
  ShortRow,
  | "started_at"
  | "ended_at"
  | "metadata"
  | "refusal"
  | "stop"
  | "steps"
  | "first_kind"
  | "first_input"
>;

/** A store's records, asked in the database they are in. */
export interface RecordRows {
  /** Every record's id and version, oldest first, or that of one. */
  versions(id?: string): Promise<readonly Pick<ShortRow, "id" | "version">[]>;
  /** The short forms of these records; one that is gone is missing. */
  short(ids: readonly string[]): Promise<readonly ShortRow[]>;
  /** How many `short` takes at once. */
  readonly atOnce: number;
}

/** The most that is kept for one store, as JSON in UTF-16 units: 32 Mi, some ten thousand runs. The rest is read each time. */
const KEPT_MAX = 32 * 1024 * 1024;
/** How long a list reads short forms before it lets others be answered. */
const TURN_MS = 10;
/** The most characters of `ShortRecord.row`, as JSON: a longer one is not small. */
const ROW_MAX = 8 * 1024;
/** The most graphs whose text is kept to find the same one again. */
const GRAPHS_MAX = 100;

interface Kept {
  readonly version: string;
  readonly record: ShortRecord;
  readonly size: number;
}

interface Source {
  readonly rows: RecordRows;
  readonly kept: Map<string, Kept>;
  readonly graphs: Map<string, AgentWorkflow>;
  size: number;
}

const sources = new WeakMap<WorkflowRunStore, Source>();

/** Says where the records of `runs` are (store/dev-store.ts, runs/run-store-url.ts). */
export function recordsAreIn(runs: WorkflowRunStore, rows: RecordRows): void {
  sources.set(runs, { rows, kept: new Map(), graphs: new Map(), size: 0 });
}

/** Every record of `runs` in its short form, oldest first. A store nothing is known of (a test's, a caller's own) is read whole. */
export async function shortRecords(
  runs: WorkflowRunStore,
  most: number = KEPT_MAX,
): Promise<readonly ShortRecord[]> {
  const source = sources.get(runs);
  if (source === undefined) return (await runs.list()).map(shortOf);
  const { rows, kept } = source;
  const versions = await rows.versions();
  const there = new Set(versions.map(({ id }) => id));
  for (const id of [...kept.keys()]) if (!there.has(id)) forget(source, id);
  const found = new Map<string, ShortRecord>();
  const current = ({ id, version }: Pick<ShortRow, "id" | "version">): boolean => {
    const known = kept.get(id);
    if (known?.version !== version) return false;
    found.set(id, known.record);
    return true;
  };
  const missing = versions.filter((row) => !current(row));
  let turn = performance.now();
  while (missing.length > 0) {
    // Another list can have read some of them while this one let it.
    const asked = missing.splice(0, rows.atOnce).filter((row) => !current(row));
    if (asked.length > 0) await read(source, runs, asked, found, most);
    if (performance.now() - turn < TURN_MS) continue;
    await new Promise((resume) => setImmediate(resume));
    turn = performance.now();
  }
  return versions.flatMap(({ id }) => found.get(id) ?? []);
}

/** The record of the run `id` in its short form; undefined when there is none, or when nothing is known of the store. */
export async function shortRecord(
  runs: WorkflowRunStore,
  id: string,
): Promise<ShortRecord | undefined> {
  const source = sources.get(runs);
  const [now] = source === undefined ? [] : await source.rows.versions(id);
  if (source === undefined || now === undefined) return undefined;
  const known = source.kept.get(id);
  if (known?.version === now.version) return known.record;
  const found = new Map<string, ShortRecord>();
  await read(source, runs, [now], found, KEPT_MAX);
  return found.get(id);
}

/**
 * Reads these records into `found` and keeps them. One that the database cannot take apart is read whole, and hides no other one:
 * SQLite's JSON functions refuse a text that is nested deeper than 1000 levels, as a run's input can be.
 */
async function read(
  source: Source,
  runs: WorkflowRunStore,
  asked: readonly Pick<ShortRow, "id" | "version">[],
  found: Map<string, ShortRecord>,
  most: number,
): Promise<void> {
  const taken = await source.rows.short(asked.map(({ id }) => id)).catch(() => undefined);
  if (taken === undefined && asked.length > 1) {
    for (const one of asked) await read(source, runs, [one], found, most);
    return;
  }
  const add = (row: Pick<ShortRow, "id" | "version">, record: ShortRecord | undefined): void => {
    if (record === undefined) return;
    found.set(row.id, record);
    keep(source, row, record, most);
  };
  if (taken !== undefined) {
    for (const row of taken) add(row, await recordOf(source, runs, row));
    return;
  }
  const whole = await runs.get(asked[0]!.id);
  add(asked[0]!, whole === undefined ? undefined : shortOf(whole));
}

async function recordOf(
  source: Source,
  runs: WorkflowRunStore,
  row: ShortRow,
): Promise<ShortRecord | undefined> {
  const workflow = graphOf(source, row.workflow);
  if (Boolean(row.apart) || isBridgeWorkflow(workflow)) {
    const whole = await runs.get(row.id);
    return whole === undefined ? undefined : shortOf(whole);
  }
  return {
    id: row.id,
    workflowId: row.workflow_id,
    traceId: row.trace_id,
    status: statusOf(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last === null ? {} : { lastCheckpointId: row.last }),
    workflow,
    ...rowPart(row),
  };
}

function rowPart(row: RowPart): Pick<ShortRecord, "row"> {
  const { metadata, stop, first_kind: kind, first_input: input } = row;
  // A refusal is told from more of the run than this, and a title from the first step that is an input.
  if (row.refusal !== null || ((row.steps ?? 0) > 1 && kind !== "input")) return {};
  if ((metadata?.length ?? 0) + (stop?.length ?? 0) + (input?.length ?? 0) > ROW_MAX) return {};
  return {
    row: {
      startedAt: row.started_at,
      endedAt: row.ended_at,
      ...(metadata === null ? {} : { metadata: JSON.parse(metadata) as JsonObject }),
      ...(stop === null
        ? {}
        : { stopReason: JSON.parse(stop) as NonNullable<ShortRecordRow["stopReason"]> }),
      ...(kind === null
        ? {}
        : {
            first: { kind, ...(input === null ? {} : { input: JSON.parse(input) as JsonValue }) },
          }),
    },
  };
}

function statusOf({ status, waiting, last }: ShortRow): StudioRunStatus {
  if (status !== "waiting" || waiting === null) return status as StudioRunStatus;
  const checkpoints = last === null ? [] : [{ id: last } as AgentWorkflowCheckpoint];
  const pause = workflowRunBreakpointPause({
    status,
    output: { waiting: JSON.parse(waiting) as never },
    checkpoints,
  });
  return pause === undefined ? status : "paused";
}

/** A whole record's short form. */
export function shortOf(record: WorkflowRunRecord): ShortRecord {
  const { id, workflowId, traceId, createdAt, updatedAt, workflow, run } = record;
  const newest = run.checkpoints.at(-1);
  const first = run.steps[0];
  const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
  return {
    id,
    workflowId,
    traceId,
    status: workflowRunBreakpointPause(run) === undefined ? record.status : "paused",
    createdAt,
    updatedAt,
    ...(newest === undefined ? {} : { lastCheckpointId: newest.id }),
    workflow,
    ...(newest === undefined || !isBridgeWorkflow(workflow) ? {} : { newest }),
    ...rowPart({
      started_at: record.startedAt,
      ended_at: record.endedAt,
      metadata: json(record.metadata),
      refusal: json(run.refusal),
      stop: json(run.stopReason),
      steps: run.steps.length,
      first_kind: first?.kind ?? null,
      first_input: json(first?.input),
    }),
  };
}

function graphOf({ graphs }: Source, text: string): AgentWorkflow {
  const known = graphs.get(text);
  if (known !== undefined) return known;
  if (graphs.size >= GRAPHS_MAX) graphs.clear();
  const graph = JSON.parse(text) as AgentWorkflow;
  graphs.set(text, graph);
  return graph;
}

function keep(
  source: Source,
  row: Pick<ShortRow, "id" | "version">,
  record: ShortRecord,
  most: number,
): void {
  forget(source, row.id);
  const { workflow: _shared, ...own } = record;
  const size = JSON.stringify(own).length;
  if (source.size + size > most) return;
  source.kept.set(row.id, { version: row.version, record, size });
  source.size += size;
}

function forget(source: Source, id: string): void {
  source.size -= source.kept.get(id)?.size ?? 0;
  source.kept.delete(id);
}

/** Core's records in the SQLite file `db` is open on. */
export function sqliteRecordRows(db: SqliteConnection): RecordRows {
  // Neither a column nor the length of the text makes SQLite read the text.
  const version = `status || '/' || updated_at || '/' || ended_at || '/' || supersteps || '/' || step_count || '/' || checkpoint_count
    || '/' || stream_event_count || '/' || octet_length(payload_json) AS version`;
  const of = (path: string) => `json_extract(payload_json, '$.${path}')`;
  return {
    atOnce: 1,
    async versions(id) {
      const sql = `SELECT id, ${version} FROM omega_workflow_runs`;
      const found =
        id === undefined
          ? db.prepare(`${sql} ORDER BY created_at ASC, rowid ASC`).all()
          : db.prepare(`${sql} WHERE id = ?`).all(id);
      return found as unknown as ShortRow[];
    },
    async short(ids) {
      const one =
        db.prepare(`SELECT id, ${version}, workflow_id, trace_id, status, created_at, updated_at,
        ${of("run.checkpoints[#-1].id")} AS last, CASE status WHEN 'waiting' THEN ${of("run.output.waiting")} END AS waiting,
        ${of("startedAt")} AS started_at, ${of("endedAt")} AS ended_at, ${of("metadata")} AS metadata, ${of("run.refusal")} AS refusal,
        ${of("run.stopReason")} AS stop, json_array_length(payload_json, '$.run.steps') AS steps, ${of("run.steps[0].kind")} AS first_kind,
        payload_json -> '$.run.steps[0].input' AS first_input, ${of("workflow")} AS workflow, EXISTS (SELECT 1 FROM omega_workflow_run_checkpoints WHERE run_id = r.id) AS apart
        FROM omega_workflow_runs r WHERE id = ?`);
      return ids.flatMap((id) => (one.get(id) ?? []) as ShortRow | []);
    },
  };
}

/** Core's records in the Postgres schema `schema`. */
export function postgresRecordRows(query: Transact, schema: string): RecordRows {
  const table = `"${schema}"."omega_workflow_runs"`;
  // The row version Postgres itself keeps: another one after each write.
  const version = "xmin::text || '/' || ctid::text AS version";
  return {
    atOnce: 8,
    async versions(id) {
      const sql = `SELECT id, ${version} FROM ${table}`;
      const found =
        id === undefined
          ? await query(`${sql} ORDER BY created_at, id`)
          : await query(`${sql} WHERE id = $1`, [id]);
      return found.rows as unknown as ShortRow[];
    },
    async short(ids) {
      // The inner query unpacks a stored record once, not again for each part of it.
      const sql = `SELECT id, version, r->>'workflowId' AS workflow_id, r->>'traceId' AS trace_id, status, r->>'createdAt' AS created_at,
        r->>'updatedAt' AS updated_at, r #>> '{run,checkpoints,-1,id}' AS last,
        CASE status WHEN 'waiting' THEN (r #> '{run,output,waiting}')::text END AS waiting, (r->'workflow')::text AS workflow,
        r->>'startedAt' AS started_at, r->>'endedAt' AS ended_at, (r->'metadata')::text AS metadata, (r #> '{run,refusal}')::text AS refusal,
        (r #> '{run,stopReason}')::text AS stop, jsonb_array_length(r #> '{run,steps}') AS steps, r #>> '{run,steps,0,kind}' AS first_kind,
        (r #> '{run,steps,0,input}')::text AS first_input,
        COALESCE((r->>'__omegaDeltaCheckpoints')::boolean, false) AS apart
        FROM (SELECT id, ${version}, status, record || '{}'::jsonb AS r FROM ${table} WHERE id = ANY($1) OFFSET 0) AS one`;
      return (await query(sql, [ids])).rows as unknown as ShortRow[];
    },
  };
}
