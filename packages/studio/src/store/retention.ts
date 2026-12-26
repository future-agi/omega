// Retention for the local dev store: one concern. Runs that have ended (succeeded, failed or cancelled) are
// deleted once older than 30 days, and the oldest of them go first while the store holds more than 2 GB.
// A run that is running, waiting, paused or interrupted is never deleted, whatever its age: it still has
// work or a decision ahead of it. A run is deleted whole (Studio's row, its event log, its thread link and
// core's record) in one transaction, so it can never come back half-deleted. That needs core's records to
// be in the dev store's own SQLite file; with any other run store, this pass deletes nothing. The runs of a run store URL are aged out in
// Postgres by the same rules (runs/postgres-run-retention.ts, scheduled by store/retention-url.ts).
// Omega Agents runs/events are exempt: pruning Studio's ledger does not erase the harness session.
// A run that ended within the grace period (default a day) is never deleted, so a result is not gone before anyone
// reads it; the report then says the store is still over its budget (KI-STUDIO-04). A deleted run takes its per-run
// policy, live breakpoints and tool-approval rows with it (KI-STUDIO-05), and its webhook; never its run notices.
// One pass deletes at most `maxDeletes` runs in one transaction; the scheduled pass repeats bounded passes, one turn of
// the event loop apart, until no run is still due, so a large store never holds the server thread for the whole cleanup
// (KI-STUDIO-02). The size budget is compared with the store's live pages, (page_count - freelist_count) * page_size,
// not with the file: a store that is not incremental keeps freed pages until a VACUUM, so a file-size budget could never
// be met. A pass that deleted runs gives the space back where it can: incremental_vacuum on an incremental store, then
// a WAL checkpoint (KI-STUDIO-03).

import { deleteChildCheckpointRows, sweepUnreachableChildRows } from "@omega/core";
import { SubstringSet } from "./substring-set.js";
import { statSync } from "node:fs";
import { types as utilTypes } from "node:util";
import type { StudioDevStore } from "./dev-store.js";
import { sqliteTransaction, type SqliteConnection, type SqliteStatement } from "./sqlite.js";

export interface StudioRetentionPolicy {
  readonly maxAgeMs: number;
  readonly maxBytes: number;
  /** A run that ended less than this long ago is never deleted (default DEFAULT_RETENTION_GRACE_MS). */
  readonly graceMs?: number;
  /** The most runs one pass deletes in one transaction (default DEFAULT_RETENTION_MAX_DELETES). A safe integer from 1 through Number.MAX_SAFE_INTEGER. */
  readonly maxDeletes?: number;
}

export const DEFAULT_RETENTION_INTERVAL_MS = 60 * 60 * 1000;
/** How long a run that just ended is kept, whatever the store's size. */
export const DEFAULT_RETENTION_GRACE_MS = 24 * 60 * 60 * 1000;
/** The default limit on runs deleted per pass. Scheduled cleanup repeats while runs remain and each pass deletes at least one run, unless stopped or a pass fails. */
export const DEFAULT_RETENTION_MAX_DELETES = 500;
/** The longest interval a timer can wait (Node clamps anything larger to 1 ms). */
const MAX_TIMER_MS = 2_147_483_647;
export const DEFAULT_STUDIO_RETENTION: StudioRetentionPolicy = { maxAgeMs: 30 * 24 * 60 * 60 * 1000, maxBytes: 2 * 1024 ** 3 };
/** Statuses retention never deletes. */
export const STUDIO_RETAINED_STATUSES: ReadonlySet<string> = new Set(["running", "waiting", "paused", "interrupted"]);
/** Statuses of a run that has ended: the only ones retention deletes. */
export const STUDIO_ENDED_STATUSES: ReadonlySet<string> = new Set(["succeeded", "failed", "refused", "cancelled"]);
const ENDED = STUDIO_ENDED_STATUSES;

