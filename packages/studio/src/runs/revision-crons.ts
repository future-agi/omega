import type { JsonObject } from "@omega/studio-protocol";
import { RevisionOwnership, runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { checkRevisionWork, insertRevisionWork, requireRevisionOverlap } from "../store/revision-work.js";
import { changes, sqliteTransaction, type SqliteConnection } from "../store/sqlite.js";
import type { StudioCronFiring, StudioCronRow } from "./crons.js";

// A cron firing claimed under revision overlap. The claim, the next-time advance, the firing record (with its
// owner runtime, admitted generation and reserved run id) and the accepted-work reservation commit in one IMMEDIATE
// transaction that also proves the claimer holds current admission, so a draining scheduler cannot consume the next
// revision's firing. Nothing here runs unless revision overlap is on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off); the added columns alone change nothing.

export function setupRevisionCrons(db: SqliteConnection): void {
  const columns = new Set(db.prepare("PRAGMA table_info(studio_cron_firings)").all().map((column) => String(column.name)));
  for (const [column, type] of [["owner_runtime", "TEXT"], ["admitted_generation", "INTEGER"], ["reserved_run_id", "TEXT"]] as const) {
    if (!columns.has(column)) db.exec(`ALTER TABLE studio_cron_firings ADD COLUMN ${column} ${type}`);
  }
  // A firing names all three or none: a legacy claim has none, an overlap claim has all.
  for (const [name, event] of [["insert", "INSERT"], ["update", "UPDATE OF owner_runtime, admitted_generation, reserved_run_id"]] as const) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS studio_cron_firings_revision_${name} BEFORE ${event} ON studio_cron_firings
      WHEN (NEW.owner_runtime IS NULL) + (NEW.admitted_generation IS NULL) + (NEW.reserved_run_id IS NULL) NOT IN (0, 3)
      BEGIN SELECT RAISE(ABORT, 'partial revision cron claim'); END;`);
  }
}

/** The admission a fenced cron write must still hold when it commits. */
export interface RevisionCronFence { readonly runtime: RuntimeIdentity; readonly admittedGeneration: number }
/** A fenced claim: the server-made run id and attempt it reserves, and the revision digest of the code that will run it. */
export interface RevisionCronClaim extends RevisionCronFence { readonly runId: string; readonly attemptId: string; readonly revisionDigest: string }
export type RevisionCronClaimResult =
  | { readonly claimed: true; readonly firing: StudioCronFiring; readonly runId: string; readonly acceptedAt: number }
  | { readonly claimed: false; readonly reason: "taken" | "legacy_claim" | "stopped" | "duplicate" };

/**
 * Runs a synchronous cron write inside one IMMEDIATE transaction that rechecks an unexpired lease and the exact admission
 * generation. Throws `Revision ownership lost` once admission has moved on (a draining runtime), and throws unless revision overlap is on.
 */
export function fenceRevisionCron<T>(db: SqliteConnection, fence: RevisionCronFence, write: () => T): T {
  requireRevisionOverlap();
  return new RevisionOwnership(db).withAdmission(fence.runtime, fence.admittedGeneration, write);
}

class Refused extends Error {
  constructor(readonly reason: "taken" | "duplicate" | "stopped") { super(reason); }
}

/**
 * Claims the cron's firing at its next time under admission: moves its next time to `next` only while the row still names
 * that time, records the firing with all three revision columns, and reserves its run as accepted work. Any refusal rolls
 * all of it back, so the firing stays claimable. A legacy claim of this cron not yet settled blocks its overlap claims.
 * @internal Reached through StudioCronStore.claimForRevision, which supplies the firing's Idempotency-Key.
 */
export function claimRevisionCronFiring(db: SqliteConnection, row: StudioCronRow, next: string | null, idempotencyKey: string, at: string,
  given: RevisionCronClaim): RevisionCronClaimResult {
  requireRevisionOverlap();
  const scheduledAt = row.nextRunAt;
  const request: JsonObject = { kind: "cron", cronId: row.id, scheduledAt, idempotencyKey, request: row.request };
  const work = checkRevisionWork({ deploymentId: given.runtime.deploymentId, runId: given.runId, runtime: given.runtime, admittedGeneration: given.admittedGeneration,
    attemptId: given.attemptId, revisionDigest: given.revisionDigest, request, ...(row.threadId === null ? {} : { threadId: row.threadId }) });
  if (scheduledAt === null) return { claimed: false, reason: "taken" };
  try {
    return fenceRevisionCron(db, work.input, (): RevisionCronClaimResult => {
      if (db.prepare("SELECT 1 FROM studio_cron_firings WHERE cron_id = ? AND state = 'claimed' AND owner_runtime IS NULL LIMIT 1").get(row.id) !== undefined) return { claimed: false, reason: "legacy_claim" };
      const moved = changes(db.prepare("UPDATE studio_crons SET next_run_at = ?, updated_at = ? WHERE id = ? AND paused = 0 AND next_run_at = ?").run(next, at, row.id, scheduledAt));
      if (moved !== 1) return { claimed: false, reason: "taken" };
      const policy = row.request.newThread === true && row.threadId === null ? row.request.onRunCompleted : undefined;
      const recorded = changes(db.prepare(`INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, run_id, state, reason, created_at, on_run_completed,
        owner_runtime, admitted_generation, reserved_run_id) VALUES (?, ?, ?, NULL, 'claimed', NULL, ?, ?, ?, ?, ?) ON CONFLICT (cron_id, scheduled_at) DO NOTHING`)
        .run(row.id, scheduledAt, idempotencyKey, at, policy === "keep" || policy === "delete" ? policy : null, work.runtimeKey, given.admittedGeneration, given.runId));
      if (recorded !== 1) throw new Refused("taken"); // A record for this time already exists: undo the advance, never take it.
      const reservation = insertRevisionWork(db, work);
      if (!reservation.reserved) throw new Refused(reservation.reason);
      return { claimed: true, firing: { cron: row, scheduledAt, idempotencyKey }, runId: given.runId, acceptedAt: reservation.acceptedAt };
    });
  } catch (error) {
    if (error instanceof Refused) return { claimed: false, reason: error.reason };
    throw error;
  }
}

/** A claimed overlap firing no run has settled; `started` when its reserved run already exists. */
export interface RecoverableRevisionFiring { readonly cronId: string; readonly scheduledAt: string; readonly idempotencyKey: string; readonly reservedRunId: string; readonly started: boolean }

/**
 * The claimed overlap firings `runtime` may carry on, in one IMMEDIATE transaction proving a live lease: its own, and the same code's
 * (`revisionDigest`) whose owner's lease ended, which it takes over (firing and work owner move, the dead lease is revoked). Never a live owner's or another code's.
 * @internal Reached through StudioCronStore.recoverRevisionFirings.
 */
export function recoverRevisionCronFirings(db: SqliteConnection, runtime: RuntimeIdentity, revisionDigest: string): RecoverableRevisionFiring[] {
  requireRevisionOverlap();
  const key = runtimeKey(runtime);
  return sqliteTransaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)`).get(key)) throw new Error("Revision ownership lost");
    const rows = db.prepare(`SELECT f.cron_id, f.scheduled_at, f.idempotency_key, f.reserved_run_id, f.owner_runtime, EXISTS (SELECT 1 FROM studio_runs r WHERE r.id = f.reserved_run_id) AS started
      FROM studio_cron_firings f JOIN studio_revision_work w ON w.run_id = f.reserved_run_id
      WHERE f.state = 'claimed' AND f.reserved_run_id IS NOT NULL AND w.deployment_id = ? AND w.state = 'queued'
      AND (f.owner_runtime = ? OR (w.revision_digest = ? AND NOT EXISTS (SELECT 1 FROM studio_runtime_leases l WHERE l.identity = f.owner_runtime
        AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)))) ORDER BY f.scheduled_at, f.cron_id`).all(runtime.deploymentId, key, revisionDigest);
    return rows.map((row) => {
      if (row.owner_runtime !== key) {
        db.prepare("UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = ? AND phase IN ('prepared', 'active', 'draining')").run(String(row.owner_runtime));
        db.prepare("UPDATE studio_cron_firings SET owner_runtime = ? WHERE cron_id = ? AND scheduled_at = ?").run(key, String(row.cron_id), String(row.scheduled_at));
        db.prepare("UPDATE studio_revision_work SET runtime_identity = ? WHERE run_id = ?").run(key, String(row.reserved_run_id));
      }
      return { cronId: String(row.cron_id), scheduledAt: String(row.scheduled_at), idempotencyKey: String(row.idempotency_key), reservedRunId: String(row.reserved_run_id), started: Number(row.started) === 1 };
    });
  });
}

