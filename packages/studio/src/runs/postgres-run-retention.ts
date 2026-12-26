// Retention on the Postgres run store: one concern, store/retention.ts applyStudioRetention on the shared database. Runs that
// have ended (succeeded, failed or cancelled) are deleted once older than the policy's age, and the oldest of them go first while
// the runs, events and core's records hold more than the size budget. A run that is running, queued, waiting, paused or
// interrupted is never deleted, whatever its age; a run that ended within the grace period is never deleted; an Omega Agents
// session is never deleted. A chat is kept or goes as a whole, by the age of its newest turn (store/retention-chats.ts); its row
// stays, for a program that holds its id. The rules are the SQLite store's, statement for statement where Postgres has the same data.
//
// The pass is ONE transaction: the runs it selects are locked and read again inside it (so one resumed since the census is
// kept), deleted whole through the run store's deletion (postgres-run-delete.ts deleteRunRows) and gone together or not at
// all. A managed owner's pass is its deployment's current-admission gate, so it holds the deployment's revision lock. There
// is no leader: two servers running the pass at once each take only the runs no other transaction holds (the deletion's own
// per-run locks, tried and never waited on), so each aged run is deleted by exactly one pass and counted once; a run the
// other pass holds is its to delete, or the next pass's if that one fails. Child checkpoint rows, policies and breakpoints
// that live in a server's own SQLite file are removed by that server after the commit (the dev store does it).
//
// Size: Postgres has no live-page count that a delete lowers before a vacuum, so the budget is the payload bytes the run path
// holds: each run's JSON columns, its events, asked-run evidence and core's record. A pass measures it inside the transaction before and after.

import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { DEFAULT_RETENTION_GRACE_MS, DEFAULT_RETENTION_MAX_DELETES, DEFAULT_STUDIO_RETENTION, STUDIO_ENDED_STATUSES, STUDIO_RETAINED_STATUSES, type StudioRetentionPolicy, type StudioRetentionReport } from "../store/retention.js";
import { newestUpdate, type RetentionGroup, retentionGroups, runsIn } from "../store/retention-chats.js";
import { query, type PostgresPool, type Transact } from "./postgres-connection.js";
import { chatStartHeld, tryLockThread } from "./postgres-run-chat-starts.js";
import { DB_NOW, sweepExpiredWriteKeys } from "./postgres-run-keys.js";
import { tryLockInterruptRun } from "./postgres-interrupts.js";
import { coreRunLockKey, coreTable, deleteRunRows, type PostgresStudioRunDeletion } from "./postgres-run-delete.js";

/** How many runs one lock-and-read round takes. */
const CHUNK = 100;

interface RunState {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: string;
}

/** A run locked by this pass and read again: its state, whether it is protected, and the bytes it holds. */
interface Claimed {
  readonly state: RunState;
  readonly protected: boolean;
  readonly bytes: number;
}

export interface PostgresRetentionOptions {
  readonly now: Date;
  readonly policy?: StudioRetentionPolicy | undefined;
  /** A managed owner: the pass is its deployment's current-admission gate. Absent: a plain transaction. */
  readonly runtime?: RuntimeIdentity | undefined;
}

/** A state with a status and a parseable time, or undefined. */
function stateOf(id: unknown, status: unknown, updatedAt: unknown): RunState | undefined {
  if (typeof id !== "string" || typeof status !== "string" || status === "" || typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt))) return undefined;
  return { id, status, updatedAt };
}

const STUDIO_MARKER = "(workflow_json::jsonb) #>> '{metadata,studioAdapter}' = 'omega-agent'";
const CORE_MARKER = "record #>> '{workflow,metadata,studioAdapter}' = 'omega-agent'";
const EVENT_MARKER = "kind = 'workflow.started' AND CASE WHEN kind = 'workflow.started' THEN jsonb_typeof((event_json::jsonb) #> '{metadata,omegaAgentSessionId}') END = 'string'";
const CORE_UPDATED = "COALESCE(record->>'updatedAt', created_at)";

const RUN_BYTES = `octet_length(workflow_json) + octet_length(input_json) + octet_length(steps_json) + octet_length(checkpoints_json)
  + COALESCE(octet_length(breakpoints_json), 0) + COALESCE(octet_length(published_metadata_json), 0) + COALESCE(octet_length(start_metadata_json), 0)`;