export interface StudioRetentionReport {
  readonly at: string;
  /** False when core's records are not in the dev store's own file, so nothing could be deleted whole. */
  readonly applied: boolean;
  readonly deletedRunIds: readonly string[];
  /** Append-only Omega Agents history excluded from pruning, even when bytesAfter exceeds the cap. */
  readonly skippedRunIds: readonly string[];
  /** Ended runs the age or size pass would have deleted but kept because they ended within the grace period. */
  readonly graceKeptRunIds: readonly string[];
  /** Whether bytesAfter exceeds maxBytes for an applied pass. False without measuring when applied is false. */
  readonly overBudget: boolean;
  /**
   * Unprocessed age candidates, plus unprocessed size candidates past the grace period while over budget.
   * Protected Omega Agents runs are excluded. Candidate eligibility is checked again before deletion.
   * The size portion is an upper bound; 0 when applied is false.
   */
  readonly remaining: number;
  /** Live bytes before deletions in an applied pass: (page_count - freelist_count) * page_size. 0 without measuring when applied is false. */
  readonly bytesBefore: number;
  /** Live bytes after deletions inside an applied pass's transaction, measured as bytesBefore. 0 without measuring when applied is false. */
  readonly bytesAfter: number;
  /** Live bytes after an applied pass and best-effort reclamation: (page_count - freelist_count) * page_size. The budget comparison uses bytesAfter. 0 without measuring when applied is false. */
  readonly liveBytes: number;
  /** Sum of the database and -wal file sizes after an applied pass. A file whose size cannot be read contributes 0. The result is 0 for in-memory stores, an omitted location, or applied:false. */
  readonly fileBytes: number;
  /** Free page bytes after an applied pass and best-effort reclamation: freelist_count * page_size. 0 without measuring when applied is false. */
  readonly reclaimableBytes: number;
}

interface RunState {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: string;
}

export function applyStudioRetention(
  db: SqliteConnection,
  options: { readonly ownsCoreRecords: boolean; readonly now: Date; readonly policy?: StudioRetentionPolicy; readonly location?: string }
): StudioRetentionReport {
  const policy = options.policy ?? DEFAULT_STUDIO_RETENTION;
  const maxDeletes = policy.maxDeletes ?? DEFAULT_RETENTION_MAX_DELETES;
  if (!Number.isSafeInteger(maxDeletes) || maxDeletes < 1) {
    throw new RangeError(`Set maxDeletes to a safe integer from 1 through Number.MAX_SAFE_INTEGER; got ${String(maxDeletes)}`);
  }
  const at = options.now.toISOString();
  if (!options.ownsCoreRecords) {
    return {
      at, applied: false, deletedRunIds: [], skippedRunIds: [], graceKeptRunIds: [], overBudget: false, remaining: 0,
      bytesBefore: 0, bytesAfter: 0, liveBytes: 0, fileBytes: 0, reclaimableBytes: 0
    };
  }
  const cutoff = options.now.getTime() - policy.maxAgeMs;
  const graceCutoff = options.now.getTime() - (policy.graceMs ?? DEFAULT_RETENTION_GRACE_MS);
  const inGrace = (run: RunState) => !(Date.parse(run.updatedAt) < graceCutoff);
  const aged = (run: RunState) => Date.parse(run.updatedAt) < cutoff;
  const deletableNow = (run: RunState | undefined): run is RunState => run !== undefined && ENDED.has(run.status) && !STUDIO_RETAINED_STATUSES.has(run.status);
  // The census reads statuses and markers only (no payloads) and takes no write lock; each batch below reads its runs again.
  const census = runStates(db);
  // Studio cannot prove a harness session was erased through its public API. Conservatively keep ALL
  // Omega Agents history until explicit thread deletion; neither age nor size is a session erase.
  const protectedIds = omegaAgentRunIds(db);
  const censusIds = new Set(census.map((run) => run.id));
  // Census order first; a protected run with only an event log comes last, as before.
  const skippedRunIds = [...census.filter((run) => protectedIds.has(run.id)).map((run) => run.id),
    ...[...protectedIds].filter((id) => !censusIds.has(id))];
  const deletable = census.filter((run) => !protectedIds.has(run.id) && deletableNow(run))
    .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
  const graceKept = new Set<string>();
  const ageDue: RunState[] = [];
  const sizeCandidates: RunState[] = [];
  for (const run of deletable) {
    if (!aged(run)) sizeCandidates.push(run);
    else if (inGrace(run)) graceKept.add(run.id);
    else ageDue.push(run);
  }
  const batch = sqliteTransaction(db, () => {
    const bytesBefore = liveBytes(db);
    const statements = deleteStatements(db);
    const read = runReader(db);
    const deleted: string[] = [];
    // A run is deleted only when it still qualifies now, inside the write lock: one resumed since the census is kept.
    const tryDelete = (id: string, stillDue: (run: RunState) => boolean) => {
      const run = read.state(id);
      if (!deletableNow(run) || !stillDue(run) || read.isProtected(id)) return;
      for (const statement of statements) statement.run(id);
      deleted.push(id);
    };
    let ageNext = 0;
    for (; ageNext < ageDue.length && deleted.length < maxDeletes; ageNext++) {
      tryDelete(ageDue[ageNext]!.id, (run) => aged(run) && !inGrace(run));
    }
    let sizeNext = 0;
    if (ageNext === ageDue.length) {
      for (; sizeNext < sizeCandidates.length; sizeNext++) {
        if (liveBytes(db) <= policy.maxBytes) break;
        const run = sizeCandidates[sizeNext]!;
        if (inGrace(run)) { graceKept.add(run.id); continue; }
        if (deleted.length >= maxDeletes) break;
        tryDelete(run.id, (current) => !inGrace(current));
      }
    }
    // Child rows that no run reaches any more (an attempt kept writing after its run was deleted) go in the same transaction.
    sweepChildRows(db);
    const bytesAfter = liveBytes(db);
    const overBudget = bytesAfter > policy.maxBytes;
    const sizeRemaining = overBudget ? sizeCandidates.slice(sizeNext).filter((run) => !inGrace(run)).length : 0;
    return { deleted, bytesBefore, bytesAfter, overBudget, remaining: ageDue.length - ageNext + sizeRemaining };
  });
  if (batch.deleted.length > 0) reclaimSpace(db);
  const pages = pageCounts(db);
  return {
    at, applied: true, deletedRunIds: batch.deleted, skippedRunIds, graceKeptRunIds: [...graceKept], overBudget: batch.overBudget,
    remaining: batch.remaining, bytesBefore: batch.bytesBefore, bytesAfter: batch.bytesAfter,
    liveBytes: (pages.pages - pages.free) * pages.size, fileBytes: storeFileBytes(options.location), reclaimableBytes: pages.free * pages.size
  };
}

