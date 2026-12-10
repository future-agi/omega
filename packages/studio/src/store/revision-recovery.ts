import { randomUUID } from "node:crypto";
import { runtimeKey, type RuntimeIdentity } from "./revision-ownership.js";
import { requireRevisionOverlap } from "./revision-work.js";
import { changes, sqliteTransaction, type SqliteConnection } from "./sqlite.js";

// Recovery mapping and death-proof validation. A recovery maps a dead runtime to its replacement. Only an
// authenticated death receipt about the exact container and incarnation authorizes it; lease expiry never does. This
// records the mapping and moves no admission: transfer is a later slice. Callers are internal; nothing public builds a proof.
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

export function setupRevisionRecovery(db: SqliteConnection): void {
  db.exec(`CREATE TABLE IF NOT EXISTS studio_revision_recoveries (deployment_id TEXT NOT NULL, old_identity TEXT NOT NULL, replacement_identity TEXT NOT NULL UNIQUE,
    revision_digest TEXT NOT NULL, container_id TEXT NOT NULL, death_receipt_id TEXT NOT NULL UNIQUE, expected_generation INTEGER NOT NULL,
    resulting_generation INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('admission','drain')), completed_at INTEGER NOT NULL, PRIMARY KEY (deployment_id, old_identity));`);
}

/** An orchestrator's assertion, after stop/kill confirmation, that this exact container and incarnation is dead. */
export interface RevisionDeathProof { readonly receiptId: string; readonly deploymentId: string; readonly containerId: string; readonly incarnation: string }
export interface RevisionRecoveryInput {
  readonly deploymentId: string; readonly oldRuntime: RuntimeIdentity; readonly replacementRuntime: RuntimeIdentity; readonly revisionDigest: string; readonly containerId: string
  readonly expectedGeneration: number; readonly resultingGeneration: number; readonly kind: "admission" | "drain"; readonly deathProof?: RevisionDeathProof | undefined
}
export interface RevisionRecovery {
  readonly deploymentId: string; readonly oldIdentity: string; readonly replacementIdentity: string; readonly revisionDigest: string; readonly containerId: string
  readonly deathReceiptId: string; readonly expectedGeneration: number; readonly resultingGeneration: number; readonly kind: "admission" | "drain"; readonly completedAt: number
}
export type RevisionRecoveryRecorded =
  | { readonly recorded: true; readonly replayed: boolean; readonly mapping: RevisionRecovery }
  | { readonly recorded: false; readonly reason: "no_proof" | "proof_mismatch" | "generation" | "receipt_conflict" | "already_recovered" | "replacement_used" };

/** Runs `body` in its own IMMEDIATE transaction, or inside the caller's when `nested` (a composed recovery). */
const inTransaction = <T>(db: SqliteConnection, nested: boolean, body: () => T): T => (nested ? body() : sqliteTransaction(db, body));
const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined);
const text = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) throw new Error("Invalid revision recovery");
  return value;
};
function mappingOf(row: Record<string, unknown>): RevisionRecovery {
  return { deploymentId: String(row.deployment_id), oldIdentity: String(row.old_identity), replacementIdentity: String(row.replacement_identity), revisionDigest: String(row.revision_digest),
    containerId: String(row.container_id), deathReceiptId: String(row.death_receipt_id), expectedGeneration: Number(row.expected_generation),
    resultingGeneration: Number(row.resulting_generation), kind: row.kind === "drain" ? "drain" : "admission", completedAt: Number(row.completed_at) };
}

/** Records one recovery in an IMMEDIATE transaction. The same receipt with the same content answers the stored mapping. */
export function recordRevisionRecovery(db: SqliteConnection, given: RevisionRecoveryInput, nested = false): RevisionRecoveryRecorded {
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
  return inTransaction(db, nested, () => {
    const byReceipt = db.prepare("SELECT * FROM studio_revision_recoveries WHERE death_receipt_id = ?").get(receipt);
    if (byReceipt !== undefined) {
      const mapping = mappingOf(byReceipt);
      const same = mapping.deploymentId === deploymentId && mapping.oldIdentity === oldKey && mapping.replacementIdentity === newKey && mapping.revisionDigest === digest && mapping.containerId === container &&
        mapping.expectedGeneration === expected && mapping.resultingGeneration === resulting && mapping.kind === kind;
      return same ? { recorded: true, replayed: true, mapping } as const : { recorded: false, reason: "receipt_conflict" } as const;
    }
    if (db.prepare("SELECT 1 FROM studio_revision_recoveries WHERE deployment_id = ? AND old_identity = ?").get(deploymentId, oldKey) !== undefined) return { recorded: false, reason: "already_recovered" } as const;
    if (db.prepare("SELECT 1 FROM studio_revision_recoveries WHERE replacement_identity = ?").get(newKey) !== undefined) return { recorded: false, reason: "replacement_used" } as const;
    const admission = db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(deploymentId);
    // An admission recovery replaces the admission holder; a drain recovery replaces an owner that no longer holds admission.
    if (admission === undefined || admission.generation !== expected || (admission.identity === oldKey) !== (kind === "admission")) return { recorded: false, reason: "generation" } as const;
    db.prepare(`INSERT INTO studio_revision_recoveries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${NOW})`).run(deploymentId, oldKey, newKey, digest, container, receipt, expected, resulting, kind);
    return { recorded: true, replayed: false, mapping: mappingOf(db.prepare("SELECT * FROM studio_revision_recoveries WHERE death_receipt_id = ?").get(receipt) ?? {}) } as const;
  });
}