export class PostgresStudioRunRetention {
  constructor(private readonly pool: PostgresPool, private readonly deletion: PostgresStudioRunDeletion) {}

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  /** Applies retention now. Resolves with what the pass deleted; a transaction failure rolls the whole pass back and rejects. */
  async apply(options: PostgresRetentionOptions): Promise<StudioRetentionReport> {
    const policy = options.policy ?? DEFAULT_STUDIO_RETENTION;
    const maxDeletes = policy.maxDeletes ?? DEFAULT_RETENTION_MAX_DELETES;
    if (!Number.isSafeInteger(maxDeletes) || maxDeletes < 1) {
      throw new RangeError(`Set maxDeletes to a safe integer from 1 through Number.MAX_SAFE_INTEGER; got ${String(maxDeletes)}`);
    }
    const at = options.now.toISOString();
    const cutoff = options.now.getTime() - policy.maxAgeMs;
    const graceCutoff = options.now.getTime() - (policy.graceMs ?? DEFAULT_RETENTION_GRACE_MS);
    const inGrace = (run: { readonly updatedAt: string }) => !(Date.parse(run.updatedAt) < graceCutoff);
    const aged = (run: { readonly updatedAt: string }) => Date.parse(run.updatedAt) < cutoff;
    const deletableNow = (run: RunState | undefined): run is RunState => run !== undefined && STUDIO_ENDED_STATUSES.has(run.status) && !STUDIO_RETAINED_STATUSES.has(run.status);
    // The census reads statuses and markers only (no payloads) and takes no lock; each batch below reads its runs again, locked.
    const census = await this.census();
    // Studio cannot prove a harness session was erased through its public API: all Omega Agents history is kept.
    const protectedIds = await this.protectedRunIds();
    const censusIds = new Set(census.map((run) => run.id));
    const skippedRunIds = [...census.filter((run) => protectedIds.has(run.id)).map((run) => run.id), ...[...protectedIds].filter((id) => !censusIds.has(id))];
    const graceKept = new Set<string>();
    const keepForGrace = (group: RetentionGroup) => { for (const id of group.runIds) graceKept.add(id); };
    const ageDue: RetentionGroup[] = [];
    const sizeCandidates: RetentionGroup[] = [];
    for (const group of retentionGroups(census, await this.threadsOfRuns(), (run) => !protectedIds.has(run.id) && deletableNow(run))) {
      if (!aged(group)) sizeCandidates.push(group);
      else if (inGrace(group)) keepForGrace(group);
      else ageDue.push(group);
    }
    const batch = await this.deletion.transact("apply retention", options.runtime, async (sql) => {
      // An abandoned seed key may never be presented again; expire its kept answer on the same clock as key admission.
      await sql(`DELETE FROM studio_write_outcomes WHERE expires_at <= ${DB_NOW}`);
      // Keyed answers past their 24 hours whose key did not come back, on the same clock and with the same bound as a keyed write's sweep.
      await sweepExpiredWriteKeys(sql);
      const bytesBefore = await liveBytes(sql);
      let live = bytesBefore;
      const claimed = new Map<string, Claimed | undefined>();
      // Locks and reads the chunk of `list` that starts at `index`, once: at least the runs of that group, however many.
      const claim = async (list: readonly RetentionGroup[], index: number): Promise<readonly (Claimed | undefined)[]> => {
        const group = list[index]!;
        if (!claimed.has(group.runIds[0]!)) {
          const ids = [...group.runIds];
          for (let next = index + 1; next < list.length && ids.length + list[next]!.runIds.length <= CHUNK; next++) ids.push(...list[next]!.runIds);
          const taken = await claimRuns(sql, ids.filter((one) => !claimed.has(one)));
          for (const one of ids) if (!claimed.has(one)) claimed.set(one, taken.get(one));
        }
        return group.runIds.map((id) => claimed.get(id));
      };
      const deleted: string[] = [];
      // A chat or a run is deleted only when it still qualifies now, inside its locks: one with a new or a resumed turn since
      // the census is kept, and so is a chat with a run that another transaction holds.
      const tryDelete = async (list: readonly RetentionGroup[], index: number, stillDue: (group: { readonly updatedAt: string }) => boolean): Promise<void> => {
        const group = list[index]!;
        if (group.threadId !== null && await chatInUse(sql, group.threadId, group.runIds, graceCutoff)) return;
        const runs = await claim(list, index);
        if (!runs.every((run): run is Claimed => run !== undefined && deletableNow(run.state) && !run.protected)) return;
        if (!stillDue({ updatedAt: newestUpdate(runs.map((run) => run.state))! })) return;
        for (const run of runs) {
          deleted.push(run.state.id);
          live -= run.bytes;
        }
      };
      // Whether the pass has room for the group: always for its first one, so a chat longer than a pass goes too.
      const fits = (group: RetentionGroup) => deleted.length === 0 || deleted.length + group.runIds.length <= maxDeletes;
      let ageNext = 0;
      for (; ageNext < ageDue.length && fits(ageDue[ageNext]!); ageNext++) {
        await tryDelete(ageDue, ageNext, (group) => aged(group) && !inGrace(group));
      }
      let sizeNext = 0;
      if (ageNext === ageDue.length) {
        for (; sizeNext < sizeCandidates.length; sizeNext++) {
          if (live <= policy.maxBytes) break;
          const group = sizeCandidates[sizeNext]!;
          if (inGrace(group)) { keepForGrace(group); continue; }
          if (!fits(group)) break;
          await tryDelete(sizeCandidates, sizeNext, (current) => !inGrace(current));
        }
      }
      // Whole, through the store's deletion; a run's notices stay (one still pending is sent, and the queue purges the rest).
      await deleteRunRows(sql, deleted, false, true);
      const bytesAfter = await liveBytes(sql);
      const overBudget = bytesAfter > policy.maxBytes;
      const sizeRemaining = overBudget ? runsIn(sizeCandidates.slice(sizeNext).filter((group) => !inGrace(group))) : 0;
      return { deleted, bytesBefore, bytesAfter, overBudget, remaining: runsIn(ageDue.slice(ageNext)) + sizeRemaining };
    });
    return {
      at, applied: true, deletedRunIds: batch.deleted, skippedRunIds, graceKeptRunIds: [...graceKept], overBudget: batch.overBudget,
      remaining: batch.remaining, bytesBefore: batch.bytesBefore, bytesAfter: batch.bytesAfter,
      // The database reclaims deleted rows itself: what is live is what the budget counts, and there is no file of this store's own.
      liveBytes: batch.bytesAfter, fileBytes: 0, reclaimableBytes: 0
    };
  }

