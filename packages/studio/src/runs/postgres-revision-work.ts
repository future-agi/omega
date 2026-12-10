// Accepted work and thread admission (store/revision-work.ts) on the Postgres run store: the same tables, results and errors,
// in the same schema as the runs they gate. Each gate is one transaction that holds the deployment's revision lock before its
// first read (revisionGate), as the SQLite store's IMMEDIATE transaction holds the file's write lock; a write the caller makes
// inside its own transaction takes `sql` and no lock, because the caller already holds it. Times are bigint milliseconds on the
// database clock and read back as numbers. The overlap flag and the request validation are the SQLite module's own.

import { StudioProtocolError } from "@omega/studio-protocol";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import {
  checkRevisionWork, requireRevisionOverlap, type QueuedRevisionRequest, type RevisionWork, type RevisionWorkInput,
  type RevisionWorkReservation, type RevisionWorkRow, type RevisionWorkState, type ThreadAdmissionInput, type ThreadAdmissionReservation
} from "../store/revision-work.js";
import { NOW_MS, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";

export { checkRevisionWork };

const LIVE_LEASE = `SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`;

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid revision work");
  return value;
}
function ownershipInteger(value: number, minimum: number): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > Number.MAX_SAFE_INTEGER - 1) throw new Error("Invalid ownership integer");
}

/** Throws unless `key` holds an unexpired active or draining lease. */
async function assertLiveLease(sql: Transact, key: string | null): Promise<void> {
  if ((await sql(LIVE_LEASE, [key])).rows[0] === undefined) throw new Error("Revision ownership lost");
}

/** The admission gate: a live lease, then `generation` as the deployment's current admission of `identity`. */
async function assertAdmission(sql: Transact, identity: RuntimeIdentity, generation: number): Promise<void> {
  ownershipInteger(generation, 1);
  const key = runtimeKey(identity);
  await assertLiveLease(sql, key);
  if ((await sql("SELECT 1 FROM studio_admission WHERE deployment_id = $1 AND generation = $2 AND identity = $3",
    [identity.deploymentId, generation, key])).rows[0] === undefined) throw new Error("Revision ownership lost");
}

function workRow(row: Record<string, unknown>): RevisionWorkRow {
  return { deploymentId: String(row.deployment_id), runId: String(row.run_id), runtimeIdentity: String(row.runtime_identity), admittedGeneration: Number(row.admitted_generation),
    attemptId: String(row.attempt_id), threadId: row.thread_id === null ? null : String(row.thread_id), revisionDigest: String(row.revision_digest),
    acceptedAt: Number(row.accepted_at), state: row.state as RevisionWorkState, terminalAt: row.terminal_at === null ? null : Number(row.terminal_at) };
}

async function readWork(sql: Transact, runId: string): Promise<RevisionWorkRow | undefined> {
  const row = (await sql("SELECT * FROM studio_revision_work WHERE run_id = $1", [runId])).rows[0];
  return row === undefined ? undefined : workRow(row);
}

/** The deployment whose lock guards a run's accepted work, read before the lock is taken; the gate re-reads the row under it. */
async function workDeployment(pool: PostgresPool, operation: string, runId: string): Promise<string | undefined> {
  const row = await transaction(pool, operation, async (sql) => (await sql("SELECT deployment_id FROM studio_revision_work WHERE run_id = $1", [runId])).rows[0]);
  return row === undefined ? undefined : String(row.deployment_id);
}

/**
 * The write step of a reservation, inside the caller's transaction, which holds the deployment's lock and has already checked the
 * lease and the admission generation. A run id already reserved is reported, never overwritten: the run id is the idempotency key.
 * @internal
 */
