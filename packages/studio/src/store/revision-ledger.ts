import type { RevisionCorePort } from "./revision-eligibility.js";
import { revisionCorePort } from "./revision-eligibility.js";
import {
  readDeploymentControl, readDeploymentControlWrite, assertDeploymentRunning, writeDeploymentControl, enrollStopCancellation, settleStopCancellation, pendingStopCancellations,
  type DeploymentControl, type DeploymentControlResult, type DeploymentControlWrite, type StopCancellationEnrollment, type StopCancellationKey
} from "./revision-control.js";
import { declareRevisionSidecars, readRevisionDrain, revisionOverlapEligibility, type RevisionDrainState, type RevisionOverlapEligibility } from "./revision-drain.js";
import {
  readRevisionEvidence, RevisionOwnership, type ElectionRequest, type FloorAnchor, type RevisionEvidence, type RuntimeIdentity
} from "./revision-ownership.js";
import {
  recordRevisionRecovery, recoverRevisionOwner, type RevisionOwnerRecovery, type RevisionRecoveryInput, type RevisionRecoveryRecorded
} from "./revision-recovery.js";
import {
  cancelAdmissionTicket, closeRevisionBarrier, completeRevisionBarrier, issueAdmissionTicket, pendingAdmissionTickets, releaseRevisionBarrier, settleAdmissionTicket,
  type AdmissionTicketIssue, type AdmissionTicketIssued, type AdmissionTicketKey, type RevisionBarrierClose, type RevisionBarrierClosed, type RevisionBarrierCompletion
} from "./revision-tickets.js";
import type { SqliteConnection } from "./sqlite.js";
import { NOW_MS, openPostgresPool, postgresSchemaName, query, type PostgresPool } from "../runs/postgres-connection.js";
import * as controlGates from "../runs/postgres-revision-control.js";
import * as drainGates from "../runs/postgres-revision-drain.js";
import { revisionCorePort as postgresRevisionCorePort } from "../runs/postgres-revision-eligibility.js";
import { PostgresRevisionOwnership, readRevisionEvidence as readPostgresRevisionEvidence } from "../runs/postgres-revision-ownership.js";
import * as recoveryGates from "../runs/postgres-revision-recovery.js";
import { revisionGate } from "../runs/postgres-revision-lock.js";
import { migratePostgresRunStore } from "../runs/postgres-schema.js";
import * as ticketGates from "../runs/postgres-revision-tickets.js";
import { copyRuntimeIdentity, runtimeKey } from "./revision-ownership.js";
import { ownField } from "../own-fields.js";

// The managed-revision ledger behind one async interface: every gate the managed server and Studio run that touches only the
// revision tables (tickets, barrier, deployment control, stop cancellations, sidecars, drain, evidence, ownership gates,
// recovery, the Core eligibility port). The SQLite implementation runs today's synchronous functions on the store's own
// connection, unchanged; a store opened with a run store URL runs the same gates on the database that holds its runs.

/** The lease, admission and floor gates of one deployment's ownership (RevisionOwnership's own-table gates). */
const NOW = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/** The calls that register, renew, revoke and elect the runtime that owns a revision. */
export interface RevisionLedgerOwnership {
  register(identity: RuntimeIdentity, milliseconds: number): Promise<number>;
  renew(identity: RuntimeIdentity, sequence: number, milliseconds: number): Promise<number>;
  revoke(identity: RuntimeIdentity, sequence: number): Promise<number>;
  /** Elects identity at the expected generation; the ledger row commits with the admission CAS or neither does. */
  activate(identity: RuntimeIdentity, generation: number, sequence: number, registerMilliseconds?: number, election?: ElectionRequest): Promise<number>;
  installFloor(anchor: FloorAnchor, ticket: string): Promise<void>;
  replaceTicket(anchor: FloorAnchor, previous: string, next: string): Promise<void>;
  /** Whether a registered boot's lease expired or was revoked, and cannot be renewed. Missing rows are not retirement evidence. */
  hasRetiredLease?(identity: RuntimeIdentity): Promise<boolean>;
  activeRuntime(deploymentId: string, revision: number): Promise<RuntimeIdentity | undefined>;
  /** Throws `Revision ownership lost` unless identity is its deployment's current admission and holds a live lease. */
  assertCurrentAdmission(identity: RuntimeIdentity): Promise<void>;
  /** Throws `Revision ownership lost` unless identity holds a serving lease and is the deployment's admission at exactly this generation, in one gate. */
  assertAdmission(identity: RuntimeIdentity, generation: number): Promise<void>;
  /**
   * What this boot may know of itself: throws `Revision ownership lost` unless identity holds this lease sequence in a serving phase, then reports
   * the deployment's current admission row (whoever it names). Writes nothing.
   */
  observe(identity: RuntimeIdentity, sequence: number): Promise<{ readonly currentIdentity: string | undefined; readonly currentAdmissionGeneration: number | undefined }>;
  /** Whether identity is still the serving owner of exactly this admission generation. Throws when the store cannot answer. */
  standing(identity: RuntimeIdentity, generation: number): Promise<"current" | "superseded">;
}