/**
 * Deletes runs whole, in one transaction. Core's records go too when they are in this file; otherwise the
 * runs are not touched and come back as kept.
 */
export function deleteStudioRuns(
  db: SqliteConnection, runIds: readonly string[], ownsCoreRecords: boolean, withinTransaction = false
): { readonly deleted: readonly string[]; readonly kept: readonly string[] } {
  if (!ownsCoreRecords) return { deleted: [], kept: [...runIds] };
  if (withinTransaction) deleteRunRows(db, runIds);
  else sqliteTransaction(db, () => deleteRunRows(db, runIds));
  return { deleted: [...runIds], kept: [] };
}

/**
 * Removes the rows only this file keeps for runs that live elsewhere (a run store URL: the run itself is in Postgres): each
 * run's graph, lineage, policy, webhook, breakpoints and nested workflow checkpoints. Best effort after the run's delete
 * committed in Postgres; deleting nothing that is absent, and never a run's own record.
 */
export function deleteLocalRunRows(db: SqliteConnection, runIds: readonly string[]): void {
  sqliteTransaction(db, () => {
    for (const id of runIds) {
      for (const table of ["studio_run_graphs", "studio_run_lineage", "studio_run_policies", "studio_run_webhooks", "studio_run_breakpoints"]) {
        if (hasTable(db, table)) db.prepare(`DELETE FROM ${table} WHERE run_id = ?`).run(id);
      }
      deleteChildCheckpointRows(db, id);
    }
  });
}

