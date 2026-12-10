// Deployment stop control on the Postgres run store: the SQLite store's studio_deployment_control and
// its write evidence and studio_stop_cancellations rows (store/revision-control.ts), function for function, in the store's own schema. Every
// call is one transaction that holds the deployment's revision lock (postgres-revision-lock.ts) before its first read,
// so a stop one runtime writes is the next thing a peer reads before it admits work. Results and error messages are the
// SQLite store's.

import { StudioProtocolError } from "@omega/studio-protocol";
import type { DeploymentControl, DeploymentControlMode, DeploymentControlResult, DeploymentControlWrite, StopCancellationEnrollment, StopCancellationKey } from "../store/revision-control.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { requireRevisionOverlap } from "../store/revision-work.js";
import { NOW_MS, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
function id(value: unknown, max = 256): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) throw new Error("Invalid deployment control");
  return value;
}
const optionalReason = (value: unknown): string | null => (value === undefined ? null : (typeof value === "string" && value.length <= 280 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value) ? value : id(0)));
/** Inside the gate: the runtime must hold an unexpired active or draining lease of this deployment. */
async function assertLeased(sql: Transact, runtime: unknown, deploymentId: string): Promise<void> {
  let key: string | null; try { key = runtimeKey(runtime as RuntimeIdentity); } catch { key = null; }
  if (key === null || (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND deployment_id = $2 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`,
    [key, deploymentId])).rows[0] === undefined) throw new Error("Revision ownership lost");
}
async function versionOf(sql: Transact, deploymentId: string): Promise<number> {
  return Number((await sql("SELECT version FROM studio_deployment_control WHERE deployment_id = $1", [deploymentId])).rows[0]?.version ?? 0);
}
async function controlRow(sql: Transact, deploymentId: string): Promise<DeploymentControl | undefined> {
  const row = (await sql("SELECT version, mode, actor, reason, changed_at FROM studio_deployment_control WHERE deployment_id = $1", [deploymentId])).rows[0];
  if (row === undefined) return undefined;
  const reason = own(row, "reason");
  return { version: Number(own(row, "version")), mode: own(row, "mode") as DeploymentControlMode, actor: String(own(row, "actor")), reason: reason === null ? null : String(reason), changedAt: Number(own(row, "changed_at")) };
}

/** The deployment's control row inside a transaction the caller holds (and whose revision lock it took); undefined means never written. */
export function readDeploymentControlInTransaction(sql: Transact, deploymentId: string): Promise<DeploymentControl | undefined> {
  return controlRow(sql, id(deploymentId));
}

/** Throws the error a stopped deployment gives for new work, inside a transaction the caller holds (and whose revision lock it took). */
export async function assertDeploymentRunningInTransaction(sql: Transact, deploymentId: string): Promise<void> {
  if (((await readDeploymentControlInTransaction(sql, deploymentId))?.mode ?? "running") !== "running") {
    throw new StudioProtocolError("deployment_stopped", "This deployment is stopped; new work is refused until it is resumed", 503);
  }
}

/** The deployment's control row; undefined means never written, which is running at version 0. */
export async function readDeploymentControl(pool: PostgresPool, deploymentId: string): Promise<DeploymentControl | undefined> {
  const deployment = id(deploymentId);
  return revisionGate(pool, "read a deployment's control", deployment, (sql) => controlRow(sql, deployment));
}

/** The version committed by this operation, independent of later writes to the control row. */
export async function readDeploymentControlWrite(pool: PostgresPool, deploymentId: string, operationId: string): Promise<number | undefined> {
  const deployment = id(deploymentId), operation = id(operationId);
  return revisionGate(pool, "read a deployment's control write", deployment, async (sql) => {
    const row = (await sql("SELECT version FROM studio_deployment_control_writes WHERE deployment_id = $1 AND operation_id = $2", [deployment, operation])).rows[0];
    return row === undefined ? undefined : Number(row.version);
  });
}

/** Throws the error a stopped deployment gives for new work. */
export async function assertDeploymentRunning(pool: PostgresPool, deploymentId: string): Promise<void> {
  const deployment = id(deploymentId);
  return revisionGate(pool, "read a deployment's control", deployment, (sql) => assertDeploymentRunningInTransaction(sql, deployment));
}

/**
 * Compare-and-set of the deployment's mode. `expectedVersion` is 0 for a deployment never written; the version only ever
 * rises by one. The writer must hold an unexpired active or draining lease. A stale version writes nothing and reports the
 * current one.
 */
export async function writeDeploymentControl(pool: PostgresPool, given: DeploymentControlWrite): Promise<DeploymentControlResult> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), runtime = own(given, "runtime") as RuntimeIdentity, expected = own(given, "expectedVersion");
  const mode = own(given, "mode"), actor = id(own(given, "actor"), 205), reason = optionalReason(own(given, "reason")), key = runtimeKey(runtime);
  if (key === null || typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0 || (mode !== "running" && mode !== "stopped" && mode !== "emergency") || runtime.deploymentId !== deploymentId) {
    throw new Error("Invalid deployment control");
  }
  const rawOperationId = own(given, "operationId"), operationId = rawOperationId === undefined ? undefined : id(rawOperationId);
  return revisionGate(pool, "write a deployment's control", deploymentId, async (sql): Promise<DeploymentControlResult> => {
    if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`, [key])).rows[0] === undefined) {
      throw new Error("Revision ownership lost");
    }
    const current = await versionOf(sql, deploymentId);
    if (current !== expected) return { written: false, reason: "version", version: current };
    await sql(`INSERT INTO studio_deployment_control (deployment_id, version, mode, actor, reason, changed_at) VALUES ($1, 1, $2, $3, $4, ${NOW_MS})
      ON CONFLICT (deployment_id) DO UPDATE SET version = studio_deployment_control.version + 1, mode = excluded.mode, actor = excluded.actor, reason = excluded.reason,
      changed_at = excluded.changed_at`, [deploymentId, mode, actor, reason]);
    if (operationId !== undefined) {
      await sql("INSERT INTO studio_deployment_control_writes (deployment_id, operation_id, version) VALUES ($1, $2, $3)", [deploymentId, operationId, current + 1]);
    }
    return { written: true, version: current + 1 };
  });
}