/** The ledger that records which runtime owns each revision. */
export interface RevisionLedger {
  readonly kind: "sqlite" | "postgres";

  // Admission tickets and the switch barrier.
  issueAdmissionTicket(given: AdmissionTicketIssue): Promise<AdmissionTicketIssued>;
  cancelAdmissionTicket(given: AdmissionTicketKey): Promise<boolean>;
  settleAdmissionTicket(given: AdmissionTicketKey & { readonly accepted: boolean }): Promise<boolean>;
  pendingAdmissionTickets(deploymentId: string): Promise<readonly { readonly requestId: string; readonly deadlineAt: number; readonly expired: boolean }[]>;
  closeRevisionBarrier(given: RevisionBarrierClose): Promise<RevisionBarrierClosed>;
  releaseRevisionBarrier(given: { readonly deploymentId: string; readonly switchId: string }): Promise<boolean>;
  completeRevisionBarrier(given: { readonly deploymentId: string; readonly switchId: string }): Promise<RevisionBarrierCompletion>;

  // Deployment control and stop cancellations.
  readDeploymentControl(deploymentId: string): Promise<DeploymentControl | undefined>;
  /** Returns the version committed by the supplied operation, or undefined if it has no recorded write. */
  readDeploymentControlWrite?(deploymentId: string, operationId: string): Promise<number | undefined>;
  assertDeploymentRunning(deploymentId: string): Promise<void>;
  writeDeploymentControl(given: DeploymentControlWrite): Promise<DeploymentControlResult>;
  enrollStopCancellation(given: StopCancellationEnrollment): Promise<{ readonly enrolled: boolean; readonly receiptId: string; readonly state: "pending" | "settled" }>;
  settleStopCancellation(given: StopCancellationKey): Promise<boolean>;
  pendingStopCancellations(deploymentId: string): Promise<readonly (Omit<StopCancellationKey, "runtime"> & { readonly receiptId: string })[]>;

  // Sidecars, drain and overlap eligibility.
  declareRevisionSidecars(runtime: RuntimeIdentity, sidecars: readonly string[]): Promise<void>;
  readRevisionDrain(deploymentId: string, runtime: RuntimeIdentity): Promise<RevisionDrainState>;
  revisionOverlapEligibility(deploymentId: string, runtimes: readonly RuntimeIdentity[]): Promise<RevisionOverlapEligibility>;

  // Evidence, ownership and recovery.
  readRevisionEvidence(deploymentId: string): Promise<RevisionEvidence>;
  readonly ownership: RevisionLedgerOwnership;
  recordRevisionRecovery(given: RevisionRecoveryInput): Promise<RevisionRecoveryRecorded>;
  recoverRevisionOwner(given: RevisionRecoveryInput & { readonly observedControlVersion: number }): Promise<RevisionOwnerRecovery>;

  /** The Core capability and eligibility port over this ledger's store. */
  revisionCorePort(): RevisionCorePort;

  /** Reads of the runs a deployment stop reconciles against, from the database that holds them (the run store's schema on Postgres). They take no gate. */
  readonly stopRuns: RevisionLedgerStopRuns;
  /** Present only where the store can answer without leaving the event loop (SQLite): callers that cannot await read through it. Absent on Postgres. */
  readonly sync?: RevisionLedgerSync;
}

export interface RevisionLedgerStopRuns {
  /** Ids of the running attempts owned by a runtime other than `runtime`. */
  runningUnderOtherRuntimes(runtime: RuntimeIdentity): Promise<readonly string[]>;
  /** Every running attempt owned by a runtime of the deployment. */
  runningAttempts(deploymentId: string): Promise<readonly { readonly runId: string; readonly attemptId: string }[]>;
  /** One run's status and owner runtime key; undefined when it is not in the store. */
  runState(runId: string): Promise<{ readonly status: string; readonly ownerRuntime: string | null } | undefined>;
}