/** Sweeps the child checkpoint rows hanging under an id no run carries, keeping the ones a live run's saved record names. */
export function sweepChildRows(db: SqliteConnection): void {
  if (!hasTable(db, "omega_child_checkpoint_runs") || !hasTable(db, "studio_runs")) return;
  const isStudioRun = db.prepare("SELECT 1 AS present FROM studio_runs WHERE id = ?");
  const isCoreRun = hasCoreTable(db) ? db.prepare("SELECT 1 AS present FROM omega_workflow_runs WHERE id = ?") : undefined;
  const records = hasCoreTable(db)
    ? [["studio_runs", "steps_json"], ["omega_workflow_runs", "payload_json"]] as const : [["studio_runs", "steps_json"]] as const;
  // One pass over the saved records for all the ids at once, in place of one scan of every record for each id.
  const namedAmong = (ids: readonly string[]): ReadonlySet<string> => {
    const found = new Set<string>();
    if (ids.length === 0) return found;
    const needles = new SubstringSet(ids);
    for (const [table, column] of records) {
      // In pages by row number, so the records are not all held at once.
      const page = db.prepare(`SELECT rowid AS at, ${column} AS text FROM ${table} WHERE rowid > ? ORDER BY rowid LIMIT 500`);
      for (let after = 0; ;) {
        const rows = page.all(after) as Array<{ at: number; text: unknown }>;
        if (rows.length === 0) break;
        for (const row of rows) if (typeof row.text === "string") needles.scan(row.text, found);
        after = rows[rows.length - 1]!.at;
      }
    }
    return found;
  };
  sweepUnreachableChildRows(db, {
    isRun: (id) => isStudioRun.get(id) !== undefined || isCoreRun?.get(id) !== undefined,
    isNamed: (child) => namedAmong([child]).has(child),
    namedAmong
  });
}

function deleteRunRows(db: SqliteConnection, runIds: readonly string[]): void {
  const statements = deleteStatements(db);
  for (const id of runIds) {
    // Read before the record goes: it names the descendants an older store recorded under an attempt's id.
    const attempts = legacyAttemptIds(db, id);
    for (const statement of statements) statement.run(id);
    // The run's descendants' checkpoints go in the same transaction.
    deleteChildCheckpointRows(db, id);
    for (const attempt of attempts) deleteChildCheckpointRows(db, attempt);
  }
}

/**
 * The ids an older store recorded a run's descendants under, when they are not the run's own: a run that was continued or
 * resumed had an attempt with an id of its own, and the child runs that attempt created hold it as their parent. They are
 * found from the child runs the saved record names, and only an id no run carries counts: another run that a child was
 * inherited from (a fork) is not this run's attempt.
 */
function legacyAttemptIds(db: SqliteConnection, runId: string): string[] {
  if (!hasCoreTable(db) || !hasTable(db, "omega_child_checkpoint_runs")) return [];
  const row = db.prepare("SELECT payload_json FROM omega_workflow_runs WHERE id = ?").get(runId) as { payload_json?: unknown } | undefined;
  if (typeof row?.payload_json !== "string") return [];
  let record: unknown;
  try { record = JSON.parse(row.payload_json); } catch { return []; }
  const run = typeof record === "object" && record !== null && "run" in record ? (record as { run?: unknown }).run : record;
  const steps = typeof run === "object" && run !== null ? (run as { steps?: unknown }).steps : undefined;
  const children = new Set<string>();
  for (const step of Array.isArray(steps) ? steps as unknown[] : []) {
    const childRuns = typeof step === "object" && step !== null ? (step as { childRuns?: unknown }).childRuns : undefined;
    for (const child of Array.isArray(childRuns) ? childRuns as unknown[] : []) {
      const id = typeof child === "object" && child !== null ? (child as { runId?: unknown }).runId : undefined;
      if (typeof id === "string") children.add(id);
    }
  }
  const attempts = new Set<string>();
  const parentOf = db.prepare("SELECT parent_run_id FROM omega_child_checkpoint_runs WHERE child_run_id = ?");
  const isRun = db.prepare("SELECT 1 AS present FROM omega_workflow_runs WHERE id = ?");
  for (const child of children) {
    const parent = (parentOf.get(child) as { parent_run_id?: unknown } | undefined)?.parent_run_id;
    if (typeof parent === "string" && parent !== runId && isRun.get(parent) === undefined) attempts.add(parent);
  }
  return [...attempts];
}

