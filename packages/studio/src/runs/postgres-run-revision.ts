// The run-coupled managed-revision writes on the Postgres run store: each is ONE transaction that takes the deployment's
// revision lock first (postgres-revision-lock.ts) and commits its ledger rows (accepted work, thread admission, admission
// tickets) together with the run rows they belong to, as the SQLite store's single IMMEDIATE write does:
// - queueRevision: the queue row and the run's accepted work;
// - endQueuedRevision: a queued run's end, its notice and the end of its accepted work;
// - recordAdmittedRun: a run start's thread link, the thread reservation's new name and the front's admission ticket;
// - adoptRevisionQueue, settleWork and the thread reservation: the work module's gates (postgres-revision-work.ts).
// Ownership of queued work is the work row's runtime_identity, moved in the adoption gate. A queued run's `queuedBy` lives in
// the SQLite policy file, outside any Postgres transaction: callers write it after the commit, as advice, and nothing here
// reads it.

import { revisionOverlapEnabled, UNRECORDED_REVISION_DIGEST } from "../store/revision-work.js";
import { ownField } from "../own-fields.js";
import type { QueuedRevisionRequest, ThreadAdmissionInput, ThreadAdmissionReservation } from "../store/revision-work.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import type { StudioRunLink } from "../threads/thread-store.js";
import { NOW_MS, type PostgresPool, type Transact } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { revisionGate } from "./postgres-revision-lock.js";
import { acceptAdmissionTicket } from "./postgres-revision-tickets.js";
import {
  adoptRevisionQueue, bindThreadAdmission, endQueuedRevisionWork, readRevisionWork, recordQueuedRevisionWork, releaseThreadAdmission, reserveThreadAdmission, settleRevisionWork
} from "./postgres-revision-work.js";
import type { PostgresStudioRunNoticeStore } from "./postgres-run-notices.js";
import { insertQueuedRun, type QueuedRunRow } from "./postgres-run-index.js";
import type { StudioThreadsStore } from "./run-store-records.js";
import type { StudioStoredRunPolicy } from "./durability.js";
import { writeRunPolicy } from "./postgres-run-policies.js";

/** What a run start writes with its thread link in one transaction (`recordAdmittedRun`). */
export interface AdmittedRunRecord {
  readonly runtime: RuntimeIdentity;
  readonly link: StudioRunLink;
  readonly thread?: Parameters<StudioThreadsStore["recordRun"]>[1];
  /** The durable thread reservation this start holds, renamed from its attempt to the run it started. */
  readonly admission?: { readonly threadId: string; readonly attemptId: string };
  /** The front's admission ticket for this request, consumed by acceptance. */
  readonly ticket?: string;
  /** The run's policy, written with its link in the same transaction. */
  readonly policy?: StudioStoredRunPolicy;
}

/** A run queued for revision work: its replayable request, as store/revision-work.ts records it. */
export interface QueuedRevisionWork {
  readonly digest: string;
  readonly run: { readonly runId: string; readonly threadId: string | null; readonly request: unknown; readonly createdAt: string; readonly afterThread: boolean;
    readonly startAfter?: number | undefined; readonly durability?: string | undefined };
}

const lost = (): never => { throw new Error("Revision ownership lost"); };

export class PostgresRunRevision {
  private readonly ownership: PostgresRevisionOwnership;

  constructor(private readonly pool: PostgresPool, private readonly notices?: PostgresStudioRunNoticeStore,
    private readonly maskScope: () => string | undefined = () => undefined) {
    this.ownership = new PostgresRevisionOwnership(pool);
  }

  /** The queue row and (given a digest) the run's accepted work, under the runtime's current admission: both commit, or neither does. */
  queueRevision(run: QueuedRunRow, runtime: RuntimeIdentity, work?: QueuedRevisionWork): Promise<void> {
    return revisionGate(this.pool, "queue a revision run", runtime.deploymentId, async (sql) => {
      await this.ownership.assertCurrentAdmission(sql, runtime);
      await insertQueuedRun(sql, run, this.maskScope());
      if (work !== undefined) await recordQueuedRevisionWork(sql, runtime, work.digest, work.run);
    });
  }

