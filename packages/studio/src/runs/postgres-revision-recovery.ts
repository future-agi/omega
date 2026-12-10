// Recovery mapping, death-proof validation, the accepted-owner transfer and the composed owner recovery on the Postgres
// run store (store/revision-recovery.ts, gate for gate). A recovery maps a dead runtime to its replacement; only an
// authenticated death receipt about the exact container and incarnation authorizes it, lease expiry never does. The
// transfer moves the dead owner's runs (studio_runs.owner_runtime, with a fresh attempt that fences the old one) in the
// same transaction as its ledger rows, under the deployment's revision lock (postgres-revision-lock.ts). Claimed cron
// firings are not in this database: the caller moves them through `moveFirings`, inside the same gate.

import { randomUUID } from "node:crypto";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import type {
  RevisionOwnerRecovery, RevisionOwnershipTransfer, RevisionRecovery, RevisionRecoveryInput, RevisionRecoveryRecorded
} from "../store/revision-recovery.js";
import { requireRevisionOverlap } from "../store/revision-work.js";
import { NOW_MS, query, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";

/**
 * Moves the claimed cron firings `from` one runtime `to` another (the SQLite store's studio_cron_firings: owner_runtime,
 * state 'claimed'; cron identity, key and reserved run stay) and answers how many moved. Called inside the transfer's
 * gate, after every safety check passed; a throw rolls the whole transfer back.
 */
export type RevisionFiringsMove = (from: string, to: string) => number | Promise<number>;

const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
const text = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid revision recovery");
  return value;
};
/** Runs `body` in its own gate on `target` (a pool), or inside the caller's transaction (`target` is its statement function) when `nested`. */
function inTransaction<T>(target: PostgresPool | Transact, nested: boolean, operation: string, deploymentId: string, body: (sql: Transact) => Promise<T>): Promise<T> {
  if (nested !== (typeof target === "function")) throw new Error("A nested revision recovery runs inside its caller's transaction");
  return nested ? body(target as Transact) : revisionGate(target as PostgresPool, operation, deploymentId, body);
}
function mappingOf(row: Record<string, unknown>): RevisionRecovery {
  return { deploymentId: String(row.deployment_id), oldIdentity: String(row.old_identity), replacementIdentity: String(row.replacement_identity), revisionDigest: String(row.revision_digest),
    containerId: String(row.container_id), deathReceiptId: String(row.death_receipt_id), expectedGeneration: Number(row.expected_generation),
    resultingGeneration: Number(row.resulting_generation), kind: row.kind === "drain" ? "drain" : "admission", completedAt: Number(row.completed_at) };
}

/** The table is migration 6 of the store's schema (postgres-revision-schema.ts); this checks it is there. */
export async function setupRevisionRecovery(pool: PostgresPool): Promise<void> {
  const row = (await query(pool, "check the revision recovery table", "SELECT to_regclass('studio_revision_recoveries') IS NOT NULL AS present")).rows[0];
  if (row?.present !== true) throw new Error("The Postgres run store schema has no revision recovery table");
}

/**
 * Records one recovery in its deployment's gate, or inside the caller's transaction when `nested` (`target` is then its
 * statement function). The same receipt with the same content answers the stored mapping.
 */