export async function insertRevisionWork(sql: Transact, work: RevisionWork): Promise<RevisionWorkReservation> {
  const { input } = work;
  const existing = (await sql("SELECT state, attempt_id FROM studio_revision_work WHERE run_id = $1", [input.runId])).rows[0];
  if (existing !== undefined) return { reserved: false, reason: "duplicate", state: existing.state as RevisionWorkState, attemptId: String(existing.attempt_id) };
  const control = (await sql("SELECT mode FROM studio_deployment_control WHERE deployment_id = $1", [input.deploymentId])).rows[0];
  if (control !== undefined && control.mode !== "running") return { reserved: false, reason: "stopped" }; // A stop one runtime wrote is read in the same transaction as the insert.
  // ON CONFLICT DO NOTHING: a reservation of the same run id by a gate of another deployment is reported as a duplicate, never a driver error.
  const inserted = (await sql(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, thread_id, request_json, revision_digest, accepted_at, state)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ${NOW_MS}, 'queued') ON CONFLICT DO NOTHING RETURNING accepted_at`,
  [input.deploymentId, input.runId, work.runtimeKey, input.admittedGeneration, input.attemptId, input.threadId ?? null, work.requestJson, input.revisionDigest])).rows[0];
  if (inserted !== undefined) return { reserved: true, acceptedAt: Number(inserted.accepted_at) };
  const winner = (await sql("SELECT state, attempt_id FROM studio_revision_work WHERE run_id = $1", [input.runId])).rows[0];
  return { reserved: false, reason: "duplicate", state: winner?.state as RevisionWorkState, attemptId: String(winner?.attempt_id) };
}

/**
 * Reserves accepted work in one gate that also proves the runtime holds an unexpired lease and the current admission generation.
 * Resolves only after COMMIT: a caller sends "accepted" after this resolves, never before. Rejects with `Revision ownership lost`
 * for a stale generation or lease.
 */
export async function reserveRevisionWork(pool: PostgresPool, given: RevisionWorkInput): Promise<RevisionWorkReservation> {
  requireRevisionOverlap();
  const work = checkRevisionWork(given);
  return revisionGate(pool, "reserve revision work", work.input.deploymentId, async (sql) => {
    await assertAdmission(sql, work.input.runtime, work.input.admittedGeneration);
    return insertRevisionWork(sql, work);
  });
}

/** One run's accepted work, read under its deployment's lock so it never sees half a gate. */
export async function readRevisionWork(pool: PostgresPool, runId: string): Promise<RevisionWorkRow | undefined> {
  const id = text(runId);
  const deploymentId = await workDeployment(pool, "read revision work", id);
  if (deploymentId === undefined) return undefined;
  return revisionGate(pool, "read revision work", deploymentId, (sql) => readWork(sql, id));
}

/**
 * Reserves a thread for one attempt in one gate that also proves the runtime holds an unexpired lease and the current admission.
 * A thread already held by another attempt is reported, never taken; the same attempt is already reserved. Rejects with
 * `Revision ownership lost` for a stale lease or admission.
 */
export async function reserveThreadAdmission(pool: PostgresPool, given: ThreadAdmissionInput): Promise<ThreadAdmissionReservation> {
  requireRevisionOverlap();
  const runtime = own(given, "runtime") as RuntimeIdentity, deploymentId = text(own(given, "deploymentId")), key = runtimeKey(runtime);
  const threadId = text(own(given, "threadId")), runId = text(own(given, "runId")), attemptId = text(own(given, "attemptId"));
  if (key === null || runtime.deploymentId !== deploymentId) throw new Error("Invalid thread admission");
  return revisionGate(pool, "reserve a thread admission", deploymentId, async (sql): Promise<ThreadAdmissionReservation> => {
    const generation = (await sql("SELECT generation FROM studio_admission WHERE deployment_id = $1 AND identity = $2", [deploymentId, key])).rows[0]?.generation;
    if (typeof generation !== "number") throw new Error("Revision ownership lost");
    await assertAdmission(sql, runtime, generation);
    const holder = (await sql("SELECT run_id, attempt_id, runtime_identity FROM studio_thread_admission WHERE deployment_id = $1 AND thread_id = $2", [deploymentId, threadId])).rows[0];
    if (holder !== undefined && holder.attempt_id === attemptId) return { reserved: true };
    // Lease expiry alone never frees a thread; a revoked holder lease or a recorded death proof naming the holder does.
    if (holder !== undefined && !await holderIsDead(sql, deploymentId, String(holder.runtime_identity))) return { reserved: false, runId: String(holder.run_id), attemptId: String(holder.attempt_id) };
    if (holder !== undefined) await sql("DELETE FROM studio_thread_admission WHERE deployment_id = $1 AND thread_id = $2 AND attempt_id = $3", [deploymentId, threadId, String(holder.attempt_id)]);
    await sql("INSERT INTO studio_thread_admission (deployment_id, thread_id, run_id, attempt_id, runtime_identity) VALUES ($1, $2, $3, $4, $5)", [deploymentId, threadId, runId, attemptId, key]);
    return { reserved: true };
  });
}

/** True when the holder runtime's lease is revoked, or a recovery recorded a death proof naming it as the old runtime. */
export async function holderIsDead(sql: Transact, deploymentId: string, holderKey: string): Promise<boolean> {
  if ((await sql("SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase = 'revoked'", [holderKey])).rows[0] !== undefined) return true;
  let key: string | null;
  try { key = runtimeKey(JSON.parse(holderKey) as RuntimeIdentity); } catch { return false; }
  return key !== null && (await sql("SELECT 1 FROM studio_revision_recoveries WHERE deployment_id = $1 AND old_identity = $2", [deploymentId, key])).rows[0] !== undefined;
}

/** Releases a thread only for the attempt that holds it, inside the caller's transaction; true when it did. Another attempt's reservation is never touched. */
export async function releaseThreadAdmission(sql: Transact, deploymentId: string, threadId: string, attemptId: string): Promise<boolean> {
  return (await sql("DELETE FROM studio_thread_admission WHERE deployment_id = $1 AND thread_id = $2 AND attempt_id = $3", [text(deploymentId), text(threadId), text(attemptId)])).rowCount === 1;
}

/** Re-keys a held thread reservation from the attempt that took it to the run it started, inside the caller's transaction; true when this attempt held it. */
export async function bindThreadAdmission(sql: Transact, deploymentId: string, threadId: string, attemptId: string, runId: string): Promise<boolean> {
  const values = [text(runId), runId, text(deploymentId), text(threadId), text(attemptId)];
  return (await sql("UPDATE studio_thread_admission SET run_id = $1, attempt_id = $2 WHERE deployment_id = $3 AND thread_id = $4 AND attempt_id = $5", values)).rowCount === 1;
}

/**
 * Ends accepted work and releases its thread reservation in one gate; false (nothing changed) unless the attempt matches and the work is
 * not already ended. The caller's `runtime` must hold an active or draining unexpired lease: rejects with `Revision ownership lost` otherwise.
 */
export async function settleRevisionWork(pool: PostgresPool, runId: string, attemptId: string, state: "terminal" | "cancelled", runtime: RuntimeIdentity): Promise<boolean> {
  requireRevisionOverlap();
  const key = runtimeKey(runtime);
  if (key === null) throw new Error("Invalid revision work");
  const locked = (typeof runId === "string" ? await workDeployment(pool, "settle revision work", runId) : undefined) ?? runtime.deploymentId;
  return revisionGate(pool, "settle revision work", locked, async (sql) => {
    await assertLiveLease(sql, key);
    const row = (await sql("SELECT deployment_id, thread_id FROM studio_revision_work WHERE run_id = $1 AND attempt_id = $2 AND state NOT IN ('terminal', 'cancelled')",
      [text(runId), text(attemptId)])).rows[0];
    // Work reserved under another deployment after the read above is not under this lock: it is left to a gate that holds its own.
    if (row === undefined || String(row.deployment_id) !== locked) return false;
    await sql(`UPDATE studio_revision_work SET state = $1, terminal_at = ${NOW_MS} WHERE run_id = $2`, [state, runId]);
    if (row.thread_id !== null) await releaseThreadAdmission(sql, String(row.deployment_id), String(row.thread_id), attemptId);
    return true;
  });
}

/** Accepted work of a deployment still waiting to start (its run is queued and unowned), oldest first: what a cutover accounts for. */
export async function acceptedQueuedWork(pool: PostgresPool, deploymentId: string): Promise<RevisionWorkRow[]> {
  const id = text(deploymentId);
  // Cron and ticket work has no run row until its run exists; it is still accepted.
  return revisionGate(pool, "read accepted queued work", id, async (sql) => (await sql(`SELECT w.* FROM studio_revision_work w LEFT JOIN studio_runs r ON r.id = w.run_id
    WHERE w.deployment_id = $1 AND w.state = 'queued' AND (r.id IS NULL OR (r.status = 'queued' AND r.owner_attempt IS NULL)) ORDER BY w.accepted_at, w.run_id`, [id])).rows.map(workRow));
}

/**
 * Records a queued run as accepted work inside the caller's admission transaction, which holds the deployment's lock and also writes
 * its queue row: only its replayable request, never its execution context. @internal
 */
export async function recordQueuedRevisionWork(sql: Transact, runtime: RuntimeIdentity, revisionDigest: string, run: {
  readonly runId: string; readonly threadId: string | null; readonly request: unknown; readonly createdAt: string; readonly afterThread: boolean;
  readonly startAfter?: number | undefined; readonly durability?: string | undefined }): Promise<void> {
  const { runId, threadId } = run;
  const request: QueuedRevisionRequest = JSON.parse(JSON.stringify({ kind: "queued", request: run.request, createdAt: run.createdAt, afterThread: run.afterThread,
    ...(run.startAfter === undefined ? {} : { startAfter: run.startAfter }), ...(run.durability === undefined ? {} : { durability: run.durability }) }));
  const generation = (await sql("SELECT generation FROM studio_admission WHERE deployment_id = $1 AND identity = $2", [runtime.deploymentId, runtimeKey(runtime)])).rows[0]?.generation;
  const reservation = await insertRevisionWork(sql, checkRevisionWork({ deploymentId: runtime.deploymentId, runId, runtime, admittedGeneration: Number(generation),
    attemptId: runId, revisionDigest, request, ...(threadId === null ? {} : { threadId }) }));
  if (!reservation.reserved) {
    // The deployment_stopped refusal, as any new work gets.
    if (reservation.reason === "stopped") throw new StudioProtocolError("deployment_stopped", "This deployment is stopped; new work is refused until it is resumed", 503);
    throw new Error("Revision ownership lost");
  }
}

/** Ends a queued run's accepted work inside the caller's transaction that ends the run. @internal */
export async function endQueuedRevisionWork(sql: Transact, runId: string, state: "terminal" | "cancelled"): Promise<void> {
  await sql(`UPDATE studio_revision_work SET state = $1, terminal_at = ${NOW_MS} WHERE run_id = $2 AND state = 'queued'`, [state, runId]);
}

/**
 * Old-code reconstruction, in one gate that proves `runtime` holds a live lease: takes over the deployment's queued accepted work that
 * the same code (`revisionDigest`) accepted and whose owner's lease has ended, revoking that lease. Only the owner moves; digest,
 * generation, accepted time and request stay. Other code's work is never taken. The adopted runs' queuedBy (`queuedBy` with
 * `runtime`) lives in the run policies, which this store does not hold: the caller writes it for every returned run.
 */
export async function adoptRevisionQueue(pool: PostgresPool, runtime: RuntimeIdentity, revisionDigest: string,
  queuedBy: { readonly pid: number; readonly server: string }): Promise<Array<{ readonly runId: string; readonly request: QueuedRevisionRequest }>> {
  void queuedBy;
  requireRevisionOverlap();
  const key = runtimeKey(runtime);
  if (key === null) throw new Error("Revision ownership lost");
  return revisionGate(pool, "adopt the revision queue", runtime.deploymentId, async (sql) => {
    await assertLiveLease(sql, key);
    const rows = (await sql(`SELECT w.run_id, w.runtime_identity, w.request_json FROM studio_revision_work w JOIN studio_runs r ON r.id = w.run_id
      WHERE w.deployment_id = $1 AND w.revision_digest = $2 AND w.state = 'queued' AND r.status = 'queued' AND r.owner_attempt IS NULL AND w.runtime_identity <> $3
      AND NOT EXISTS (SELECT 1 FROM studio_runtime_leases l WHERE l.identity = w.runtime_identity AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW_MS})
      ORDER BY w.accepted_at, w.run_id`, [runtime.deploymentId, text(revisionDigest), key])).rows;
    const adopted: Array<{ readonly runId: string; readonly request: QueuedRevisionRequest }> = [];
    for (const row of rows) {
      const request = JSON.parse(String(row.request_json)) as unknown;
      // Only work without a kind (or a null one) or of kind "queued" is a queued run, as json_extract(request_json, '$.kind') reads it. Read here,
      // not in SQL: Postgres JSON refuses a request holding a NUL or a lone surrogate, which the text column stores.
      const kind = typeof request === "object" && request !== null && !Array.isArray(request) ? own(request, "kind") : undefined;
      if (kind !== undefined && kind !== null && kind !== "queued") continue;
      await sql("UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining')", [String(row.runtime_identity)]);
      await sql("UPDATE studio_revision_work SET runtime_identity = $1 WHERE run_id = $2", [key, String(row.run_id)]);
      adopted.push({ runId: String(row.run_id), request: request as QueuedRevisionRequest });
    }
    return adopted;
  });
}