/**
 * A served firing's run is named by Studio's own run start, not by its claim. Rebinds `runtime`'s claimed firing from
 * `reserved` to the run that started, in one IMMEDIATE transaction proving a live lease, so it settles once; a run with accepted
 * work of its own ends the reservation instead of duplicating it. @internal Reached through StudioCronStore.rebindRevisionFiring.
 */
export function rebindRevisionCronFiring(db: SqliteConnection, runtime: RuntimeIdentity, cronId: string, scheduledAt: string, reserved: string, runId: string): void {
  requireRevisionOverlap();
  const key = runtimeKey(runtime);
  sqliteTransaction(db, () => {
    if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase IN ('active', 'draining') AND expires_at > CAST(unixepoch('subsec') * 1000 AS INTEGER)`).get(key)) throw new Error("Revision ownership lost");
    if (changes(db.prepare(`UPDATE studio_cron_firings SET reserved_run_id = ? WHERE cron_id = ? AND scheduled_at = ? AND state = 'claimed' AND owner_runtime = ?
      AND reserved_run_id = ?`).run(runId, cronId, scheduledAt, key, reserved)) !== 1) return;
    if (db.prepare("SELECT 1 FROM studio_revision_work WHERE run_id = ?").get(runId) === undefined) {
      db.prepare("UPDATE studio_revision_work SET run_id = ? WHERE run_id = ? AND state = 'queued'").run(runId, reserved);
    } else db.prepare("UPDATE studio_revision_work SET state = 'cancelled', terminal_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE run_id = ? AND state = 'queued'").run(reserved);
  });
}
