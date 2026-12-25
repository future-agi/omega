// Deleting threads and runs on the Postgres run store: one concern. The SQLite path deletes a thread with its links and
// runs (the index row, events, notices, interrupts, core's record), records the deleted id and forgets the thread's
// idempotency keys in one local write (store/retention.ts deleteStudioRuns, routes/threads.ts removeThread). Here every
// one of those writes is ONE Postgres transaction, so a second server on the URL sees either all of it or none:
// studio_threads, studio_run_links, studio_runs, studio_run_events, studio_run_notices, studio_run_webhooks, the
// interrupt rows and events, studio_idempotency, studio_deleted_thread_ids and core's omega_workflow_runs.
//
// What the caller decides stays the caller's: `check` receives what the transaction read (the thread, its runs and
// their rows, locked) and throws to refuse, which rolls the transaction back. A managed owner (given a `runtime`) runs the
// whole transaction as the deployment's current-admission gate, so it holds the revision lock the run starts and
// recoveries of its deployment hold, and a thread a live start has reserved is busy. Run graphs and lineage are run-store rows
// (written by fork and thread copy) and go in the same transaction; the caller removes only the local policy rows after the commit.

import { ownField } from "../own-fields.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunLink, StudioThreadRow } from "../threads/thread-store.js";
import { linkFromRow, threadFromRow } from "../threads/thread-store.js";
import { transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { deleteInterruptRows, lockInterruptRun, withdrawRows } from "./postgres-interrupts.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { holderIsDead } from "./postgres-revision-work.js";
import { deleteThreadRow } from "./postgres-run-threads.js";

/** One run as the transaction read it (and locked it). */
export interface RunRowFacts {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: string;
  /** The run's owner attempt: set while an attempt executes it. */
  readonly ownerAttempt: string | null;
  readonly workflow: unknown;
  readonly input: unknown;
}

/** Core's record of a run, as the transaction read it. */
export interface CoreRecordFacts {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: string | undefined;
  readonly workflow: unknown;
  readonly metadata: unknown;
}

/** What a thread delete reads before it removes anything. */
export interface ThreadDeleteFacts {
  /** Undefined when the thread is gone. */
  readonly thread: StudioThreadRow | undefined;
  /** The thread's runs, in link order. */
  readonly runIds: readonly string[];
  /** Studio's rows of those runs, by id (a run with no row is missing). */
  readonly runs: ReadonlyMap<string, RunRowFacts>;
  /** Core's records of those runs, by id. */
  readonly core: ReadonlyMap<string, CoreRecordFacts>;
  /** Runs, among all the store's, that wait (an Omega Agents session's approval is such a wait): id, workflow and input. */
  readonly waiting: ReadonlyArray<{ readonly id: string; readonly workflow: unknown; readonly input: unknown }>;
  /** The runs of the thread with a tool call that waits for a person. */
  readonly toolWaiting: ReadonlySet<string>;
  /** A managed owner only: another server's live start holds the thread. */
  readonly reserved: boolean;
}

/** What a run delete reads before it removes anything. */
export interface RunDeleteFacts {
  readonly run: RunRowFacts | undefined;
  readonly core: CoreRecordFacts | undefined;
  readonly link: StudioRunLink | undefined;
  /** Runs whose input names this one as the turn they follow (a chat reply). */
  readonly dependents: readonly unknown[];
}

const field = (value: unknown, key: string): unknown => (typeof value === "object" && value !== null ? ownField(value, key) : undefined);
const json = (text: unknown): unknown => {
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
};

function runFacts(row: Record<string, unknown>): RunRowFacts {
  return {
    id: String(row.id), status: String(Object.hasOwn(row, "status") ? row.status : ""), updatedAt: String(row.updated_at), ownerAttempt: typeof row.owner_attempt === "string" ? row.owner_attempt : null,
    workflow: json(row.workflow_json), input: json(row.input_json)
  };
}

export async function coreTable(sql: Transact): Promise<boolean> {
  return (await sql("SELECT to_regclass('omega_workflow_runs') AS present")).rows[0]?.present != null;
}

async function coreFacts(sql: Transact, runIds: readonly string[]): Promise<Map<string, CoreRecordFacts>> {
  const found = new Map<string, CoreRecordFacts>();
  if (runIds.length === 0 || !await coreTable(sql)) return found;
  const rows = await sql(`SELECT id, status, record->>'updatedAt' AS updated_at, record->'workflow' AS workflow, record->'metadata' AS metadata
    FROM omega_workflow_runs WHERE id = ANY($1::text[])`, [[...runIds]]);
  for (const row of rows.rows) {
    found.set(String(row.id), { id: String(row.id), status: String(Object.hasOwn(row, "status") ? row.status : ""), updatedAt: typeof row.updated_at === "string" ? row.updated_at : undefined,
      workflow: row.workflow, metadata: row.metadata });
  }
  return found;
}

/** The key of core's per-run advisory lock, the one its saves hold. */
export const coreRunLockKey = (runId: string): string => `omega:workflow-run:${runId}`;

/** Takes core's per-run lock (the one its saves hold) for each run, in a fixed order, so a core save never interleaves with the delete. */
async function lockCoreRuns(sql: Transact, runIds: readonly string[]): Promise<void> {
  for (const id of [...runIds].sort()) await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [coreRunLockKey(id)]);
}

