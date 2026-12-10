import { StudioProtocolError } from "@omega/studio-protocol";
import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";
import { requireRevisionOverlap } from "./revision-work.js";
import { changes, sqliteTransaction, type SqliteConnection } from "./sqlite.js";

// Stop/control state shared through the one SQLite file, so a stop one runtime writes is the next thing a peer
// reads before it admits work. Every write is with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off) and one IMMEDIATE transaction.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export function setupRevisionControl(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_deployment_control (deployment_id TEXT PRIMARY KEY, version INTEGER NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('running','stopped','emergency')), actor TEXT NOT NULL, reason TEXT, changed_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_deployment_control_writes (deployment_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    version INTEGER NOT NULL, PRIMARY KEY (deployment_id, operation_id));
    CREATE TABLE IF NOT EXISTS studio_stop_cancellations (deployment_id TEXT NOT NULL, run_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
    receipt_id TEXT NOT NULL UNIQUE, state TEXT NOT NULL CHECK (state IN ('pending','settled')), PRIMARY KEY (deployment_id, run_id, attempt_id));`);
}

export type DeploymentControlMode = "running" | "stopped" | "emergency";
export interface DeploymentControl { readonly version: number; readonly mode: DeploymentControlMode; readonly actor: string; readonly reason: string | null; readonly changedAt: number }
export interface DeploymentControlWrite {
  readonly deploymentId: string; readonly runtime: RuntimeIdentity; readonly expectedVersion: number;
  readonly mode: DeploymentControlMode; readonly actor: string; readonly reason?: string;
  /** A unique operation identifier whose committed version is recorded with the control write. */
  readonly operationId?: string;
}
export type DeploymentControlResult = { readonly written: true; readonly version: number } | { readonly written: false; readonly reason: "version"; readonly version: number };
export interface StopCancellationKey { readonly deploymentId: string; readonly runId: string; readonly attemptId: string; readonly runtime: RuntimeIdentity }
export interface StopCancellationEnrollment extends StopCancellationKey { readonly receiptId: string }

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
function id(value: unknown, max = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Invalid deployment control");
  return value;
}
const optionalReason = (value: unknown): string | null => (value === undefined ? null : (typeof value === "string" && value.length <= 280 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) ? value : id(0)));
/** Inside the caller's transaction: the runtime must hold an unexpired active or draining lease of this deployment. */
function assertLeased(db: Pick<SqliteConnection, "prepare">, runtime: unknown, deploymentId: string): void {
  let key: string | null; try { key = runtimeKey(runtime as RuntimeIdentity); } catch { key = null; }
  if (key === null || !db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND deployment_id = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key, deploymentId)) throw new Error("Revision ownership lost");
}
function versionOf(db: Pick<SqliteConnection, "prepare">, deploymentId: string): number {
  return Number(db.prepare("SELECT version FROM studio_deployment_control WHERE deployment_id = ?").get(deploymentId)?.version ?? 0);
}

/** The deployment's control row; undefined means never written, which is running at version 0. */
export function readDeploymentControl(db: Pick<SqliteConnection, "prepare">, deploymentId: string): DeploymentControl | undefined {
  const row = db.prepare("SELECT version, mode, actor, reason, changed_at FROM studio_deployment_control WHERE deployment_id = ?").get(id(deploymentId));
  if (row === undefined) return undefined;
  const reason = own(row, "reason");
  return { version: Number(own(row, "version")), mode: own(row, "mode") as DeploymentControlMode, actor: String(own(row, "actor")), reason: reason === null ? null : String(reason), changedAt: Number(own(row, "changed_at")) };
}

/** The version committed by this operation, independent of later writes to the control row. */
export function readDeploymentControlWrite(db: Pick<SqliteConnection, "prepare">, deploymentId: string, operationId: string): number | undefined {
  const row = db.prepare("SELECT version FROM studio_deployment_control_writes WHERE deployment_id = ? AND operation_id = ?").get(id(deploymentId), id(operationId));
  return row === undefined ? undefined : Number(row.version);
}

/** Throws the error a stopped deployment gives for new work. Synchronous, so a caller can use it inside its own admission. */
export function assertDeploymentRunning(db: Pick<SqliteConnection, "prepare">, deploymentId: string): void {
  if ((readDeploymentControl(db, deploymentId)?.mode ?? "running") !== "running") {
    throw new StudioProtocolError("deployment_stopped", "This deployment is stopped; new work is refused until it is resumed", 503);
  }
}

/**
 * Compare-and-set of the deployment's mode. `expectedVersion` is 0 for a deployment never written; the version only ever
 * rises by one. The writer must hold an unexpired active or draining lease for this deployment. A stale version writes
 * nothing and reports the current one.
 */
export function writeDeploymentControl(db: SqliteConnection, given: DeploymentControlWrite): DeploymentControlResult {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), runtime = own(given, "runtime") as RuntimeIdentity, expected = own(given, "expectedVersion");
  const mode = own(given, "mode"), actor = id(own(given, "actor"), 205), reason = optionalReason(own(given, "reason")), key = runtimeKey(runtime);
  if (key === null || typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0 || (mode !== "running" && mode !== "stopped" && mode !== "emergency") || runtime.deploymentId !== deploymentId) {
    throw new Error("Invalid deployment control");
  }
  const rawOperationId = own(given, "operationId"), operationId = rawOperationId === undefined ? undefined : id(rawOperationId);
  return sqliteTransaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key)) throw new Error("Revision ownership lost");
    const current = versionOf(db, deploymentId);
    if (current !== expected) return { written: false, reason: "version", version: current } as const;
    db.prepare(`INSERT INTO studio_deployment_control (deployment_id, version, mode, actor, reason, changed_at) VALUES (?, 1, ?, ?, ?, ${NOW})
      ON CONFLICT (deployment_id) DO UPDATE SET version = version + 1, mode = excluded.mode, actor = excluded.actor, reason = excluded.reason, changed_at = excluded.changed_at`).run(deploymentId, mode, actor, reason);
    if (operationId !== undefined) {
      db.prepare("INSERT INTO studio_deployment_control_writes (deployment_id, operation_id, version) VALUES (?, ?, ?)").run(deploymentId, operationId, current + 1);
    }
    return { written: true, version: current + 1 } as const;
  });
}

/** Records one pending cancellation obligation for an attempt; an attempt already enrolled keeps its receipt. */
export function enrollStopCancellation(db: SqliteConnection, given: StopCancellationEnrollment): { readonly enrolled: boolean; readonly receiptId: string; readonly state: "pending" | "settled" } {
  requireRevisionOverlap();
  const key = [id(own(given, "deploymentId")), id(own(given, "runId")), id(own(given, "attemptId"))] as const, receiptId = id(own(given, "receiptId"));
  return sqliteTransaction(db, () => {
    assertLeased(db, own(given, "runtime"), key[0]);
    const row = db.prepare("SELECT receipt_id, state FROM studio_stop_cancellations WHERE deployment_id = ? AND run_id = ? AND attempt_id = ?").get(...key);
    if (row !== undefined) return { enrolled: false, receiptId: String(row.receipt_id), state: row.state as "pending" | "settled" };
    db.prepare("INSERT INTO studio_stop_cancellations VALUES (?, ?, ?, ?, 'pending')").run(...key, receiptId);
    return { enrolled: true, receiptId, state: "pending" as const };
  });
}

/** Settles a pending obligation exactly once; false when it was already settled or never enrolled. */
export function settleStopCancellation(db: SqliteConnection, given: StopCancellationKey): boolean {
  requireRevisionOverlap();
  const key = [id(own(given, "deploymentId")), id(own(given, "runId")), id(own(given, "attemptId"))] as const;
  return sqliteTransaction(db, () => {
    assertLeased(db, own(given, "runtime"), key[0]);
    return changes(db.prepare("UPDATE studio_stop_cancellations SET state = 'settled' WHERE deployment_id = ? AND run_id = ? AND attempt_id = ? AND state = 'pending'").run(...key)) === 1;
  });
}

export function pendingStopCancellations(db: Pick<SqliteConnection, "prepare">, deploymentId: string): readonly (Omit<StopCancellationKey, "runtime"> & { readonly receiptId: string })[] {
  return db.prepare("SELECT run_id, attempt_id, receipt_id FROM studio_stop_cancellations WHERE deployment_id = ? AND state = 'pending' ORDER BY rowid").all(id(deploymentId))
    .map((row) => ({ deploymentId, runId: String(row.run_id), attemptId: String(row.attempt_id), receiptId: String(row.receipt_id) }));
}

/**
 * Carries a legacy persisted stop into shared storage as version 1. Only a deployment with no control row and no accepted
 * revision work imports: after that the shared row is the authority and the JSON file is never read again. A running legacy
 * deployment (null) imports nothing.
 */
export function importLegacyStop(db: SqliteConnection, given: { readonly deploymentId: string; readonly runtime: RuntimeIdentity; readonly legacy: { readonly by: string; readonly reason?: string; readonly at: string } | null }):
  { readonly imported: boolean; readonly version: number } {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), legacy = own(given, "legacy") as { by: string; reason?: string; at: string } | null;
  if (legacy === null) return sqliteTransaction(db, () => { assertLeased(db, own(given, "runtime"), deploymentId); return { imported: false, version: versionOf(db, deploymentId) }; });
  const by = id(own(legacy, "by"), 205), reason = optionalReason(own(legacy, "reason")), at = own(legacy, "at");
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) throw new Error("Invalid deployment control");
  return sqliteTransaction(db, () => {
    assertLeased(db, own(given, "runtime"), deploymentId);
    const current = versionOf(db, deploymentId);
    if (current > 0) return { imported: false, version: current };
    if (db.prepare("SELECT 1 FROM studio_revision_work WHERE deployment_id = ?").get(deploymentId) !== undefined) throw new Error("Revision overlap already eligible");
    db.prepare("INSERT INTO studio_deployment_control VALUES (?, 1, 'stopped', ?, ?, ?)").run(deploymentId, by, reason, Date.parse(at));
    return { imported: true, version: 1 };
  });
}