  /**
   * Every run Studio or core indexed, with the status that decides its fate (Studio's when it has a row, else core's) and its latest
   * change. A row without a status or a parseable time makes the census empty: retention then deletes nothing (as SQLite's does).
   */
  private async census(): Promise<RunState[]> {
    const runs = new Map<string, { status: string; updatedAt: string }>();
    const add = (row: Record<string, unknown>): boolean => {
      const state = stateOf(row.id, Object.hasOwn(row, "status") ? row.status : undefined, row.updated_at);
      if (state === undefined) return false;
      const run = runs.get(state.id) ?? { status: state.status, updatedAt: state.updatedAt };
      if (state.updatedAt > run.updatedAt) run.updatedAt = state.updatedAt;
      runs.set(state.id, run);
      return true;
    };
    for (const row of (await this.sql("list the runs retention selects among", "SELECT id, status, updated_at FROM studio_runs")).rows) if (!add(row)) return [];
    if (await this.coreRecords()) {
      // Studio's row, read first, keeps the lifecycle status; core's decides only for runs Studio never indexed.
      for (const row of (await this.sql("list core's runs", `SELECT id, status, ${CORE_UPDATED} AS updated_at FROM omega_workflow_runs`)).rows) if (!add(row)) return [];
    }
    return [...runs.entries()].map(([id, run]) => ({ id, ...run }));
  }

  /** The chat each run belongs to; a run without one is absent. */
  private async threadsOfRuns(): Promise<ReadonlyMap<string, string>> {
    return new Map((await this.sql("list the chats of the runs", "SELECT run_id, thread_id FROM studio_run_links WHERE thread_id IS NOT NULL")).rows
      .map((row) => [String(row.run_id), String(row.thread_id)]));
  }