/** The statements that delete one run whole, each taking the run id. */
function deleteStatements(db: SqliteConnection): SqliteStatement[] {
  return [
    db.prepare("DELETE FROM studio_run_events WHERE run_id = ?"),
    db.prepare("DELETE FROM studio_runs WHERE id = ?"),
    db.prepare("DELETE FROM studio_run_links WHERE run_id = ?"),
    db.prepare("DELETE FROM studio_idempotency WHERE resource_id = ?"),
    ...(hasCoreTable(db) ? [db.prepare("DELETE FROM omega_workflow_runs WHERE id = ?")] : []),
    // Per-run rows with no cascade (run graphs, lineage and checkpoint rows cascade from studio_runs). Tables a store never opened are absent.
    ...(hasTable(db, "studio_run_policies") ? [db.prepare("DELETE FROM studio_run_policies WHERE run_id = ?")] : []),
    // The run's webhook goes with it. Its run notices stay: one still pending is sent, and the queue purges the rest.
    ...(hasTable(db, "studio_run_webhooks") ? [db.prepare("DELETE FROM studio_run_webhooks WHERE run_id = ?")] : []),
    // A deleted run's public share links stop at once, and the frozen copy of the run goes with them.
    ...(hasTable(db, "studio_run_shares") ? [db.prepare("UPDATE studio_run_shares SET revoked_at = COALESCE(revoked_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), snapshot = 'null' WHERE run_id = ?")] : []),
    ...(hasTable(db, "studio_run_breakpoints") ? [db.prepare("DELETE FROM studio_run_breakpoints WHERE run_id = ?")] : []),
    ...(hasTable(db, "studio_interrupts") && hasTable(db, "studio_interrupt_events")
      ? [db.prepare("DELETE FROM studio_interrupt_events WHERE interrupt_id IN (SELECT id FROM studio_interrupts WHERE run_id = ?)")] : []),
    ...(hasTable(db, "studio_interrupts") ? [db.prepare("DELETE FROM studio_interrupts WHERE run_id = ?")] : [])
  ];
}

// Every run Studio or core indexed in the file, with the status that decides its fate (Studio's when it has a row, else
// core's) and its latest change. Only those columns are read: no payload is loaded. A run with only an event log has no
// status, so retention never deletes it.
function runStates(db: SqliteConnection): RunState[] {
  const runs = new Map<string, { status: string; updatedAt: string }>();
  const add = (row: unknown) => {
    const state = readRunState(row);
    if (state === undefined) return false;
    const { id, status, updatedAt } = state;
    const run = runs.get(id) ?? { status, updatedAt };
    if (updatedAt > run.updatedAt) run.updatedAt = updatedAt;
    runs.set(id, run);
    return true;
  };
  for (const row of db.prepare("SELECT id, status, updated_at FROM studio_runs").all()) if (!add(row)) return [];
  if (hasCoreTable(db)) {
    // Studio's row, read first, keeps the lifecycle status; core's decides only for runs Studio never indexed.
    for (const row of db.prepare("SELECT id, status, updated_at FROM omega_workflow_runs").all()) if (!add(row)) return [];
  }
  return [...runs.entries()].map(([id, run]) => ({ id, ...run }));
}

const isProxy = utilTypes.isProxy;