  /**
   * Ends a still-queued, unowned run this boot accepted: the run row, its notice and its accepted work in one transaction.
   * `Revision ownership lost` unless the runtime holds a live lease and owns the run's accepted work (a run with none is
   * nobody else's); false when the run is no longer queued.
   */
  endQueuedRevision(runId: string, runtime: RuntimeIdentity, status: "failed" | "cancelled", at: string): Promise<boolean> {
    const key = runtimeKey(runtime);
    return revisionGate(this.pool, "end a queued revision run", runtime.deploymentId, async (sql) => {
      if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS} FOR SHARE`, [key])).rows.length === 0) lost();
      const work = (await sql("SELECT runtime_identity FROM studio_revision_work WHERE run_id = $1 AND state = 'queued' FOR UPDATE", [runId])).rows[0];
      if (work !== undefined && String(work.runtime_identity) !== key) lost();
      const changed = (await sql(`UPDATE studio_runs SET status = $1, updated_at = $2 WHERE id = $3 AND status = 'queued' AND owner_attempt IS NULL`,
        [status, at, runId])).rowCount === 1;
      if (!changed) return false;
      await this.notices?.queueFor(sql, runId, at, at, runtime.revision);
      if (revisionOverlapEnabled()) await endQueuedRevisionWork(sql, runId, status === "failed" ? "terminal" : "cancelled");
      return true;
    });
  }

  /**
   * The SQLite cancel pass's withExpiredQueue for a managed queued run whose owner never came back (runs/schedule.ts): one transaction
   * that rechecks the run is still queued and unowned, leaves a run that still has accepted work to the code that accepted it
   * (adoptRevisionQueue), revokes the owner's lease once it has expired (or finds it revoked), and cancels the run with its notice.
   */
  cancelExpiredQueue(runId: string, runtime: RuntimeIdentity, at: string): Promise<boolean> {
    const key = runtimeKey(runtime);
    return revisionGate(this.pool, "cancel an expired queued run", runtime.deploymentId, async (sql) => {
      if ((await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND status = 'queued' AND owner_attempt IS NULL FOR UPDATE", [runId])).rows.length === 0) return false;
      // Work some code can adopt waits for it; work recorded with no code digest can be adopted by none, so it ends with its run.
      const work = revisionOverlapEnabled() ? (await sql("SELECT revision_digest FROM studio_revision_work WHERE run_id = $1 AND state = 'queued'", [runId])).rows[0] : undefined;
      if (work !== undefined && ownField(work, "revision_digest") !== UNRECORDED_REVISION_DIGEST) return false;
      const revoked = (await sql(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
        WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining') AND expires_at <= ${NOW_MS}`, [key])).rowCount;
      if (revoked !== 1 && (await sql("SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase = 'revoked'", [key])).rows.length === 0) return false;
      const changed = (await sql("UPDATE studio_runs SET status = 'cancelled', updated_at = $1 WHERE id = $2 AND status = 'queued' AND owner_attempt IS NULL", [at, runId])).rowCount === 1;
      if (changed) await this.notices?.queueFor(sql, runId, at, at, runtime.revision);
      if (changed && work !== undefined) await endQueuedRevisionWork(sql, runId, "cancelled");
      return changed;
    });
  }

  /**
   * Whether a run still has accepted work waiting to start that some code can adopt, read under its deployment's lock (the work row
   * names the deployment). Work recorded with no code digest waits for no code: the orphan sweep does not leave its run to adoption.
   */
  async hasQueuedWork(runId: string): Promise<boolean> {
    const work = await readRevisionWork(this.pool, runId);
    return work !== undefined && work.state === "queued" && work.revisionDigest !== UNRECORDED_REVISION_DIGEST;
  }

  /** Ends a run's accepted work and frees its thread reservation (the run's attempt is named by the run id). */
  settleWork(runId: string, runtime: RuntimeIdentity, state: "terminal" | "cancelled"): Promise<boolean> {
    return settleRevisionWork(this.pool, runId, runId, state, runtime);
  }

  /** Takes over the queued work this code accepted whose owner's lease ended: the work row's owner moves, in the gate; queuedBy is the caller's, after the commit. */
  adoptRevisionQueue(runtime: RuntimeIdentity, revisionDigest: string, queuedBy: { readonly pid: number; readonly server: string }):
    Promise<Array<{ readonly runId: string; readonly request: QueuedRevisionRequest }>> {
    return adoptRevisionQueue(this.pool, runtime, revisionDigest, queuedBy);
  }

  reserveThreadAdmission(given: ThreadAdmissionInput): Promise<ThreadAdmissionReservation> { return reserveThreadAdmission(this.pool, given); }

  bindThreadAdmission(deploymentId: string, threadId: string, attemptId: string, runId: string): Promise<boolean> {
    return revisionGate(this.pool, "bind a thread admission", deploymentId, (sql) => bindThreadAdmission(sql, deploymentId, threadId, attemptId, runId));
  }

  releaseThreadAdmission(deploymentId: string, threadId: string, attemptId: string): Promise<boolean> {
    return revisionGate(this.pool, "release a thread admission", deploymentId, (sql) => releaseThreadAdmission(sql, deploymentId, threadId, attemptId));
  }

  /**
   * A managed run start's records in one transaction: the thread (created or bound to its entry), the run's link, the thread
   * reservation renamed to the run (the answer: whether this start held it), and the front's ticket consumed. The thread statements are those of
   * PostgresStudioThreadsStore.recordRun (postgres-run-threads.ts), which opens a transaction of its own.
   */
  recordAdmittedRun(given: AdmittedRunRecord): Promise<boolean> {
    const { runtime, link, thread, admission, ticket, policy } = given;
    return revisionGate(this.pool, "record an admitted run", runtime.deploymentId, async (sql) => {
      const bound = admission === undefined ? false : await bindThreadAdmission(sql, runtime.deploymentId, admission.threadId, admission.attemptId, link.runId);
      await recordRunLink(sql, link, thread);
      if (policy !== undefined) await writeRunPolicy(sql, policy);
      if (ticket !== undefined) await acceptAdmissionTicket(sql, runtime, ticket, link.runId);
      return bound;
    });
  }
}

