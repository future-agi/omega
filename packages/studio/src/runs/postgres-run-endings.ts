// The run index's ending writes on the Postgres store (runs/postgres-run-index.ts): unowned and owned cancels,
// interrupts, recovery of a gone owner, the managed-revision endings, and the breakpoint discard. Each mirrors the SQLite
// store's statement and fence (runs/run-index.ts). Two things the SQLite store has are absent here, and say so:
// - Core's saved records are not in this database, so recovery never settles a run from one: a gone owner's run is
//   interrupted (the SQLite store does the same when its file does not hold core's records).
// Run notices: opened with run events (postgres-run-notices.ts), a write that gives an attempt its final state queues the
// attempt's notice in the SAME transaction (`finalWrite`), as the SQLite index's `final` does: a notice that cannot be
// queued undoes the final state too, and a write that changed no row queues none. A notice the caller passes to
// cancelUnowned (or the index's settle) joins the same transaction. Without run events and without a caller's notice it
// is the write alone.

import type { WorkflowBreakpoints } from "@omega/core";
import type { StudioRunStatus } from "@omega/studio-protocol";
import { revisionOwner, runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { NOW_MS, query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { lockRevisionDeployment } from "./postgres-revision-lock.js";
import { insertNotice, type PostgresStudioRunNoticeStore } from "./postgres-run-notices.js";
import { revisionDeathProven, StudioRunOwnershipLost, type StudioRunOwner } from "./run-index.js";
import type { StudioRunNoticeInsert } from "./run-store-records.js";

/**
 * A write that may give the run's current attempt its final state (`write` returns whether it changed the run), and the
 * attempt's notice queued in the same transaction (the SQLite index's `final`): this store's own (`queueFor`), then a
 * caller's, which loses to it on the same attempt and kind. `endedAt` says when the attempt ended (default `at`, which
 * starts the notice's delivery window).
 */
export async function finalWrite(
  pool: PostgresPool, notices: PostgresStudioRunNoticeStore | undefined, id: string, at: string,
  write: (sql: Transact) => Promise<boolean>, endedAt: () => string = () => at, revision?: number, notice?: StudioRunNoticeInsert,
  before?: (sql: Transact) => Promise<void>
): Promise<boolean> {
  const queues = notices !== undefined && notices.enabled;
  if (notice === undefined && !queues && before === undefined) return write((text, values = []) => query(pool, "end a run", text, values));
  return transaction(pool, "end a run", async (sql) => {
    // A managed owner's end: its deployment lock and live lease come before anything else in the transaction.
    if (before !== undefined) await before(sql);
    const changed = await write(sql);
    if (changed && queues) await notices?.queueFor(sql, id, at, endedAt(), revision);
    if (changed && notice !== undefined) await insertNotice(sql, id, notice);
    return changed;
  });
}

/** The SQLite store's interruptRow: a running row whose legacy attempt is `ownerAttempt` (null matches no owner). */
async function interruptRow(sql: Transact, id: string, ownerAttempt: string | undefined, at: string): Promise<boolean> {
  return (await sql(`UPDATE studio_runs SET status = 'interrupted', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
      interrupted_at = $1, updated_at = $1 WHERE id = $2 AND status = 'running' AND owner_attempt IS NOT DISTINCT FROM $3 AND owner_runtime IS NULL`,
  [at, id, ownerAttempt ?? null])).rowCount === 1;
}

export class PostgresRunEndings {
  private readonly sql: Transact;

  private final(id: string, at: string, write: (sql: Transact) => Promise<boolean>, notice?: StudioRunNoticeInsert): Promise<boolean> {
    return finalWrite(this.pool, this.notices, id, at, write, undefined, undefined, notice);
  }

  /** revisionOverlap: as the SQLite index's option (revision overlap, on unless OMEGA_DEPLOY_REVISION_OVERLAP=0, read once at open). */
  constructor(private readonly pool: PostgresPool, private readonly revisionOverlap = false, private readonly notices?: PostgresStudioRunNoticeStore) {
    this.sql = (text, values = []) => query(pool, "end a run", text, values);
  }

  failQueued(id: string, at: string): Promise<boolean> {
    return this.final(id, at, async (sql) =>
      (await sql("UPDATE studio_runs SET status = 'failed', updated_at = $1 WHERE id = $2 AND status = 'queued'", [at, id])).rowCount === 1);
  }

  cancelUnowned(id: string, from: readonly StudioRunStatus[], at: string, notice?: StudioRunNoticeInsert): Promise<boolean> {
    return this.final(id, at, async (sql) => (await sql(`UPDATE studio_runs SET status = 'cancelled', updated_at = $1
      WHERE id = $2 AND owner_attempt IS NULL AND status = ANY($3::text[])`, [at, id, [...from]])).rowCount === 1, notice);
  }

  /** The SQLite index's supersede (runs/run-index.ts): one conditional UPDATE, and no notice. */
  async supersede(id: string, at: string): Promise<boolean> {
    return (await this.sql(`UPDATE studio_runs SET status = 'cancelled', updated_at = $1
      WHERE id = $2 AND owner_attempt IS NULL AND status = 'waiting'`, [at, id])).rowCount === 1;
  }

  cancelOwned(id: string, ownerAttempt: string, at: string): Promise<boolean> {
    return this.final(id, at, async (sql) => (await sql(`UPDATE studio_runs SET status = 'cancelled', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
      updated_at = $1 WHERE id = $2 AND status = 'running' AND owner_attempt = $3 AND owner_runtime IS NULL`, [at, id, ownerAttempt])).rowCount === 1);
  }

  interrupt(id: string, ownerAttempt: string | undefined, at: string): Promise<boolean> {
    return this.final(id, at, (sql) => interruptRow(sql, id, ownerAttempt, at));
  }

  /** No core records in this database: a gone owner's run is interrupted, fenced on its attempt. */
  async endGone(id: string, ownerAttempt: string | undefined, at: string): Promise<StudioRunStatus | undefined> {
    return await this.final(id, at, (sql) => interruptRow(sql, id, ownerAttempt, at)) ? "interrupted" : undefined;
  }

  /** The SQLite store's withAttempt check, then the same fenced end: the incarnation's lease must be live. */
  async endOwnedRevision(id: string, owner: StudioRunOwner, at: string, cancelled: boolean): Promise<StudioRunStatus | undefined> {
    const expected = revisionOwner(owner);
    if (expected === undefined) return undefined;
    const key = runtimeKey(expected.runtime);
    const status: StudioRunStatus = cancelled ? "cancelled" : "interrupted";
    return transaction(this.pool, "end a revision attempt", async (sql) => {
      await lockRevisionDeployment(sql, expected.runtime.deploymentId);
      await liveAttempt(sql, id, expected.attempt, key);
      const changed = (await sql(`UPDATE studio_runs SET status = $1, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
          interrupted_at = CASE WHEN $1 = 'interrupted' THEN $2 ELSE interrupted_at END, updated_at = $2
        WHERE id = $3 AND status = 'running' AND owner_attempt = $4 AND owner_runtime = $5`, [status, at, id, expected.attempt, key])).rowCount === 1;
      if (changed) await this.notices?.queueFor(sql, id, at, at, expected.runtime.revision);
      return changed ? status : undefined;
    });
  }

  /** As the SQLite store: revoke the incarnation's lease only once it expired, then interrupt exactly its attempt. */
  async endExpiredRevision(id: string, owner: StudioRunOwner, at: string): Promise<StudioRunStatus | undefined> {
    const expected = revisionOwner(owner);
    if (expected === undefined) return undefined;
    // Overlap mode: as the SQLite index, no proof of death means no write; nothing here needs the row read first.
    if (this.revisionOverlap && !revisionDeathProven()) return undefined;
    const key = runtimeKey(expected.runtime);
    return transaction(this.pool, "end an expired revision attempt", async (sql) => {
      await lockRevisionDeployment(sql, expected.runtime.deploymentId);
      if ((await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND status = 'running' AND owner_attempt = $2 AND owner_runtime = $3 FOR UPDATE",
        [id, expected.attempt, key])).rows.length === 0) return undefined;
      const revoked = (await sql(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1
        WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining') AND expires_at <= ${NOW_MS}`, [key])).rowCount;
      if (revoked !== 1 && (await sql("SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase = 'revoked'", [key])).rows.length === 0) return undefined;
      const changed = (await sql(`UPDATE studio_runs SET status = 'interrupted', owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
        interrupted_at = $1, updated_at = $1 WHERE id = $2 AND status = 'running' AND owner_attempt = $3 AND owner_runtime = $4`,
      [at, id, expected.attempt, key])).rowCount === 1;
      if (changed) await this.notices?.queueFor(sql, id, at, at, expected.runtime.revision);
      return changed ? "interrupted" : undefined;
    });
  }

  /**
   * Not fenced on a legacy owner (Continue calls it before it claims). A managed-revision owner takes the deployment lock
   * first, and must be its deployment's current admission with a live lease, checked in the same transaction (the SQLite
   * store's withCurrentAdmission).
   */
  discardBreakpoints(id: string, owner: StudioRunOwner, takeLive: () => WorkflowBreakpoints | undefined): Promise<string[]> {
    const expected = revisionOwner(owner);
    return transaction(this.pool, "discard run breakpoints", async (sql) => {
      if (expected !== undefined) {
        await lockRevisionDeployment(sql, expected.runtime.deploymentId);
        await new PostgresRevisionOwnership(this.pool).assertCurrentAdmission(sql, expected.runtime);
      }
      const live = takeLive();
      const row = (await sql("SELECT breakpoints_json FROM studio_runs WHERE id = $1 FOR UPDATE", [id])).rows[0];
      const stored = typeof row?.breakpoints_json === "string" ? JSON.parse(row.breakpoints_json) as WorkflowBreakpoints : undefined;
      if (stored !== undefined) await sql("UPDATE studio_runs SET breakpoints_json = NULL WHERE id = $1", [id]);
      return [...new Set([...(live?.before ?? []), ...(live?.after ?? []), ...(stored?.before ?? []), ...(stored?.after ?? [])])];
    });
  }
}

/** The owner's lease must be live (active or draining, unexpired), its row locked FOR SHARE; no live lease is a lost ownership and writes nothing. */
export async function requireLiveLease(sql: Transact, id: string, runtime: RuntimeIdentity): Promise<void> {
  if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS} FOR SHARE`,
    [runtimeKey(runtime)])).rows.length === 0) throw new StudioRunOwnershipLost(id);
}

/**
 * The SQLite store's RevisionOwnership.withAttempt check: the run on this attempt, and a live active or draining lease.
 * Locks in the order every Postgres write here uses (the run's row, then the lease), so two writes never wait on each
 * other in a cycle (endExpiredRevision holds the row, then updates the lease).
 */
export async function liveAttempt(sql: Transact, id: string, attempt: string, key: string | null): Promise<void> {
  if ((await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND owner_attempt = $2 AND owner_runtime = $3 FOR UPDATE", [id, attempt, key])).rows.length === 0) {
    throw new Error("Revision ownership lost");
  }
  if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS} FOR SHARE`,
    [key])).rows.length === 0) throw new Error("Revision ownership lost");
}