function readRunState(row: unknown, id?: string): RunState | undefined {
  if (row === null || typeof row !== "object" || isProxy(row)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(row);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const field = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(row, key);
    return descriptor !== undefined && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const runId = id ?? field("id");
  const status = field("status");
  const updatedAt = field("updated_at");
  if (typeof runId !== "string" || typeof status !== "string" || status === "" || typeof updatedAt !== "string"
    || !Number.isFinite(Date.parse(updatedAt))) return undefined;
  return { id: runId, status, updatedAt };
}

/** Reads one run's status and Omega Agents markers again, by id, for a batch that is about to delete it. */
function runReader(db: SqliteConnection): { state(id: string): RunState | undefined; isProtected(id: string): boolean } {
  const core = hasCoreTable(db);
  const studioRun = db.prepare("SELECT status, updated_at FROM studio_runs WHERE id = ?");
  const coreRun = core ? db.prepare("SELECT status, updated_at FROM omega_workflow_runs WHERE id = ?") : undefined;
  const named = markers(db).map((marker) => markerReader(db, marker, true));
  return {
    state: (id) => {
      const studioRow = studioRun.get(id);
      const coreRow = coreRun?.get(id);
      const studio = readRunState(studioRow, id);
      const record = readRunState(coreRow, id);
      if ((studioRow !== undefined && studio === undefined) || (coreRow !== undefined && record === undefined)) return undefined;
      const run = studio ?? record;
      if (run === undefined) return undefined;
      return { id, status: run.status, updatedAt: record !== undefined && record.updatedAt > run.updatedAt ? record.updatedAt : run.updatedAt };
    },
    isProtected: (id) => named.some((marker) => marker(id).length > 0)
  };
}

/** Where one table says that a run is an Omega Agents one, asked in SQLite: a potentially multi-GB set of transcripts is never loaded into JS. */
interface Marker {
  readonly from: string;
  readonly id: string;
  readonly text: string;
  readonly where?: string;
  readonly says: string;
  /** The same of a text that SQLite does not take apart. */
  readonly read: (value: unknown) => boolean;
}

const field = (value: unknown, ...names: readonly string[]): unknown => names.reduce<unknown>((held, name) =>
  typeof held === "object" && held !== null && Object.hasOwn(held, name) ? (held as Record<string, unknown>)[name] : undefined, value);
const STUDIO_RUN: Marker = {
  from: "studio_runs", id: "id", text: "workflow_json", says: "json_extract(workflow_json, '$.metadata.studioAdapter') = 'omega-agent'",
  read: (workflow) => field(workflow, "metadata", "studioAdapter") === "omega-agent"
};
const CORE_RUN: Marker = {
  from: "omega_workflow_runs", id: "id", text: "payload_json", says: "json_extract(payload_json, '$.workflow.metadata.studioAdapter') = 'omega-agent'",
  read: (record) => field(record, "workflow", "metadata", "studioAdapter") === "omega-agent"
};
const EVENT_LOG: Marker = {
  from: "studio_run_events", id: "run_id", text: "event_json", where: "kind = 'workflow.started'",
  says: "json_type(event_json, '$.metadata.omegaAgentSessionId') = 'text'",
  read: (event) => typeof field(event, "metadata", "omegaAgentSessionId") === "string"
};

const markers = (db: SqliteConnection): readonly Marker[] => hasCoreTable(db) ? [STUDIO_RUN, CORE_RUN, EVENT_LOG] : [STUDIO_RUN, EVENT_LOG];

/**
 * The runs the marker names, or that one run when it does. SQLite's JSON functions throw on a text that is cut off, empty or nested deeper
 * than 1000 levels, as one run's input can be, and one such row would keep the server from starting: it is read here. Nobody can say whose
 * run it is when it cannot be read here either, so that one counts as named: the clean-up never deletes it.
 */
function markerReader(db: SqliteConnection, { from, id, text, where, says, read }: Marker, one = false): (runId?: string) => string[] {
  const only = [...(where === undefined ? [] : [where]), ...(one ? [`${id} = ?`] : [])].join(" AND ");
  const rows = db.prepare(`SELECT ${id} AS id, CASE WHEN json_valid(${text}) THEN ${says} ELSE -1 END AS marked FROM ${from}${only === "" ? "" : ` WHERE ${only}`}`);
  const texts = db.prepare(`SELECT ${text} AS text FROM ${from} WHERE ${id} = ?${where === undefined ? "" : ` AND ${where}`}`);
  const named = (row: unknown): boolean => {
    try { return read(JSON.parse(String(field(row, "text")))); } catch { return true; }
  };
  return (runId) => (runId === undefined ? rows.all() : rows.all(runId))
    .filter((row) => Number(row.marked) === 1 || (Number(row.marked) === -1 && texts.all(String(row.id)).some(named))).map((row) => String(row.id));
}

function omegaAgentRunIds(db: SqliteConnection): Set<string> {
  // The event log too, of a run that has no row any more: partial ledger loss must not trigger further automatic loss.
  return new Set(markers(db).flatMap((marker) => markerReader(db, marker)()));
}

function pageCounts(db: SqliteConnection): { readonly pages: number; readonly free: number; readonly size: number } {
  const pragma = (name: string) => Number(db.prepare(`PRAGMA ${name}`).get()?.[name] ?? 0);
  return { pages: pragma("page_count"), free: pragma("freelist_count"), size: pragma("page_size") };
}

/** The store's live pages, in bytes; inside a transaction it counts that transaction's deletions too. */
function liveBytes(db: SqliteConnection): number {
  const pages = pageCounts(db);
  return (pages.pages - pages.free) * pages.size;
}

/** The database file and its -wal file (a missing one counts 0); 0 for an in-memory store. */
function storeFileBytes(location: string | undefined): number {
  if (location === undefined || location === ":memory:") return 0;
  const size = (file: string) => { try { return statSync(file).size; } catch { return 0; } };
  return size(location) + size(`${location}-wal`);
}

/**
 * Gives freed pages back after a pass that deleted runs: incremental_vacuum when the store is incremental (exec steps it to
 * the end; a prepared statement would free one page per step), then a TRUNCATE checkpoint so the file and its WAL shrink.
 * Best effort: a busy store or a reader holding the WAL keeps its space until the next pass, and this never throws.
 */
function reclaimSpace(db: SqliteConnection): void {
  try {
    if (Number(db.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum) === 2) db.exec("PRAGMA incremental_vacuum;");
  } catch { /* the pages stay free and are reused by later writes */ }
  try { db.exec("PRAGMA wal_checkpoint(TRUNCATE);"); } catch { /* busy, or no WAL (in memory) */ }
}

function hasCoreTable(db: SqliteConnection): boolean {
  return hasTable(db, "omega_workflow_runs");
}

function hasTable(db: SqliteConnection, name: string): boolean {
  return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/** Throws unless `intervalMs` is a whole number of milliseconds a timer can wait (1 ms up to about 24.8 days). */
export function assertStudioRetentionInterval(intervalMs: number): void {
  if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs > MAX_TIMER_MS) {
    throw new RangeError(`retentionIntervalMs must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}; got ${String(intervalMs)}`);
  }
}

/**
 * Applies retention immediately, then every intervalMs (default hourly) until stopped.
 * The first pass completes before this function returns. Further passes yield through setImmediate while candidates remain and the last pass deleted runs.
 * stop() prevents later passes. Periodic and continuation failures are reported to onFailure; a later timer tick retries unless stopped.
 * A transaction failure rolls back that pass. A failure after commit does not undo its deletions.
 */
export function scheduleStudioRetention(
  store: Pick<StudioDevStore, "applyRetention">, intervalMs = DEFAULT_RETENTION_INTERVAL_MS,
  options: { readonly onFailure?: (error: unknown) => void } = {}
): { readonly first: StudioRetentionReport; stop(): void } {
  assertStudioRetentionInterval(intervalMs);
  let stopped = false;
  let running = false;
  // One loop at a time: an hourly tick while the last loop still has runs due leaves it to finish them.
  const passes = async (start: StudioRetentionReport | undefined): Promise<void> => {
    running = true;
    try {
      // The pass a tick starts runs before any await, so a failure reaches onFailure within the tick.
      let report = start ?? store.applyRetention();
      // A pass that deleted nothing would only repeat itself: the rest waits for the next interval.
      while (!stopped && report.remaining > 0 && report.deletedRunIds.length > 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (stopped) return;
        report = store.applyRetention();
      }
    } catch (error) {
      try { options.onFailure?.(error); } catch { /* a listener's own failure never stops retention */ }
    } finally {
      running = false;
    }
  };
  const first = store.applyRetention();
  void passes(first);
  const timer = setInterval(() => { if (!running && !stopped) void passes(undefined); }, intervalMs);
  timer.unref();
  return { first, stop: () => { stopped = true; clearInterval(timer); } };
}