/** The stored recovery of one old runtime, if any. */
export function readRevisionRecovery(db: Pick<SqliteConnection, "prepare">, deploymentId: string, oldRuntime: RuntimeIdentity): RevisionRecovery | undefined {
  requireRevisionOverlap();
  const key = runtimeKey(oldRuntime);
  const row = key === null ? undefined : db.prepare("SELECT * FROM studio_revision_recoveries WHERE deployment_id = ? AND old_identity = ?").get(text(deploymentId), key);
  return row === undefined ? undefined : mappingOf(row);
}

export type RevisionOwnershipTransfer =
  | { readonly transferred: true; readonly moved: { readonly work: number; readonly threads: number; readonly firings: number; readonly notices: number; readonly runs: number } }
  | { readonly transferred: false; readonly reason: "no_recovery" | "unsafe" };

/**
 * Moves everything a dead runtime owned to its recorded replacement in ONE IMMEDIATE transaction: accepted work, thread holds, claimed
 * firings (cron identity, key and reserved run stay), notice claims and pending obligations (the old ones are settled, the replacement's pending), and
 * its queued or running runs, whose attempt advances so the old attempt is fenced. Digest, generation, accepted time and request stay. Per recovery kind
 * the dead holder's lease must be: admission, phase active and still the current admission; drain, phase draining and not the current admission. A
 * replacement without a live lease throws `Revision ownership lost`. Anything unsafe (the checks, or work another code digest accepted) moves nothing and
 * leaves one pending `continuation` obligation `transfer:<old identity>` for the replacement. A repeat moves nothing more.
 */
