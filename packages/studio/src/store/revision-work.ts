import { RevisionOwnership, runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";
import { assertDeploymentRunning } from "./revision-control.js";
import { readRevisionRecovery } from "./revision-recovery.js";
import { changes, sqliteTransaction, type SqliteConnection } from "./sqlite.js";

// The durable record of accepted work, and the one atomic step that reserves it. Nothing here is
// reached unless revision overlap is on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); creating the table alone changes no behavior.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";
const MAX_REQUEST_BYTES = 1_048_576;

const OVERLAP_ENV = "OMEGA_DEPLOY_REVISION_OVERLAP";
/**
 * The revision digest accepted work records when the server that accepted it runs with no revision digest (a run store URL's
 * managed queue always records its work: there the work row names the queued run's owner). Never a `sha256:` digest, so no code
 * adopts such work; its own runtime runs and drains it, and once that runtime's lease has ended the orphan sweep cancels it.
 */
export const UNRECORDED_REVISION_DIGEST = "unrecorded";

let unrecognised: string | undefined;
/**
 * On by default. The value is read trimmed and case-insensitively: unset, `1`, `true`, `on` and `yes` are on; `0`, `false`, `off` and `no` are off; any other
 * value is off, with one value-free log line (the variable's name, never its value). Every overlap primitive refuses while it is off.
 */
export function revisionOverlapEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = Object.hasOwn(env, OVERLAP_ENV) ? env[OVERLAP_ENV] : undefined;
  if (raw === undefined) return true;
  const value = raw.trim().toLowerCase();
  if (value === "1" || value === "true" || value === "on" || value === "yes") return true;
  if (value === "0" || value === "false" || value === "off" || value === "no") return false;
  if (unrecognised !== raw) { unrecognised = raw; process.stderr.write(`omega serve: ${OVERLAP_ENV} is not an on or off value; revision overlap stays off\n`); }
  return false;
}
/** @internal Throws unless the overlap flag is on. */
export function requireRevisionOverlap(): void {
  if (!revisionOverlapEnabled()) throw new Error("Revision overlap is not enabled");
}