export interface RevisionLedgerSync {
  /** Throws `deployment_stopped` when a peer (or this process) stopped the deployment. */
  assertDeploymentRunning(deploymentId: string): void;
  /** The deployment's control row, read without leaving the event loop; undefined means the row has no write. */
  readDeploymentControl(deploymentId: string): DeploymentControl | undefined;
}

/** The ledger of a SQLite store: today's synchronous functions on the store's own connection, no behaviour change. */
export class SqliteRevisionLedger implements RevisionLedger {
  readonly kind = "sqlite" as const;
  readonly ownership: RevisionLedgerOwnership;
  readonly stopRuns: RevisionLedgerStopRuns;
  readonly sync: RevisionLedgerSync;

  /** `gates` is the store's own ownership gates when it has its own (a store opened for admission records the claim its CAS won). */
  constructor(private readonly db: SqliteConnection, private readonly location: string, gates: RevisionOwnership = new RevisionOwnership(db)) {
    this.ownership = {
      register: async (identity, milliseconds) => gates.register(identity, milliseconds),
      renew: async (identity, sequence, milliseconds) => gates.renew(identity, sequence, milliseconds),
      revoke: async (identity, sequence) => gates.revoke(identity, sequence),
      activate: async (identity, generation, sequence, registerMilliseconds, election) => gates.activate(identity, generation, sequence, registerMilliseconds, election),
      installFloor: async (anchor, ticket) => gates.installFloor(anchor, ticket),
      replaceTicket: async (anchor, previous, next) => gates.replaceTicket(anchor, previous, next),
      hasRetiredLease: async (identity) => db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ?
        AND (phase = 'revoked' OR expires_at <= ${NOW})`).get(runtimeKey(identity)) !== undefined,
      activeRuntime: async (deploymentId, revision) => gates.activeRuntime(deploymentId, revision),
      assertCurrentAdmission: async (identity) => gates.assertCurrentAdmission(identity),
      assertAdmission: async (identity, generation) => { gates.withAdmission(identity, generation, () => undefined); },
      observe: async (identity, sequence) => {
        const key = runtimeKey(identity);
        if (!db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND sequence = ? AND phase IN ('active', 'draining') AND expires_at > ${NOW}`).get(key, sequence)) {
          throw new Error("Revision ownership lost");
        }
        const row = db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(identity.deploymentId);
        return { currentIdentity: row === undefined ? undefined : String(row.identity), currentAdmissionGeneration: row === undefined ? undefined : Number(row.generation) };
      },
      standing: async (identity, generation) => {
        const key = runtimeKey(identity);
        db.exec("BEGIN;");
        try {
          const lease = db.prepare(`SELECT 1 FROM studio_runtime_leases WHERE identity = ? AND phase = 'active' AND expires_at > ${NOW}`).get(key);
          const row = db.prepare("SELECT generation, identity FROM studio_admission WHERE deployment_id = ?").get(identity.deploymentId);
          return lease !== undefined && row?.identity === key && row.generation === generation ? "current" : "superseded";
        } finally { db.exec("COMMIT;"); }
      }
    };
    this.sync = { assertDeploymentRunning: (deploymentId) => assertDeploymentRunning(db, deploymentId), readDeploymentControl: (deploymentId) => readDeploymentControl(db, deploymentId) };
    this.stopRuns = {
      runningUnderOtherRuntimes: async (runtime) => db.prepare(`SELECT id FROM studio_runs WHERE status = 'running' AND owner_attempt IS NOT NULL
        AND owner_runtime IS NOT NULL AND owner_runtime <> ?`).all(runtimeKey(runtime)).map((row) => String(row.id)),
      runningAttempts: async (deploymentId) => db.prepare(`SELECT id, owner_attempt FROM studio_runs WHERE status = 'running' AND owner_attempt IS NOT NULL
        AND json_extract(owner_runtime, '$.deploymentId') = ?`).all(deploymentId).map((row) => ({ runId: String(row.id), attemptId: String(row.owner_attempt) })),
      runState: async (runId) => {
        const row = db.prepare("SELECT status, owner_runtime FROM studio_runs WHERE id = ?").get(runId);
        return row === undefined ? undefined : { status: String(ownField(row, "status")), ownerRuntime: row.owner_runtime === null ? null : String(row.owner_runtime) };
      }
    };
  }

  async issueAdmissionTicket(given: AdmissionTicketIssue): Promise<AdmissionTicketIssued> { return issueAdmissionTicket(this.db, given); }
  async cancelAdmissionTicket(given: AdmissionTicketKey): Promise<boolean> { return cancelAdmissionTicket(this.db, given); }
  async settleAdmissionTicket(given: AdmissionTicketKey & { readonly accepted: boolean }): Promise<boolean> { return settleAdmissionTicket(this.db, given); }
  async pendingAdmissionTickets(deploymentId: string) { return pendingAdmissionTickets(this.db, deploymentId); }
  async closeRevisionBarrier(given: RevisionBarrierClose): Promise<RevisionBarrierClosed> { return closeRevisionBarrier(this.db, given); }
  async releaseRevisionBarrier(given: { readonly deploymentId: string; readonly switchId: string }): Promise<boolean> { return releaseRevisionBarrier(this.db, given); }
  async completeRevisionBarrier(given: { readonly deploymentId: string; readonly switchId: string }): Promise<RevisionBarrierCompletion> { return completeRevisionBarrier(this.db, given); }

  async readDeploymentControl(deploymentId: string): Promise<DeploymentControl | undefined> { return readDeploymentControl(this.db, deploymentId); }
  async readDeploymentControlWrite(deploymentId: string, operationId: string): Promise<number | undefined> { return readDeploymentControlWrite(this.db, deploymentId, operationId); }
  async assertDeploymentRunning(deploymentId: string): Promise<void> { assertDeploymentRunning(this.db, deploymentId); }
  async writeDeploymentControl(given: DeploymentControlWrite): Promise<DeploymentControlResult> { return writeDeploymentControl(this.db, given); }
  async enrollStopCancellation(given: StopCancellationEnrollment) { return enrollStopCancellation(this.db, given); }
  async settleStopCancellation(given: StopCancellationKey): Promise<boolean> { return settleStopCancellation(this.db, given); }
  async pendingStopCancellations(deploymentId: string) { return pendingStopCancellations(this.db, deploymentId); }

  async declareRevisionSidecars(runtime: RuntimeIdentity, sidecars: readonly string[]): Promise<void> { declareRevisionSidecars(this.db, runtime, sidecars); }
  async readRevisionDrain(deploymentId: string, runtime: RuntimeIdentity): Promise<RevisionDrainState> { return readRevisionDrain(this.db, deploymentId, runtime); }
  async revisionOverlapEligibility(deploymentId: string, runtimes: readonly RuntimeIdentity[]): Promise<RevisionOverlapEligibility> { return revisionOverlapEligibility(this.db, deploymentId, runtimes); }

  async readRevisionEvidence(deploymentId: string): Promise<RevisionEvidence> { return readRevisionEvidence(this.db, deploymentId); }
  async recordRevisionRecovery(given: RevisionRecoveryInput): Promise<RevisionRecoveryRecorded> { return recordRevisionRecovery(this.db, given); }
  async recoverRevisionOwner(given: RevisionRecoveryInput & { readonly observedControlVersion: number }): Promise<RevisionOwnerRecovery> { return recoverRevisionOwner(this.db, given); }

  revisionCorePort(): RevisionCorePort { return revisionCorePort({ location: this.location, sqlite: this.db }); }
}