export async function recordRevisionRecovery(target: PostgresPool | Transact, given: RevisionRecoveryInput, nested = false): Promise<RevisionRecoveryRecorded> {
  requireRevisionOverlap();
  const deploymentId = text(own(given, "deploymentId")), digest = text(own(given, "revisionDigest")), container = text(own(given, "containerId"));
  const expected = own(given, "expectedGeneration"), resulting = own(given, "resultingGeneration"), kind = own(given, "kind");
  const oldKey = runtimeKey(own(given, "oldRuntime") as RuntimeIdentity), newKey = runtimeKey(own(given, "replacementRuntime") as RuntimeIdentity);
  const oldRuntime = own(given, "oldRuntime") as RuntimeIdentity, newRuntime = own(given, "replacementRuntime") as RuntimeIdentity;
  if (oldKey === null || newKey === null || oldKey === newKey || oldRuntime.deploymentId !== deploymentId || newRuntime.deploymentId !== deploymentId || (kind !== "admission" && kind !== "drain") ||
    typeof expected !== "number" || typeof resulting !== "number" || !Number.isSafeInteger(expected) || !Number.isSafeInteger(resulting) || expected < 1 || resulting <= expected) throw new Error("Invalid revision recovery");
  const claim = own(given, "deathProof");
  const receipt = typeof claim === "object" && claim !== null ? own(claim, "receiptId") : undefined;
  if (typeof receipt !== "string" || receipt.length === 0 || receipt.length > 256) return { recorded: false, reason: "no_proof" };
  const proofOk = own(claim as object, "deploymentId") === deploymentId && own(claim as object, "containerId") === container && own(claim as object, "incarnation") === oldRuntime.incarnation;
  if (!proofOk) return { recorded: false, reason: "proof_mismatch" };
  return inTransaction(target, nested, "record a revision recovery", deploymentId, async (sql): Promise<RevisionRecoveryRecorded> => {
    const byReceipt = (await sql("SELECT * FROM studio_revision_recoveries WHERE death_receipt_id = $1", [receipt])).rows[0];
    if (byReceipt !== undefined) {
      const mapping = mappingOf(byReceipt);
      const same = mapping.deploymentId === deploymentId && mapping.oldIdentity === oldKey && mapping.replacementIdentity === newKey && mapping.revisionDigest === digest && mapping.containerId === container &&
        mapping.expectedGeneration === expected && mapping.resultingGeneration === resulting && mapping.kind === kind;
      return same ? { recorded: true, replayed: true, mapping } : { recorded: false, reason: "receipt_conflict" };
    }
    if ((await sql("SELECT 1 FROM studio_revision_recoveries WHERE deployment_id = $1 AND old_identity = $2", [deploymentId, oldKey])).rows.length > 0) return { recorded: false, reason: "already_recovered" };
    if ((await sql("SELECT 1 FROM studio_revision_recoveries WHERE replacement_identity = $1", [newKey])).rows.length > 0) return { recorded: false, reason: "replacement_used" };
    const admission = (await sql("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [deploymentId])).rows[0];
    // An admission recovery replaces the admission holder; a drain recovery replaces an owner that no longer holds admission.
    if (admission === undefined || Number(admission.generation) !== expected || (admission.identity === oldKey) !== (kind === "admission")) return { recorded: false, reason: "generation" };
    await sql(`INSERT INTO studio_revision_recoveries VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, ${NOW_MS})`, [deploymentId, oldKey, newKey, digest, container, receipt, expected, resulting, kind]);
    return { recorded: true, replayed: false, mapping: mappingOf((await sql("SELECT * FROM studio_revision_recoveries WHERE death_receipt_id = $1", [receipt])).rows[0] ?? {}) };
  });
}

/** The stored recovery of one old runtime, if any, read in its deployment's gate. */
export async function readRevisionRecovery(pool: PostgresPool, deploymentId: string, oldRuntime: RuntimeIdentity): Promise<RevisionRecovery | undefined> {
  requireRevisionOverlap();
  const key = runtimeKey(oldRuntime);
  if (key === null) return undefined;
  const dep = text(deploymentId);
  const row = await revisionGate(pool, "read a revision recovery", dep, async (sql) =>
    (await sql("SELECT * FROM studio_revision_recoveries WHERE deployment_id = $1 AND old_identity = $2", [dep, key])).rows[0]);
  return row === undefined ? undefined : mappingOf(row);
}

/**
 * Moves everything a dead runtime owned to its recorded replacement in ONE gate (or inside the caller's transaction when
 * `nested`): accepted work, thread holds, claimed firings (through `moveFirings`; none move without it), notice claims and
 * pending obligations (the old ones are settled, the replacement's pending), and its queued or running runs in this
 * store's studio_runs, whose attempt advances so the old attempt is fenced. Digest, generation, accepted time and request
 * stay. Per recovery kind the dead holder's lease must be: admission, phase active and still the current admission;
 * drain, phase draining and not the current admission. A replacement without a live lease throws `Revision ownership
 * lost`. Anything unsafe (the checks, or work another code digest accepted) moves nothing and leaves one pending
 * `continuation` obligation `transfer:<old identity>` for the replacement. A repeat moves nothing more.
 */
export async function transferRevisionOwnership(target: PostgresPool | Transact, deploymentId: string, oldRuntime: RuntimeIdentity, nested = false,
  moveFirings?: RevisionFiringsMove): Promise<RevisionOwnershipTransfer> {
  requireRevisionOverlap();
  const dep = text(deploymentId), oldKey = runtimeKey(oldRuntime);
  if (oldKey === null || oldRuntime.deploymentId !== dep) throw new Error("Invalid revision recovery");
  return inTransaction(target, nested, "transfer revision ownership", dep, async (sql): Promise<RevisionOwnershipTransfer> => {
    const row = (await sql("SELECT * FROM studio_revision_recoveries WHERE deployment_id = $1 AND old_identity = $2", [dep, oldKey])).rows[0];
    if (row === undefined) return { transferred: false, reason: "no_recovery" };
    const map = mappingOf(row), to = map.replacementIdentity;
    if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW_MS} FOR SHARE`, [to])).rows.length === 0) {
      throw new Error("Revision ownership lost");
    }
    const phase = (await sql("SELECT phase FROM studio_runtime_leases WHERE identity = $1 FOR SHARE", [oldKey])).rows[0]?.phase;
    const current = (await sql("SELECT identity FROM studio_admission WHERE deployment_id = $1", [dep])).rows[0]?.identity === oldKey;
    const foreign = (await sql("SELECT 1 FROM studio_revision_work WHERE deployment_id = $1 AND runtime_identity = $2 AND state NOT IN ('terminal', 'cancelled') AND revision_digest <> $3 LIMIT 1",
      [dep, oldKey, map.revisionDigest])).rows.length > 0;
    const safe = !foreign && (map.kind === "admission" ? phase === "active" && current : phase === "draining" && !current);
    if (!safe) {
      await sql("INSERT INTO studio_revision_obligations VALUES ($1, $2, 'continuation', $3, 'pending') ON CONFLICT DO NOTHING", [dep, to, `transfer:${oldKey}`]);
      return { transferred: false, reason: "unsafe" };
    }
    const count = async (statement: string, values: readonly unknown[]) => Number((await sql(statement, values)).rowCount ?? 0);
    const work = await count("UPDATE studio_revision_work SET runtime_identity = $1 WHERE deployment_id = $2 AND runtime_identity = $3 AND state NOT IN ('terminal', 'cancelled')", [to, dep, oldKey]);
    const threads = await count("UPDATE studio_thread_admission SET runtime_identity = $1 WHERE deployment_id = $2 AND runtime_identity = $3", [to, dep, oldKey]);
    const firings = moveFirings === undefined ? 0 : await moveFirings(oldKey, to);
    if (!Number.isSafeInteger(firings) || firings < 0) throw new Error("Invalid revision recovery");
    const notices = await count("UPDATE studio_notice_claims SET runtime_identity = $1 WHERE deployment_id = $2 AND runtime_identity = $3", [to, dep, oldKey]);
    let runs = 0;
    for (const run of (await sql("SELECT id FROM studio_runs WHERE owner_runtime = $1 AND status IN ('queued', 'running') ORDER BY id FOR UPDATE", [oldKey])).rows) {
      runs += await count("UPDATE studio_runs SET owner_runtime = $1, owner_attempt = CASE WHEN owner_attempt IS NULL THEN NULL ELSE $2 END WHERE id = $3",
        [to, `recovered-${randomUUID()}`, String(run.id)]);
    }
    await sql(`INSERT INTO studio_revision_obligations SELECT deployment_id, $1, kind, object_id, 'pending' FROM studio_revision_obligations
      WHERE deployment_id = $2 AND runtime_identity = $3 AND state = 'pending' ON CONFLICT DO NOTHING`, [to, dep, oldKey]);
    await sql("UPDATE studio_revision_obligations SET state = 'settled' WHERE deployment_id = $1 AND runtime_identity = $2 AND state = 'pending'", [dep, oldKey]);
    return { transferred: true, moved: { work, threads, firings, notices, runs } };
  });
}

/**
 * One gate composing proof, mapping, transfer and the lease moves. It refuses when the deployment control version is not
 * the one the caller observed, records the recovery, transfers everything the dead owner held (an unsafe transfer stops
 * here, with its unresolved obligation), revokes the old lease and cancels its pending tickets, then either elects the
 * replacement at generation + 1 (admission kind) or makes it the draining owner (drain kind), which never touches
 * admission. A retry of a finished recovery changes nothing. `moveFirings` as for {@link transferRevisionOwnership}.
 */
export async function recoverRevisionOwner(pool: PostgresPool, given: RevisionRecoveryInput & { readonly observedControlVersion: number },
  moveFirings?: RevisionFiringsMove): Promise<RevisionOwnerRecovery> {
  requireRevisionOverlap();
  const observed = own(given, "observedControlVersion"), kind = own(given, "kind");
  const oldRuntime = own(given, "oldRuntime") as RuntimeIdentity, expected = own(given, "expectedGeneration"), resulting = own(given, "resultingGeneration");
  if (typeof observed !== "number" || !Number.isSafeInteger(observed) || observed < 0 || (kind === "admission" && resulting !== (expected as number) + 1)) throw new Error("Invalid revision recovery");
  const dep = text(own(given, "deploymentId"));
  return revisionGate(pool, "recover a revision owner", dep, async (sql): Promise<RevisionOwnerRecovery> => {
    if (Number((await sql("SELECT version FROM studio_deployment_control WHERE deployment_id = $1", [dep])).rows[0]?.version ?? 0) !== observed) return { recovered: false, reason: "control" };
    const recorded = await recordRevisionRecovery(sql, given, true);
    if (!recorded.recorded) return { recovered: false, reason: recorded.reason };
    const { oldIdentity: oldKey, replacementIdentity: toKey } = recorded.mapping;
    const generation = async () => Number((await sql("SELECT generation FROM studio_admission WHERE deployment_id = $1", [dep])).rows[0]?.generation);
    if (recorded.replayed && (await sql("SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase = 'revoked'", [oldKey])).rows.length > 0) {
      return { recovered: true, replayed: true, generation: await generation() };
    }
    const moved = await transferRevisionOwnership(sql, dep, oldRuntime, true, moveFirings);
    if (!moved.transferred) return { recovered: false, reason: moved.reason };
    await sql("UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining')", [oldKey]);
    await sql("UPDATE studio_admission_tickets SET state = 'cancelled' WHERE deployment_id = $1 AND runtime_identity = $2 AND state = 'pending'", [dep, oldKey]);
    if (recorded.mapping.kind === "admission") {
      const next = recorded.mapping.expectedGeneration + 1;
      await sql("INSERT INTO studio_admission_ledger VALUES ($1, $2, NULL, $3, $4, NULL, NULL)", [dep, next, toKey, oldKey]);
      if ((await sql("UPDATE studio_admission SET generation = generation + 1, identity = $1 WHERE deployment_id = $2 AND generation = $3 AND identity = $4",
        [toKey, dep, recorded.mapping.expectedGeneration, oldKey])).rowCount !== 1) throw new Error("Revision ownership lost");
    }
    await sql("UPDATE studio_runtime_leases SET phase = $1 WHERE identity = $2 AND phase IN ('prepared', 'active', 'draining')",
      [recorded.mapping.kind === "admission" ? "active" : "draining", toKey]);
    return { recovered: true, replayed: false, generation: await generation() };
  });
}