export function setupRevisionWork(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_revision_work (deployment_id TEXT NOT NULL, run_id TEXT PRIMARY KEY, runtime_identity TEXT NOT NULL,
    admitted_generation INTEGER NOT NULL, attempt_id TEXT NOT NULL, thread_id TEXT, request_json TEXT NOT NULL, revision_digest TEXT NOT NULL,
    accepted_at INTEGER NOT NULL, state TEXT NOT NULL CHECK (state IN ('queued','starting','running','resumable','terminal','cancelled')), terminal_at INTEGER);
    CREATE INDEX IF NOT EXISTS studio_revision_work_state ON studio_revision_work (deployment_id, state);
    CREATE TABLE IF NOT EXISTS studio_thread_admission (deployment_id TEXT NOT NULL, thread_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    runtime_identity TEXT NOT NULL, PRIMARY KEY (deployment_id, thread_id));`);
}

/** Replayable accepted work: a validated request, never a closure or ambient credentials. */
export interface RevisionWorkInput {
  readonly deploymentId: string;
  readonly runId: string;
  readonly runtime: RuntimeIdentity;
  readonly admittedGeneration: number;
  readonly attemptId: string;
  readonly threadId?: string;
  readonly request: unknown;
  readonly revisionDigest: string;
}
/** An input already validated by {@link checkRevisionWork}. */
export interface RevisionWork { readonly input: RevisionWorkInput; readonly runtimeKey: string; readonly requestJson: string }
export type RevisionWorkState = "queued" | "starting" | "running" | "resumable" | "terminal" | "cancelled";
export type RevisionWorkReservation =
  | { readonly reserved: true; readonly acceptedAt: number }
  | { readonly reserved: false; readonly reason: "duplicate"; readonly state: RevisionWorkState; readonly attemptId: string }
  | { readonly reserved: false; readonly reason: "stopped" };
export interface RevisionWorkRow {
  readonly deploymentId: string; readonly runId: string; readonly runtimeIdentity: string; readonly admittedGeneration: number; readonly attemptId: string;
  readonly threadId: string | null; readonly revisionDigest: string; readonly acceptedAt: number; readonly state: RevisionWorkState; readonly terminalAt: number | null;
}

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
function text(value: unknown): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid revision work");
  return value;
}
/** Strict JSON: plain objects, arrays, finite numbers, strings, booleans, null. Closures, accessors, cycles and exotic objects throw. */
function json(value: unknown, seen: Set<object>, depth: number): void {
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (typeof value !== "object" || depth > 64 || seen.has(value)) throw new Error("Invalid revision work request");
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) throw new Error("Invalid revision work request");
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
    if (typeof key !== "string" || !Object.hasOwn(descriptor, "value")) throw new Error("Invalid revision work request");
    if (key !== "length" || !Array.isArray(value)) json(descriptor.value, seen, depth + 1);
  }
  seen.delete(value);
}
/** Validates before any transaction opens, so a refused input never costs a write lock. */
export function checkRevisionWork(given: RevisionWorkInput): RevisionWork {
  const runtime = own(given, "runtime") as RuntimeIdentity, generation = own(given, "admittedGeneration"), thread = own(given, "threadId");
  const key = runtimeKey(runtime);
  const input: RevisionWorkInput = { deploymentId: text(own(given, "deploymentId")), runId: text(own(given, "runId")), runtime, attemptId: text(own(given, "attemptId")),
    revisionDigest: text(own(given, "revisionDigest")), admittedGeneration: generation as number, request: own(given, "request"),
    ...(thread === undefined ? {} : { threadId: text(thread) }) };
  if (key === null || runtime.deploymentId !== input.deploymentId || typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1) throw new Error("Invalid revision work");
  json(input.request, new Set(), 0);
  const requestJson = JSON.stringify(input.request);
  if (Buffer.byteLength(requestJson, "utf8") > MAX_REQUEST_BYTES) throw new Error("Invalid revision work request");
  return { input, runtimeKey: key, requestJson };
}

/**
 * The write step of a reservation; the caller holds the IMMEDIATE transaction that has already checked the lease and the
 * admission generation. A run id already reserved is reported, never overwritten: the run id is the idempotency key.
 * @internal
 */
export function insertRevisionWork(db: SqliteConnection, work: RevisionWork): RevisionWorkReservation {
  const { input } = work;
  const existing = db.prepare("SELECT state, attempt_id FROM studio_revision_work WHERE run_id = ?").get(input.runId);
  if (existing !== undefined) return { reserved: false, reason: "duplicate", state: existing.state as RevisionWorkState, attemptId: String(existing.attempt_id) };
  const control = db.prepare("SELECT mode FROM studio_deployment_control WHERE deployment_id = ?").get(input.deploymentId);
  if (control !== undefined && control.mode !== "running") return { reserved: false, reason: "stopped" }; // A stop one runtime wrote is read in the same transaction as the insert.
  db.prepare(`INSERT INTO studio_revision_work (deployment_id, run_id, runtime_identity, admitted_generation, attempt_id, thread_id, request_json, revision_digest, accepted_at, state)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${NOW}, 'queued')`).run(input.deploymentId, input.runId, work.runtimeKey, input.admittedGeneration, input.attemptId, input.threadId ?? null, work.requestJson, input.revisionDigest);
  return { reserved: true, acceptedAt: Number(db.prepare("SELECT accepted_at FROM studio_revision_work WHERE run_id = ?").get(input.runId)?.accepted_at) };
}

/**
 * Reserves accepted work in one IMMEDIATE transaction that also proves the runtime holds an unexpired lease and the
 * current admission generation. Returns only after COMMIT: a caller sends "accepted" after this returns, never before.
 * Synchronous on purpose. Throws `Revision ownership lost` for a stale generation or lease.
 */
export function reserveRevisionWork(db: SqliteConnection, given: RevisionWorkInput): RevisionWorkReservation {
  requireRevisionOverlap();
  const work = checkRevisionWork(given);
  return new RevisionOwnership(db).withAdmission(work.input.runtime, work.input.admittedGeneration, () => insertRevisionWork(db, work));
}

export function readRevisionWork(db: Pick<SqliteConnection, "prepare">, runId: string): RevisionWorkRow | undefined {
  const row = db.prepare("SELECT * FROM studio_revision_work WHERE run_id = ?").get(text(runId));
  if (row === undefined) return undefined;
  return { deploymentId: String(row.deployment_id), runId: String(row.run_id), runtimeIdentity: String(row.runtime_identity), admittedGeneration: Number(row.admitted_generation),
    attemptId: String(row.attempt_id), threadId: row.thread_id === null ? null : String(row.thread_id), revisionDigest: String(row.revision_digest),
    acceptedAt: Number(row.accepted_at), state: row.state as RevisionWorkState, terminalAt: row.terminal_at === null ? null : Number(row.terminal_at) };
}

/** One thread's durable reservation: held by exactly one attempt of one runtime at a time. */
export interface ThreadAdmissionInput {
  readonly deploymentId: string; readonly threadId: string; readonly runId: string; readonly attemptId: string; readonly runtime: RuntimeIdentity;
}
export type ThreadAdmissionReservation = { readonly reserved: true } | { readonly reserved: false; readonly runId: string; readonly attemptId: string };

/**
 * Reserves a thread for one attempt in one IMMEDIATE transaction that also proves the runtime holds an unexpired lease and the
 * current admission. A thread already held by another attempt is reported, never taken; the same attempt is already reserved.
 * Synchronous on purpose. Throws `Revision ownership lost` for a stale lease or admission.
 */
export function reserveThreadAdmission(db: SqliteConnection, given: ThreadAdmissionInput): ThreadAdmissionReservation {
  requireRevisionOverlap();
  const runtime = own(given, "runtime") as RuntimeIdentity, deploymentId = text(own(given, "deploymentId")), key = runtimeKey(runtime);
  const threadId = text(own(given, "threadId")), runId = text(own(given, "runId")), attemptId = text(own(given, "attemptId"));
  if (key === null || runtime.deploymentId !== deploymentId) throw new Error("Invalid thread admission");
  return new RevisionOwnership(db).withCurrentAdmission(runtime, () => {
    const holder = db.prepare("SELECT run_id, attempt_id, runtime_identity FROM studio_thread_admission WHERE deployment_id = ? AND thread_id = ?").get(deploymentId, threadId);
    if (holder !== undefined && holder.attempt_id === attemptId) return { reserved: true };
    // Lease expiry alone never frees a thread; a revoked holder lease or a recorded death proof naming the holder does.
    if (holder !== undefined && !holderIsDead(db, deploymentId, String(holder.runtime_identity))) return { reserved: false, runId: String(holder.run_id), attemptId: String(holder.attempt_id) };
    if (holder !== undefined) db.prepare("DELETE FROM studio_thread_admission WHERE deployment_id = ? AND thread_id = ? AND attempt_id = ?").run(deploymentId, threadId, String(holder.attempt_id));
    db.prepare("INSERT INTO studio_thread_admission VALUES (?, ?, ?, ?, ?)").run(deploymentId, threadId, runId, attemptId, key);
    return { reserved: true };
  });
}

/** True when the holder runtime's lease is revoked, or slice 25 recorded a death proof naming it as the old runtime. */
function holderIsDead(db: SqliteConnection, deploymentId: string, holderKey: string): boolean {
  if (db.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase = 'revoked'").get(holderKey) !== undefined) return true;
  try { return readRevisionRecovery(db, deploymentId, JSON.parse(holderKey) as RuntimeIdentity) !== undefined; } catch { return false; }
}

/** Releases a thread only for the attempt that holds it; true when it did. Another attempt's reservation is never touched. */
export function releaseThreadAdmission(db: SqliteConnection, deploymentId: string, threadId: string, attemptId: string): boolean {
  return changes(db.prepare("DELETE FROM studio_thread_admission WHERE deployment_id = ? AND thread_id = ? AND attempt_id = ?").run(text(deploymentId), text(threadId), text(attemptId))) === 1;
}

/** Re-keys a held thread reservation from the attempt that took it to the run it started; true when this attempt held it. */
export function bindThreadAdmission(db: SqliteConnection, deploymentId: string, threadId: string, attemptId: string, runId: string): boolean {
  return changes(db.prepare("UPDATE studio_thread_admission SET run_id = ?, attempt_id = ? WHERE deployment_id = ? AND thread_id = ? AND attempt_id = ?")
    .run(text(runId), runId, text(deploymentId), text(threadId), text(attemptId))) === 1;
}

/**
 * Ends accepted work and releases its thread reservation in one transaction; false (nothing changed) unless the attempt matches and the work is
 * not already ended. The caller's `runtime` must hold an active or draining unexpired lease: throws `Revision ownership lost` otherwise.
 */
export function settleRevisionWork(db: SqliteConnection, runId: string, attemptId: string, state: "terminal" | "cancelled", runtime: RuntimeIdentity): boolean {
  requireRevisionOverlap();
  const key = runtimeKey(runtime);
  if (key === null) throw new Error("Invalid revision work");
  return sqliteTransaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key)) throw new Error("Revision ownership lost");
    const row = db.prepare("SELECT deployment_id, thread_id FROM studio_revision_work WHERE run_id = ? AND attempt_id = ? AND state NOT IN ('terminal', 'cancelled')").get(text(runId), text(attemptId));
    if (row === undefined) return false;
    db.prepare(`UPDATE studio_revision_work SET state = ?, terminal_at = ${NOW} WHERE run_id = ?`).run(state, runId);
    if (row.thread_id !== null) releaseThreadAdmission(db, String(row.deployment_id), String(row.thread_id), attemptId);
    return true;
  });
}

/** The replayable part of an accepted queued run (runs/schedule.ts); its execution context is rebuilt by the code that runs it. */
export interface QueuedRevisionRequest {
  /** Work without a kind is a queued run; only that is adopted as one. */
  readonly kind?: "queued";
  readonly request: unknown; readonly createdAt: string; readonly afterThread: boolean; readonly startAfter?: number; readonly durability?: string;
}

/** Accepted work of a deployment still waiting to start (its run is queued and unowned), oldest first: what a cutover accounts for. */
export function acceptedQueuedWork(db: Pick<SqliteConnection, "prepare">, deploymentId: string): RevisionWorkRow[] {
  // Cron and ticket work has no run row until its run exists; it is still accepted.
  return db.prepare(`SELECT w.run_id FROM studio_revision_work w LEFT JOIN studio_runs r ON r.id = w.run_id WHERE w.deployment_id = ? AND w.state = 'queued'
    AND (r.id IS NULL OR (r.status = 'queued' AND r.owner_attempt IS NULL)) ORDER BY w.accepted_at, w.run_id`).all(text(deploymentId)).map((row) => readRevisionWork(db, String(row.run_id))!);
}

/**
 * Records a queued run as accepted work inside the caller's admission transaction, which also writes its queue row: only its
 * replayable request, never its execution context. @internal
 */
export function recordQueuedRevisionWork(db: SqliteConnection, runtime: RuntimeIdentity, revisionDigest: string, run: {
  readonly runId: string; readonly threadId: string | null; readonly request: unknown; readonly createdAt: string; readonly afterThread: boolean;
  readonly startAfter?: number | undefined; readonly durability?: string | undefined }): void {
  const { runId, threadId } = run;
  const request: QueuedRevisionRequest = JSON.parse(JSON.stringify({ kind: "queued", request: run.request, createdAt: run.createdAt, afterThread: run.afterThread,
    ...(run.startAfter === undefined ? {} : { startAfter: run.startAfter }), ...(run.durability === undefined ? {} : { durability: run.durability }) }));
  const generation = db.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ? AND identity = ?").get(runtime.deploymentId, runtimeKey(runtime))?.generation;
  const reservation = insertRevisionWork(db, checkRevisionWork({ deploymentId: runtime.deploymentId, runId, runtime, admittedGeneration: Number(generation),
    attemptId: runId, revisionDigest, request, ...(threadId === null ? {} : { threadId }) }));
  if (!reservation.reserved) {
    if (reservation.reason === "stopped") assertDeploymentRunning(db, runtime.deploymentId); // The deployment_stopped refusal, as any new work gets.
    throw new Error("Revision ownership lost");
  }
}

/** Ends a queued run's accepted work inside the caller's transaction that ends the run. @internal */
export function endQueuedRevisionWork(db: SqliteConnection, runId: string, state: "terminal" | "cancelled"): void {
  db.prepare(`UPDATE studio_revision_work SET state = ?, terminal_at = ${NOW} WHERE run_id = ? AND state = 'queued'`).run(state, runId);
}

/**
 * Old-code reconstruction, in one IMMEDIATE transaction that proves `runtime` holds a live lease: takes over the deployment's queued
 * accepted work that the same code (`revisionDigest`) accepted and whose owner's lease has ended, revoking that lease. Only the owner
 * moves (the work row and its run's queuedBy); digest, generation, accepted time and request stay. Other code's work is never taken.
 */
export function adoptRevisionQueue(db: SqliteConnection, runtime: RuntimeIdentity, revisionDigest: string,
  queuedBy: { readonly pid: number; readonly server: string }): Array<{ readonly runId: string; readonly request: QueuedRevisionRequest }> {
  requireRevisionOverlap();
  const key = runtimeKey(runtime);
  return sqliteTransaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key)) throw new Error("Revision ownership lost");
    const rows = db.prepare(`SELECT w.run_id, w.runtime_identity, w.request_json FROM studio_revision_work w JOIN studio_runs r ON r.id = w.run_id
      WHERE w.deployment_id = ? AND w.revision_digest = ? AND w.state = 'queued' AND r.status = 'queued' AND r.owner_attempt IS NULL AND w.runtime_identity <> ?
      AND COALESCE(json_extract(w.request_json, '$.kind'), 'queued') = 'queued'
      AND NOT EXISTS (SELECT 1 FROM studio_runtime_leases l WHERE l.identity = w.runtime_identity AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW})
      ORDER BY w.accepted_at, w.run_id`).all(runtime.deploymentId, text(revisionDigest), key);
    return rows.map((row) => {
      db.prepare(`UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = ? AND phase IN ('prepared', 'active', 'draining')`).run(String(row.runtime_identity));
      db.prepare("UPDATE studio_revision_work SET runtime_identity = ? WHERE run_id = ?").run(key, String(row.run_id));
      db.prepare("UPDATE studio_run_policies SET policy_json = json_set(policy_json, '$.queuedBy', json(?)) WHERE run_id = ?")
        .run(JSON.stringify({ pid: queuedBy.pid, server: queuedBy.server, runtime }), String(row.run_id));
      return { runId: String(row.run_id), request: JSON.parse(String(row.request_json)) as QueuedRevisionRequest };
    });
  });
}