/** Where a Postgres store lives, for its value-free id only: never the URL, a user or a password. */
export interface PostgresRevisionLedgerLocation { readonly host: string; readonly port: number; readonly database: string }

/**
 * The ledger of a store whose run path is on Postgres: the gates of runs/postgres-revision-*.ts on the pool of the schema that
 * holds the runs. Every gate is one transaction that takes the deployment's revision lock first.
 */
export class PostgresRevisionLedger implements RevisionLedger {
  readonly kind = "postgres" as const;
  readonly ownership: RevisionLedgerOwnership;
  readonly stopRuns: RevisionLedgerStopRuns;

  constructor(private readonly pool: PostgresPool, private readonly location: PostgresRevisionLedgerLocation, private readonly schema = "omega_studio") {
    const gates = new PostgresRevisionOwnership(pool);
    this.ownership = {
      register: async (identity, milliseconds) => gates.register(identity, milliseconds),
      renew: async (identity, sequence, milliseconds) => gates.renew(identity, sequence, milliseconds),
      revoke: async (identity, sequence) => gates.revoke(identity, sequence),
      activate: async (identity, generation, sequence, registerMilliseconds, election) => gates.activate(identity, generation, sequence, registerMilliseconds, election),
      installFloor: async (anchor, ticket) => gates.installFloor(anchor, ticket),
      replaceTicket: async (anchor, previous, next) => gates.replaceTicket(anchor, previous, next),
      hasRetiredLease: async (identity) => (await query(pool, "read runtime lease retirement",
        `SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND (phase = 'revoked' OR expires_at <= ${NOW_MS})`, [runtimeKey(identity)])).rows[0] !== undefined,
      activeRuntime: async (deploymentId, revision) => gates.activeRuntime(deploymentId, revision),
      assertCurrentAdmission: async (identity) => {
        const runtime = copyRuntimeIdentity(identity);
        await revisionGate(pool, "check the current admission", runtime.deploymentId, (sql) => gates.assertCurrentAdmission(sql, runtime));
      },
      assertAdmission: async (identity, generation) => { await gates.withAdmission(identity, generation, () => undefined); },
      observe: async (identity, sequence) => {
        const key = runtimeKey(identity);
        return revisionGate(pool, "observe a runtime", identity.deploymentId, async (sql) => {
          if ((await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND sequence = $2 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`, [key, sequence])).rows[0] === undefined) {
            throw new Error("Revision ownership lost");
          }
          const row = (await sql("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [identity.deploymentId])).rows[0];
          return { currentIdentity: row === undefined ? undefined : String(row.identity), currentAdmissionGeneration: row === undefined ? undefined : Number(row.generation) };
        });
      },
      standing: async (identity, generation) => {
        const key = runtimeKey(identity);
        return revisionGate(pool, "read a runtime's standing", identity.deploymentId, async (sql) => {
          const lease = (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase = 'active' AND expires_at > ${NOW_MS}`, [key])).rows[0];
          const row = (await sql("SELECT generation, identity FROM studio_admission WHERE deployment_id = $1", [identity.deploymentId])).rows[0];
          return lease !== undefined && row?.identity === key && Number(row.generation) === generation ? "current" : "superseded";
        });
      }
    };
    this.stopRuns = {
      runningUnderOtherRuntimes: async (runtime) => (await query(pool, "read the running attempts", `SELECT id FROM studio_runs WHERE status = 'running' AND owner_attempt IS NOT NULL
        AND owner_runtime IS NOT NULL AND owner_runtime <> $1`, [runtimeKey(runtime)])).rows.map((row) => String(row.id)),
      runningAttempts: async (deploymentId) => (await query(pool, "read the running attempts", `SELECT id, owner_attempt FROM studio_runs WHERE status = 'running' AND owner_attempt IS NOT NULL
        AND owner_runtime IS NOT NULL AND (owner_runtime::jsonb ->> 'deploymentId') = $1`, [deploymentId])).rows
        .map((row) => ({ runId: String(row.id), attemptId: String(row.owner_attempt) })),
      runState: async (runId) => {
        const row = (await query(pool, "read a run", "SELECT status, owner_runtime FROM studio_runs WHERE id = $1", [runId])).rows[0];
        return row === undefined ? undefined : { status: String(ownField(row, "status")), ownerRuntime: row.owner_runtime === null ? null : String(row.owner_runtime) };
      }
    };
  }