export function transferRevisionOwnership(db: SqliteConnection, deploymentId: string, oldRuntime: RuntimeIdentity, nested = false): RevisionOwnershipTransfer {
  requireRevisionOverlap();
  const dep = text(deploymentId), oldKey = runtimeKey(oldRuntime);
  if (oldKey === null || oldRuntime.deploymentId !== dep) throw new Error("Invalid revision recovery");
  return inTransaction(db, nested, () => {
    const row = db.prepare("SELECT * FROM studio_revision_recoveries WHERE deployment_id = ? AND old_identity = ?").get(dep, oldKey);
    if (row === undefined) return { transferred: false, reason: "no_recovery" } as const;
    const map = mappingOf(row), to = map.replacementIdentity;
    if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('prepared', 'active', 'draining') AND expires_at > ${NOW}`).get(to)) throw new Error("Revision ownership lost");
    const phase = db.prepare("SELECT phase FROM studio_runtime_leases WHERE identity = ?").get(oldKey)?.phase;
    const current = db.prepare("SELECT identity FROM studio_admission WHERE deployment_id = ?").get(dep)?.identity === oldKey;
    const foreign = db.prepare("SELECT 1 FROM studio_revision_work WHERE deployment_id = ? AND runtime_identity = ? AND state NOT IN ('terminal', 'cancelled') AND revision_digest <> ?").get(dep, oldKey, map.revisionDigest);
    const safe = foreign === undefined && (map.kind === "admission" ? phase === "active" && current : phase === "draining" && !current);
    if (!safe) {
      db.prepare("INSERT OR IGNORE INTO studio_revision_obligations VALUES (?, ?, 'continuation', ?, 'pending')").run(dep, to, `transfer:${oldKey}`);
      return { transferred: false, reason: "unsafe" } as const;
    }
    const moved = {
      work: changes(db.prepare("UPDATE studio_revision_work SET runtime_identity = ? WHERE deployment_id = ? AND runtime_identity = ? AND state NOT IN ('terminal', 'cancelled')").run(to, dep, oldKey)),
      threads: changes(db.prepare("UPDATE studio_thread_admission SET runtime_identity = ? WHERE deployment_id = ? AND runtime_identity = ?").run(to, dep, oldKey)),
      firings: changes(db.prepare("UPDATE studio_cron_firings SET owner_runtime = ? WHERE owner_runtime = ? AND state = 'claimed'").run(to, oldKey)),
      notices: changes(db.prepare("UPDATE studio_notice_claims SET runtime_identity = ? WHERE deployment_id = ? AND runtime_identity = ?").run(to, dep, oldKey)),
      runs: 0
    };
    for (const run of db.prepare("SELECT id FROM studio_runs WHERE owner_runtime = ? AND status IN ('queued', 'running')").all(oldKey)) {
      moved.runs += changes(db.prepare("UPDATE studio_runs SET owner_runtime = ?, owner_attempt = CASE WHEN owner_attempt IS NULL THEN NULL ELSE ? END WHERE id = ?").run(to, `recovered-${randomUUID()}`, String(run.id)));
    }
    db.prepare(`INSERT OR IGNORE INTO studio_revision_obligations SELECT deployment_id, ?, kind, object_id, 'pending' FROM studio_revision_obligations
      WHERE deployment_id = ? AND runtime_identity = ? AND state = 'pending'`).run(to, dep, oldKey);
    db.prepare("UPDATE studio_revision_obligations SET state = 'settled' WHERE deployment_id = ? AND runtime_identity = ? AND state = 'pending'").run(dep, oldKey);
    return { transferred: true, moved } as const;
  });
}

export type RevisionOwnerRecovery =
  | { readonly recovered: true; readonly replayed: boolean; readonly generation: number }
  | { readonly recovered: false; readonly reason: "control" | "unsafe" | "no_recovery" | Extract<RevisionRecoveryRecorded, { recorded: false }>["reason"] };

/**
 * One IMMEDIATE transaction composing proof, mapping, transfer and the lease moves. It refuses when the deployment control version
 * is not the one the caller observed, records the recovery, transfers everything the dead owner held (an unsafe transfer stops here, with its
 * unresolved obligation), revokes the old lease and cancels its pending tickets, then either elects the replacement at generation + 1 (admission
 * kind) or makes it the draining owner (drain kind), which never touches admission. A retry of a finished recovery changes nothing.
 */
export function recoverRevisionOwner(db: SqliteConnection, given: RevisionRecoveryInput & { readonly observedControlVersion: number }): RevisionOwnerRecovery {
  requireRevisionOverlap();
  const observed = own(given, "observedControlVersion"), kind = own(given, "kind");
  const oldRuntime = own(given, "oldRuntime") as RuntimeIdentity, expected = own(given, "expectedGeneration"), resulting = own(given, "resultingGeneration");
  if (typeof observed !== "number" || !Number.isSafeInteger(observed) || observed < 0 || (kind === "admission" && resulting !== (expected as number) + 1)) throw new Error("Invalid revision recovery");
  const dep = text(own(given, "deploymentId"));
  return sqliteTransaction(db, () => {
    if (Number(db.prepare("SELECT version FROM studio_deployment_control WHERE deployment_id = ?").get(dep)?.version ?? 0) !== observed) return { recovered: false, reason: "control" } as const;
    const recorded = recordRevisionRecovery(db, given, true);
    if (!recorded.recorded) return { recovered: false, reason: recorded.reason } as const;
    const { oldIdentity: oldKey, replacementIdentity: toKey } = recorded.mapping;
    const generation = () => Number(db.prepare("SELECT generation FROM studio_admission WHERE deployment_id = ?").get(dep)?.generation);
    if (recorded.replayed && db.prepare("SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase = 'revoked'").get(oldKey) !== undefined) return { recovered: true, replayed: true, generation: generation() } as const;
    const moved = transferRevisionOwnership(db, dep, oldRuntime, true);
    if (!moved.transferred) return { recovered: false, reason: moved.reason } as const;
    db.prepare("UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = ? AND phase IN ('prepared', 'active', 'draining')").run(oldKey);
    db.prepare("UPDATE studio_admission_tickets SET state = 'cancelled' WHERE deployment_id = ? AND runtime_identity = ? AND state = 'pending'").run(dep, oldKey);
    if (recorded.mapping.kind === "admission") {
      const next = recorded.mapping.expectedGeneration + 1;
      db.prepare("INSERT INTO studio_admission_ledger VALUES (?, ?, NULL, ?, ?, NULL, NULL)").run(dep, next, toKey, oldKey);
      if (changes(db.prepare("UPDATE studio_admission SET generation = generation + 1, identity = ? WHERE deployment_id = ? AND generation = ? AND identity = ?").run(toKey, dep, recorded.mapping.expectedGeneration, oldKey)) !== 1) throw new Error("Revision ownership lost");
    }
    db.prepare("UPDATE studio_runtime_leases SET phase = ? WHERE identity = ? AND phase IN ('prepared', 'active', 'draining')").run(recorded.mapping.kind === "admission" ? "active" : "draining", toKey);
    return { recovered: true, replayed: false, generation: generation() } as const;
  });
}