/** Records one pending cancellation obligation for an attempt; an attempt already enrolled keeps its receipt. */
export async function enrollStopCancellation(pool: PostgresPool, given: StopCancellationEnrollment): Promise<{ readonly enrolled: boolean; readonly receiptId: string; readonly state: "pending" | "settled" }> {
  requireRevisionOverlap();
  const key = [id(own(given, "deploymentId")), id(own(given, "runId")), id(own(given, "attemptId"))] as const, receiptId = id(own(given, "receiptId"));
  return revisionGate(pool, "enroll a stop cancellation", key[0], async (sql) => {
    await assertLeased(sql, own(given, "runtime"), key[0]);
    const row = (await sql("SELECT receipt_id, state FROM studio_stop_cancellations WHERE deployment_id = $1 AND run_id = $2 AND attempt_id = $3", key)).rows[0];
    if (row !== undefined) return { enrolled: false, receiptId: String(row.receipt_id), state: row.state as "pending" | "settled" };
    await sql("INSERT INTO studio_stop_cancellations (deployment_id, run_id, attempt_id, receipt_id, state) VALUES ($1, $2, $3, $4, 'pending')", [...key, receiptId]);
    return { enrolled: true, receiptId, state: "pending" as const };
  });
}

/** Settles a pending obligation exactly once; false when it was already settled or never enrolled. */
export async function settleStopCancellation(pool: PostgresPool, given: StopCancellationKey): Promise<boolean> {
  requireRevisionOverlap();
  const key = [id(own(given, "deploymentId")), id(own(given, "runId")), id(own(given, "attemptId"))] as const;
  return revisionGate(pool, "settle a stop cancellation", key[0], async (sql) => {
    await assertLeased(sql, own(given, "runtime"), key[0]);
    return (await sql("UPDATE studio_stop_cancellations SET state = 'settled' WHERE deployment_id = $1 AND run_id = $2 AND attempt_id = $3 AND state = 'pending'", key)).rowCount === 1;
  });
}

/**
 * The deployment's pending obligations in enrollment order. The table has no insertion sequence column; a pending row is
 * never updated (settling it is its only update), so its physical position is the order its insert was written in.
 */
export async function pendingStopCancellations(pool: PostgresPool, deploymentId: string): Promise<readonly (Omit<StopCancellationKey, "runtime"> & { readonly receiptId: string })[]> {
  const deployment = id(deploymentId);
  return revisionGate(pool, "read pending stop cancellations", deployment, async (sql) =>
    (await sql("SELECT run_id, attempt_id, receipt_id FROM studio_stop_cancellations WHERE deployment_id = $1 AND state = 'pending' ORDER BY ctid", [deployment])).rows
      .map((row) => ({ deploymentId: deployment, runId: String(row.run_id), attemptId: String(row.attempt_id), receiptId: String(row.receipt_id) })));
}

/**
 * Carries a legacy persisted stop into shared storage as version 1. Only a deployment with no control row and no accepted
 * revision work imports: after that the shared row is the authority. A running legacy deployment (null) imports nothing.
 */
export async function importLegacyStop(pool: PostgresPool, given: { readonly deploymentId: string; readonly runtime: RuntimeIdentity; readonly legacy: { readonly by: string; readonly reason?: string; readonly at: string } | null }):
  Promise<{ readonly imported: boolean; readonly version: number }> {
  requireRevisionOverlap();
  const deploymentId = id(own(given, "deploymentId")), legacy = own(given, "legacy") as { by: string; reason?: string; at: string } | null;
  if (legacy === null) {
    return revisionGate(pool, "import a legacy stop", deploymentId, async (sql) => {
      await assertLeased(sql, own(given, "runtime"), deploymentId);
      return { imported: false, version: await versionOf(sql, deploymentId) };
    });
  }
  const by = id(own(legacy, "by"), 205), reason = optionalReason(own(legacy, "reason")), at = own(legacy, "at");
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || new Date(at).toISOString() !== at) throw new Error("Invalid deployment control");
  return revisionGate(pool, "import a legacy stop", deploymentId, async (sql) => {
    await assertLeased(sql, own(given, "runtime"), deploymentId);
    const current = await versionOf(sql, deploymentId);
    if (current > 0) return { imported: false, version: current };
    if ((await sql("SELECT 1 FROM studio_revision_work WHERE deployment_id = $1", [deploymentId])).rows[0] !== undefined) throw new Error("Revision overlap already eligible");
    await sql("INSERT INTO studio_deployment_control (deployment_id, version, mode, actor, reason, changed_at) VALUES ($1, 1, 'stopped', $2, $3, $4)", [deploymentId, by, reason, Date.parse(at)]);
    return { imported: true, version: 1 };
  });
}