  async issueAdmissionTicket(given: AdmissionTicketIssue): Promise<AdmissionTicketIssued> { return ticketGates.issueAdmissionTicket(this.pool, given); }
  async cancelAdmissionTicket(given: AdmissionTicketKey): Promise<boolean> { return ticketGates.cancelAdmissionTicket(this.pool, given); }
  async settleAdmissionTicket(given: AdmissionTicketKey & { readonly accepted: boolean }): Promise<boolean> { return ticketGates.settleAdmissionTicket(this.pool, given); }
  async pendingAdmissionTickets(deploymentId: string) { return ticketGates.pendingAdmissionTickets(this.pool, deploymentId); }
  async closeRevisionBarrier(given: RevisionBarrierClose): Promise<RevisionBarrierClosed> { return ticketGates.closeRevisionBarrier(this.pool, given); }
  async releaseRevisionBarrier(given: { readonly deploymentId: string; readonly switchId: string }): Promise<boolean> { return ticketGates.releaseRevisionBarrier(this.pool, given); }
  async completeRevisionBarrier(given: { readonly deploymentId: string; readonly switchId: string }): Promise<RevisionBarrierCompletion> { return ticketGates.completeRevisionBarrier(this.pool, given); }

  async readDeploymentControl(deploymentId: string): Promise<DeploymentControl | undefined> { return controlGates.readDeploymentControl(this.pool, deploymentId); }
  async readDeploymentControlWrite(deploymentId: string, operationId: string): Promise<number | undefined> { return controlGates.readDeploymentControlWrite(this.pool, deploymentId, operationId); }
  async assertDeploymentRunning(deploymentId: string): Promise<void> { return controlGates.assertDeploymentRunning(this.pool, deploymentId); }
  async writeDeploymentControl(given: DeploymentControlWrite): Promise<DeploymentControlResult> { return controlGates.writeDeploymentControl(this.pool, given); }
  async enrollStopCancellation(given: StopCancellationEnrollment) { return controlGates.enrollStopCancellation(this.pool, given); }
  async settleStopCancellation(given: StopCancellationKey): Promise<boolean> { return controlGates.settleStopCancellation(this.pool, given); }
  async pendingStopCancellations(deploymentId: string) { return controlGates.pendingStopCancellations(this.pool, deploymentId); }