/** PostgresStudioThreadsStore.recordRun's statements, on the caller's transaction. */
async function recordRunLink(sql: Transact, link: StudioRunLink, thread: AdmittedRunRecord["thread"]): Promise<void> {
  const create = thread?.create;
  const created = create === undefined ? false : ((await sql(`INSERT INTO studio_threads (id, entry_id, name, metadata_json, model, created_at, updated_at, ttl_json)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
  [create.id, create.entryId, create.name, JSON.stringify(create.metadata), create.model ?? null, create.createdAt, create.updatedAt,
    Object.hasOwn(create, "ttl") ? JSON.stringify(create.ttl) ?? null : null])).rowCount ?? 0) > 0;
  if (!created && create === undefined && thread?.bindEntry !== undefined) {
    await sql("UPDATE studio_threads SET entry_id = $1 WHERE id = $2 AND entry_id IS NULL", [thread.bindEntry.entryId, thread.bindEntry.threadId]);
  }
  await sql("INSERT INTO studio_run_links (run_id, thread_id, entry_id, created_at) VALUES ($1, $2, $3, $4)", [link.runId, link.threadId, link.entryId, link.createdAt]);
  // The run's tracing project, in the same transaction as its link (as PostgresStudioThreadsStore.recordRun writes it).
  if (thread?.projectId !== undefined) {
    await sql("INSERT INTO studio_run_projects (run_id, project_id) VALUES ($1, $2) ON CONFLICT (run_id) DO NOTHING", [link.runId, thread.projectId]);
  }
}