  private async coreRecords(): Promise<boolean> {
    return (await this.sql("look for core's run records", "SELECT to_regclass('omega_workflow_runs') AS present")).rows[0]?.present != null;
  }

  /** The runs an Omega Agents session owns, by Studio's row, core's record or an orphaned event log. */
  private async protectedRunIds(): Promise<Set<string>> {
    const ids = new Set<string>();
    for (const row of (await this.sql("find Omega Agents runs", `SELECT id FROM studio_runs WHERE ${STUDIO_MARKER}`)).rows) ids.add(String(row.id));
    if (await this.coreRecords()) {
      for (const row of (await this.sql("find Omega Agents runs", `SELECT id FROM omega_workflow_runs WHERE ${CORE_MARKER}`)).rows) ids.add(String(row.id));
    }
    // Preserve an orphaned event log too: partial ledger loss must not trigger further automatic loss.
    for (const row of (await this.sql("find Omega Agents runs", `SELECT DISTINCT run_id FROM studio_run_events WHERE ${EVENT_MARKER}`)).rows) ids.add(String(row.run_id));
    return ids;
  }
}

/**
 * Whether the chat is in use as this transaction reads it: another transaction holds it, a schedule writes into it, a message
 * to it is being sent, or it has a turn that the census did not see. Holds the chat from then on, so that no new message starts.
 */
async function chatInUse(sql: Transact, threadId: string, known: readonly string[], graceCutoff: number): Promise<boolean> {
  if (!await tryLockThread(sql, threadId)) return true;
  if ((await sql("SELECT 1 AS present FROM studio_crons WHERE thread_id = $1 LIMIT 1", [threadId])).rows.length > 0) return true;
  if (await chatStartHeld(sql, threadId)) return true;
  const seen = new Set(known);
  const links = (await sql(`SELECT l.run_id, l.created_at, r.id IS NOT NULL AS present FROM studio_run_links l
    LEFT JOIN studio_runs r ON r.id = l.run_id WHERE l.thread_id = $1`, [threadId])).rows.filter((link) => !seen.has(String(link.run_id)));
  // A link without a run is left over from one that is gone, or belongs to one that is just starting.
  return links.some((link) => link.present === true || !(Date.parse(String(link.created_at)) < graceCutoff));
}

/**
 * Takes each run's locks without waiting (core's per-run advisory lock and the interrupt lock, the two a delete takes) and reads
 * the runs it holds again: Studio's row (locked, skipping one another transaction holds), core's record and the Omega Agents
 * markers. A run another transaction holds, or one that is gone, is absent from the answer: another pass has it, or it needs none.
 */
async function claimRuns(sql: Transact, ids: readonly string[]): Promise<Map<string, Claimed>> {
  const taken = new Map<string, Claimed>();
  if (ids.length === 0) return taken;
  const sorted = [...ids].sort();
  const held: string[] = [];
  for (const row of (await sql(`SELECT id, pg_try_advisory_xact_lock(hashtext($2 || id)) AS core_held FROM unnest($1::text[]) AS t(id)`, [sorted, coreRunLockKey("")])).rows) {
    // The interrupt lock too, each in its own statement so a run whose core lock another pass holds takes nothing more.
    if (row.core_held === true && await tryLockInterruptRun(sql, String(row.id))) held.push(String(row.id));
  }
  if (held.length === 0) return taken;
  const studio = new Map<string, Record<string, unknown>>();
  for (const row of (await sql("SELECT id, status, updated_at FROM studio_runs WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE SKIP LOCKED", [held])).rows) studio.set(String(row.id), row);
  // A Studio row some other transaction holds is that transaction's run: never read as core's alone.
  const indexed = new Set((await sql("SELECT id FROM studio_runs WHERE id = ANY($1::text[])", [held])).rows.map((row) => String(row.id)));
  const core = new Map<string, Record<string, unknown>>();
  const hasCore = await coreTable(sql);
  if (hasCore) {
    for (const row of (await sql(`SELECT id, status, ${CORE_UPDATED} AS updated_at FROM omega_workflow_runs WHERE id = ANY($1::text[])`, [held])).rows) core.set(String(row.id), row);
  }
  const marked = new Set<string>();
  for (const row of (await sql(`SELECT id FROM studio_runs WHERE id = ANY($1::text[]) AND ${STUDIO_MARKER}`, [held])).rows) marked.add(String(row.id));
  if (hasCore) for (const row of (await sql(`SELECT id FROM omega_workflow_runs WHERE id = ANY($1::text[]) AND ${CORE_MARKER}`, [held])).rows) marked.add(String(row.id));
  for (const row of (await sql(`SELECT DISTINCT run_id FROM studio_run_events WHERE run_id = ANY($1::text[]) AND ${EVENT_MARKER}`, [held])).rows) marked.add(String(row.run_id));
  const bytes = await runBytes(sql, held, hasCore);
  for (const id of held) {
    const studioRow = studio.get(id), coreRow = core.get(id);
    if (indexed.has(id) && studioRow === undefined) continue;
    const mine = studioRow === undefined ? undefined : stateOf(id, Object.hasOwn(studioRow, "status") ? studioRow.status : undefined, studioRow.updated_at);
    const record = coreRow === undefined ? undefined : stateOf(id, Object.hasOwn(coreRow, "status") ? coreRow.status : undefined, coreRow.updated_at);
    if ((studioRow !== undefined && mine === undefined) || (coreRow !== undefined && record === undefined)) continue;
    const run = mine ?? record;
    if (run === undefined) continue;
    taken.set(id, {
      state: { id, status: run.status, updatedAt: record !== undefined && record.updatedAt > run.updatedAt ? record.updatedAt : run.updatedAt },
      protected: marked.has(id), bytes: bytes.get(id) ?? 0
    });
  }
  return taken;
}