  async declareRevisionSidecars(runtime: RuntimeIdentity, sidecars: readonly string[]): Promise<void> { return drainGates.declareRevisionSidecars(this.pool, runtime, sidecars); }
  async readRevisionDrain(deploymentId: string, runtime: RuntimeIdentity): Promise<RevisionDrainState> { return drainGates.readRevisionDrain(this.pool, deploymentId, runtime); }
  async revisionOverlapEligibility(deploymentId: string, runtimes: readonly RuntimeIdentity[]): Promise<RevisionOverlapEligibility> { return drainGates.revisionOverlapEligibility(this.pool, deploymentId, runtimes); }

  async readRevisionEvidence(deploymentId: string): Promise<RevisionEvidence> { return readPostgresRevisionEvidence(this.pool, deploymentId); }
  async recordRevisionRecovery(given: RevisionRecoveryInput): Promise<RevisionRecoveryRecorded> { return recoveryGates.recordRevisionRecovery(this.pool, given); }
  async recoverRevisionOwner(given: RevisionRecoveryInput & { readonly observedControlVersion: number }): Promise<RevisionOwnerRecovery> { return recoveryGates.recoverRevisionOwner(this.pool, given); }

  revisionCorePort(): RevisionCorePort { return postgresRevisionCorePort({ pool: this.pool, ...this.location }); }

  /** Applies any migration the schema lacks; the ledger of a store opened with `migrate: false` calls this only where it has none yet. */
  async migrate(): Promise<void> { await migratePostgresRunStore(this.pool, this.schema); }

  /** Whether the schema holds the ledger yet: a store that was never opened has none, and reading it initializes nothing. */
  async initialized(): Promise<boolean> {
    return (await query(this.pool, "check for the revision ledger", "SELECT to_regclass('studio_admission') IS NOT NULL AS present")).rows[0]?.present === true;
  }
}

/** A Postgres ledger that owns its pool, ended by `close()`. */
export type OpenedPostgresRevisionLedger = PostgresRevisionLedger & { close(): Promise<void> };

/**
 * Opens the ledger of the run store at `url` (schema `omega_studio` unless given) on its own small pool, applying any migration the
 * schema lacks (unless `migrate` is false: a read-only look at what a store already holds). The URL is used to connect only; the ledger keeps its host, port and database name for the store's value-free id.
 */
export async function openPostgresRevisionLedger(url: string, options: { readonly schema?: string; readonly max?: number; readonly migrate?: boolean } = {}): Promise<OpenedPostgresRevisionLedger> {
  let location: PostgresRevisionLedgerLocation;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("scheme");
    location = { host: parsed.hostname, port: parsed.port === "" ? 5432 : Number(parsed.port), database: decodeURIComponent(parsed.pathname.replace(/^\//, "")) };
  } catch {
    throw new Error("The run store URL must be a postgres:// or postgresql:// URL.");
  }
  const schema = postgresSchemaName(options.schema ?? "omega_studio");
  const pool = await openPostgresPool(url, schema, options.max ?? 4);
  try {
    if (options.migrate !== false) await migratePostgresRunStore(pool, schema);
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  let closed = false;
  return Object.assign(new PostgresRevisionLedger(pool, location, schema), { close: async () => { if (!closed) { closed = true; await pool.end(); } } });
}