/**
 * Removes the runs' rows from every table of the run path, inside the caller's transaction. `keepWithdrawn`: see deleteInterruptRows.
 * `keepNotices`: leave the runs' notices, as retention does (a notice still to be sent outlives its run; the queue purges the settled ones).
 */
export async function deleteRunRows(sql: Transact, runIds: readonly string[], keepWithdrawn: boolean, keepNotices = false): Promise<void> {
  const ids = [...runIds];
  if (ids.length === 0) return;
  await deleteInterruptRows(sql, ids, keepWithdrawn);
  await sql("DELETE FROM studio_run_events WHERE run_id = ANY($1::text[])", [ids]);
  if (!keepNotices) await sql("DELETE FROM studio_run_notices WHERE run_id = ANY($1::text[])", [ids]);
  await sql("DELETE FROM studio_run_webhooks WHERE run_id = ANY($1::text[])", [ids]);
  await sql("DELETE FROM studio_run_policies WHERE run_id = ANY($1::text[])", [ids]);
  // Its earlier checkpoints (studio_run_checkpoints) go with the row they belong to.
  await sql("DELETE FROM studio_runs WHERE id = ANY($1::text[])", [ids]);
  await sql("DELETE FROM studio_run_links WHERE run_id = ANY($1::text[])", [ids]);
  // A fork and a thread copy write each run's graph and lineage in the run store (postgres-run-lineage.ts): they go with the run.
  await sql("DELETE FROM studio_run_graphs WHERE run_id = ANY($1::text[])", [ids]);
  await sql("DELETE FROM studio_run_lineage WHERE run_id = ANY($1::text[])", [ids]);
  await sql("DELETE FROM studio_idempotency WHERE resource_id = ANY($1::text[])", [ids]);
  if (await coreTable(sql)) await sql("DELETE FROM omega_workflow_runs WHERE id = ANY($1::text[])", [ids]);
}


/** Reads what a thread delete decides on. With `lock` the thread, its runs and their core records are locked until the transaction ends. */
async function readThreadFacts(sql: Transact, threadId: string, runtime: RuntimeIdentity | undefined, lock: boolean): Promise<ThreadDeleteFacts> {
  const row = (await sql(`SELECT * FROM studio_threads WHERE id = $1${lock ? " FOR UPDATE" : ""}`, [threadId])).rows[0];
  const thread = row === undefined ? undefined : threadFromRow(row);
  const runIds = (await sql("SELECT run_id FROM studio_run_links WHERE thread_id = $1 ORDER BY seq ASC", [threadId])).rows.map((link) => String(link.run_id));
  if (lock) {
    await lockCoreRuns(sql, runIds);
    for (const id of [...runIds].sort()) await lockInterruptRun(sql, id);
  }
  const runs = new Map<string, RunRowFacts>();
  if (runIds.length > 0) {
    for (const run of (await sql(`SELECT * FROM studio_runs WHERE id = ANY($1::text[])${lock ? " FOR UPDATE" : ""}`, [runIds])).rows) runs.set(String(run.id), runFacts(run));
  }
  const core = await coreFacts(sql, runIds);
  const waiting = (await sql("SELECT id, workflow_json, input_json FROM studio_runs WHERE status = 'waiting'")).rows
    .map((wait) => ({ id: String(wait.id), workflow: json(wait.workflow_json), input: json(wait.input_json) }));
  const toolWaiting = new Set<string>(runIds.length === 0 ? [] : (await sql(`SELECT DISTINCT run_id FROM studio_interrupts
    WHERE run_id = ANY($1::text[]) AND kind = 'tool' AND status IN ('pending', 'resolving')`, [runIds])).rows.map((wait) => String(wait.run_id)));
  let reserved = false;
  if (runtime !== undefined) {
    const holder = (await sql("SELECT runtime_identity FROM studio_thread_admission WHERE deployment_id = $1 AND thread_id = $2",
      [runtime.deploymentId, threadId])).rows[0];
    reserved = holder !== undefined && !await holderIsDead(sql, runtime.deploymentId, String(holder.runtime_identity));
  }
  return { thread, runIds, runs, core, waiting, toolWaiting, reserved };
}

export class PostgresStudioRunDeletion {
  private readonly ownership: PostgresRevisionOwnership;