/** The bytes each of these runs holds: Studio's row, its events and core's record. */
async function runBytes(sql: Transact, ids: readonly string[], hasCore: boolean): Promise<Map<string, number>> {
  const bytes = new Map<string, number>();
  const add = (id: unknown, value: unknown) => bytes.set(String(id), (bytes.get(String(id)) ?? 0) + Number(value ?? 0));
  for (const row of (await sql(`SELECT id, ${RUN_BYTES} AS bytes FROM studio_runs WHERE id = ANY($1::text[])`, [ids])).rows) add(row.id, row.bytes);
  for (const row of (await sql("SELECT run_id, SUM(octet_length(event_json)) AS bytes FROM studio_run_events WHERE run_id = ANY($1::text[]) GROUP BY run_id", [ids])).rows) add(row.run_id, row.bytes);
  for (const row of (await sql("SELECT parent_id, SUM(octet_length(run_json)) AS bytes FROM studio_asked_runs WHERE parent_id = ANY($1::text[]) GROUP BY parent_id", [ids])).rows) add(row.parent_id, row.bytes);
  for (const row of (await sql(`SELECT r.parent_id, SUM(octet_length(e.event_json)) AS bytes FROM studio_asked_run_events e
    JOIN studio_asked_runs r ON r.id = e.run_id WHERE r.parent_id = ANY($1::text[]) GROUP BY r.parent_id`, [ids])).rows) add(row.parent_id, row.bytes);
  if (hasCore) for (const row of (await sql("SELECT id, pg_column_size(record) AS bytes FROM omega_workflow_runs WHERE id = ANY($1::text[])", [ids])).rows) add(row.id, row.bytes);
  return bytes;
}

/** The payload bytes the run path holds now (inside a transaction it counts that transaction's deletions too). */
async function liveBytes(sql: Transact): Promise<number> {
  const total = async (text: string) => Number((await sql(text)).rows[0]?.bytes ?? 0);
  let bytes = await total(`SELECT COALESCE(SUM(${RUN_BYTES}), 0) AS bytes FROM studio_runs`);
  bytes += await total("SELECT COALESCE(SUM(octet_length(event_json)), 0) AS bytes FROM studio_run_events");
  bytes += await total("SELECT COALESCE(SUM(octet_length(run_json)), 0) AS bytes FROM studio_asked_runs");
  bytes += await total("SELECT COALESCE(SUM(octet_length(event_json)), 0) AS bytes FROM studio_asked_run_events");
  if (await coreTable(sql)) bytes += await total("SELECT COALESCE(SUM(pg_column_size(record)), 0) AS bytes FROM omega_workflow_runs");
  return bytes;
}