  constructor(private readonly pool: PostgresPool) {
    this.ownership = new PostgresRevisionOwnership(pool);
  }

  /**
   * One transaction on this store: a managed owner's (given a `runtime`) is the deployment's current-admission gate, holding the
   * revision lock; any other is a plain transaction. Retention runs its whole pass in it (postgres-run-retention.ts).
   */
  transact<T>(operation: string, runtime: RuntimeIdentity | undefined, body: (sql: Transact) => Promise<T>): Promise<T> {
    return this.run(operation, runtime, body);
  }

  /** One transaction; a managed owner's is the deployment's current-admission gate (revision lock, lease and admission fence first). */
  private run<T>(operation: string, runtime: RuntimeIdentity | undefined, body: (sql: Transact) => Promise<T>): Promise<T> {
    return runtime === undefined ? transaction(this.pool, operation, body) : this.ownership.withCurrentAdmission(runtime, body);
  }

  /** What a thread delete would decide on, read without locking or writing anything (an early refusal before side effects that cannot be undone). */
  peekThread(threadId: string, runtime?: RuntimeIdentity): Promise<ThreadDeleteFacts> {
    return transaction(this.pool, "read a thread", (sql) => readThreadFacts(sql, threadId, runtime, false));
  }

  /**
   * Deletes a thread with its runs, links, keys and records, and records its id as deleted, in one transaction. `check`
   * runs after the thread and its runs are read and locked and before anything is removed. Resolves with the run ids removed.
   */
  deleteThread(input: {
    readonly threadId: string;
    readonly deletedAt: string;
    readonly runtime?: RuntimeIdentity | undefined;
    readonly check: (facts: ThreadDeleteFacts) => void;
  }): Promise<readonly string[]> {
    const { threadId, deletedAt, runtime } = input;
    return this.run("delete a thread", runtime, async (sql) => {
      const facts = await readThreadFacts(sql, threadId, runtime, true);
      const { runIds } = facts;
      input.check(facts);
      await deleteRunRows(sql, runIds, false);
      await sql("UPDATE studio_run_links SET thread_id = NULL WHERE thread_id = $1", [threadId]);
      await deleteThreadRow(sql, threadId, deletedAt);
      await sql("DELETE FROM studio_idempotency WHERE resource_id = $1", [threadId]);
      return runIds;
    });
  }

  /**
   * Deletes one run with its events, notices, links, interrupts and core's record, in one transaction. The run's open
   * interrupt rows are withdrawn first, naming the thread the run was linked to, as the SQLite delete does. `check` runs
   * after the run is read and locked and before anything is removed. Resolves with the run's link (undefined: none).
   */
  deleteRun(input: {
    readonly runId: string;
    readonly at: string;
    readonly runtime?: RuntimeIdentity | undefined;
    readonly check: (facts: RunDeleteFacts) => void;
  }): Promise<{ readonly link: StudioRunLink | undefined }> {
    const { runId, at, runtime } = input;
    return this.run("delete a run", runtime, async (sql) => {
      await lockCoreRuns(sql, [runId]);
      const row = (await sql("SELECT * FROM studio_runs WHERE id = $1 FOR UPDATE", [runId])).rows[0];
      const linkRow = (await sql("SELECT * FROM studio_run_links WHERE run_id = $1 FOR UPDATE", [runId])).rows[0];
      const link = linkRow === undefined ? undefined : linkFromRow(linkRow);
      const core = (await coreFacts(sql, [runId])).get(runId);
      // Parsed here: the database's JSON functions refuse a text that holds a NUL or half of an emoji.
      const dependents = (await sql("SELECT input_json FROM studio_runs WHERE strpos(input_json, $1) > 0", [runId])).rows
        .map((dependent) => json(dependent.input_json)).filter((input) => ["input", "chat", "after"].reduce(field, input) === runId);
      input.check({ run: row === undefined ? undefined : runFacts(row), core, link, dependents });
      // Withdraw what still waits, and keep every withdrawal event with the link its run had: a stream that reconnects
      // after the delete still sees the pause end under its thread.
      await lockInterruptRun(sql, runId);
      await withdrawRows(sql, runId, new Set(), at);
      const deletedLink = { threadId: link?.threadId ?? null, entryId: link?.entryId ?? null };
      for (const event of (await sql(`SELECT seq, row_json FROM studio_interrupt_events
        WHERE kind = 'interrupt.withdrawn' AND interrupt_id IN (SELECT id FROM studio_interrupts WHERE run_id = $1)`, [runId])).rows) {
        await sql("UPDATE studio_interrupt_events SET row_json = $1 WHERE seq = $2", [JSON.stringify({ ...JSON.parse(String(event.row_json)) as object, deletedLink }), event.seq]);
      }
      await deleteRunRows(sql, [runId], true);
      return { link };
    });
  }
}

