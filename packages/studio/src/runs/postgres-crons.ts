// Crons on the Postgres run store: the same store as runs/crons.ts (StudioCronStore), with its rows in the database every
// server on a run store URL shares, so a cron one server creates is listed and fired by another, and one scheduled time
// fires once however many servers run the loop.
//
// - A firing is CLAIMED in one transaction: the write that moves the cron's next time on only while the row still names the time
//   being claimed, and the insert of the firing under its cron and scheduled time. A second server's claim of the same time waits
//   on the row, re-reads it, finds the time moved on and claims nothing.
// - Every write of a cron or a firing is one transaction. A managed owner (a store given its runtime) makes it in the revision
//   gate: claims, skips and the schedule's own writes under the deployment's CURRENT admission, so a revision that lost its lease or was
//   displaced writes nothing; the writes that settle a firing the revision already holds (settle, rebind, recover, cleanup) under a live
//   lease, which a draining revision still has. A gate is one transaction under the deployment's revision lock and holds no other gate.
//   The process heartbeat is not a revision's fact (it says only that a process is running) and is written outside any gate.
// - The run a firing starts is started by the server's own run start, which writes it through the run store; this store holds the
//   firing, never the run. Its cleanup reads the runs, links and idempotency keys of the same schema.
//
// Methods answer with promises; the loop and the routes await every call (crons.ts StudioCronStoreLike).

import { createId, type WorkflowRunStore } from "@omega/core";
import {
  parseStudioCronUpdate, STUDIO_CRON_LIMIT, StudioCronError, studioCronLimitSentence, type JsonValue
} from "@omega/studio-protocol";
import { serveScopedReservation, admitServeKey, idempotencyFingerprint, idempotencyKeyOf } from "../threads/idempotency.js";
import { runtimeKey, type RuntimeIdentity } from "../store/revision-ownership.js";
import { checkRevisionWork, requireRevisionOverlap } from "../store/revision-work.js";
import {
  studioCronIdempotencyKey, type StudioCronClaimant, type StudioCronCreateInput, type StudioCronFireOutcome, type StudioCronFiring, type StudioCronFiringRecord, type StudioCronRow,
  type StudioCronStoreLike
} from "./crons.js";
import { cronFromRow, iso, isoOrNull, nextBefore, planCronUpdate, planSkipMissed, validateCronCreateRequest } from "./crons-shared.js";
import type { RevisionCronClaim, RevisionCronClaimResult, RevisionCronFence } from "./revision-crons.js";
import { NOW_MS, query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { revisionGate } from "./postgres-revision-lock.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { insertRevisionWork } from "./postgres-revision-work.js";
import type { PostgresStudioWriteKeyStore } from "./postgres-run-keys.js";
import type { IncomingHttpHeaders } from "node:http";

/** A claim with no run after this long is settled from its Idempotency-Key (the server stopped between claim and start). */
const UNSETTLED_MS = 10 * 60_000;
/** A process whose heartbeat is older than this has stopped; the scheduler writes one every tick. */
const PROCESS_LIVE_MS = 30_000;
const LATE_MS = 60_000;
const TERMINAL = "('succeeded', 'failed', 'refused', 'cancelled')";

/** What a cron store on Postgres is opened with. */
export interface PostgresStudioCronOptions {
  /** Epoch ms (default Date.now). */
  readonly clock?: () => number;
  /** Core's run records, which a completion cleanup asks for a run's saved status. */
  readonly runs?: Pick<WorkflowRunStore, "get">;
  /** The Idempotency-Key a firing's run start carries (a delegated schedule's is its creator's own). */
  readonly firingKey?: (row: StudioCronRow, key: string) => string;
  /** Who this server is across restarts: each claim names this server and process. */
  readonly claimant?: StudioCronClaimant;
  /** A managed revision's runtime: every write is made in the revision gate. Absent: a plain transaction. */
  readonly runtime?: RuntimeIdentity;
}

/** The writes of one open transaction, for a keyed write that makes them together with its key. */
export interface StudioCronTransaction {
  create(input: StudioCronCreateInput): Promise<StudioCronRow>;
  delete(id: string): Promise<boolean>;
}

/** A request whose answer is stored under its Idempotency-Key (the front scoped the key for its user: `serveScoped`). */
export interface StudioCronKeyedRequest {
  readonly headers: IncomingHttpHeaders;
  readonly serveScoped: boolean;
  readonly method: string;
  readonly path: string;
  readonly body: JsonValue;
}

class Refused extends Error {
  constructor(readonly reason: "taken" | "duplicate" | "stopped") { super(reason); }
}

const lost = (): never => { throw new Error("Revision ownership lost"); };

function row(found: Record<string, unknown> | undefined): StudioCronRow | undefined {
  return found === undefined ? undefined : cronFromRow(found);
}

export class PostgresStudioCronStore implements StudioCronStoreLike {
  private readonly clock: () => number;
  private readonly firingKey: (row: StudioCronRow, key: string) => string;
  private readonly ownership: PostgresRevisionOwnership;

  constructor(private readonly pool: PostgresPool, private readonly writeKeys: PostgresStudioWriteKeyStore, private readonly options: PostgresStudioCronOptions = {}) {
    this.clock = options.clock ?? Date.now;
    this.firingKey = options.firingKey ?? ((_row, key) => key);
    this.ownership = new PostgresRevisionOwnership(pool);
  }

  /**
   * One write transaction at the schedule's own level: the managed owner's current-admission gate (a revision without its lease, or no
   * longer the deployment's admission, writes nothing), else a plain transaction.
   */
  private write<T>(operation: string, body: (sql: Transact) => Promise<T>): Promise<T> {
    const { runtime } = this.options;
    return runtime === undefined ? transaction(this.pool, operation, body) : this.ownership.withCurrentAdmission(runtime, body);
  }

  /**
   * One write transaction for a firing the owner already holds: the managed owner's revision gate under a live lease (active or draining), so
   * a revision that is being displaced still settles what it started, and one whose lease is gone does not.
   */
  private writeHeld<T>(operation: string, body: (sql: Transact) => Promise<T>): Promise<T> {
    const { runtime } = this.options;
    if (runtime === undefined) return transaction(this.pool, operation, body);
    return revisionGate(this.pool, operation, runtime.deploymentId, async (sql) => {
      await assertLiveLease(sql, runtimeKey(runtime));
      return body(sql);
    });
  }

  private read(operation: string, text: string, values: readonly unknown[] = []) {
    return query(this.pool, operation, text, values);
  }

  /** Adds a cron, firing first at its schedule's next time after now; refused with 409 `cron_limit` past the limit. */
  create(input: StudioCronCreateInput): Promise<StudioCronRow> {
    try { validateCronCreateRequest(input.request); } catch (error) { return Promise.reject(error); }
    return this.write("create a cron", (sql) => this.createIn(sql, input));
  }

  private async createIn(sql: Transact, input: StudioCronCreateInput): Promise<StudioCronRow> {
    // Keyed HTTP creates enter here directly, inside the transaction.
    validateCronCreateRequest(input.request);
    const now = this.clock();
    const id = createId("cron");
    const at = iso(now);
    // Creates queue on one lock, so the limit holds however many servers create at once.
    await sql("SELECT pg_advisory_xact_lock(hashtext($1))", ["omega-studio-crons"]);
    const count = Number((await sql("SELECT COUNT(*) AS n FROM studio_crons")).rows[0]?.n ?? 0);
    if (count >= STUDIO_CRON_LIMIT) throw new StudioCronError("cron_limit", studioCronLimitSentence(count), 409, { limit: STUDIO_CRON_LIMIT });
    const tenant = Object.hasOwn(input, "dispatchTenant") ? input.dispatchTenant : undefined, body = JSON.stringify(input.request);
    const creatorScope = Object.hasOwn(input, "scope") ? input.scope : undefined;
    // A scheduler from before delegation cannot see the request or run it with deployment authority.
    // Invalid breakpoints also survive any legacy PATCH of input/metadata.
    await sql(`INSERT INTO studio_crons (id, thread_id, entry_id, schedule, timezone, request_json, paused, next_run_at, created_at, created_by, updated_at, dispatch_tenant, dispatch_request, owner_json, enabled_at, thread_stamp_json, creator_scope)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`, [
      id, input.threadId, input.entryId, input.schedule.expression, input.schedule.timezone, tenant === undefined ? body : '{"breakpoints":false}',
      input.paused === true, isoOrNull(nextBefore(input.schedule, now, input.request)), at, input.createdBy, at, tenant ?? null, tenant === undefined ? null : body,
      Object.hasOwn(input, "owner") && input.owner !== undefined ? JSON.stringify(input.owner) : null, input.paused === true ? null : at,
      Object.hasOwn(input, "threadStamp") && input.threadStamp !== undefined ? JSON.stringify(input.threadStamp) : null,
      creatorScope === undefined || Object.keys(creatorScope).length === 0 ? null : JSON.stringify(creatorScope)
    ]);
    return row((await sql("SELECT * FROM studio_crons WHERE id = $1", [id])).rows[0])!;
  }

  /**
   * Runs `write` and the answer's Idempotency-Key in ONE transaction (the managed owner's gate, or a plain one): a replay of the key runs nothing
   * and answers what the first request did; a write that throws leaves neither the write nor the key behind.
   */
  async keyed<T extends JsonValue>(request: StudioCronKeyedRequest, status: number, write: (tx: StudioCronTransaction) => Promise<T>):
  Promise<{ readonly status: number; readonly body: T; readonly replayed: boolean }> {
    // Admit the key exactly as Studio's HTTP server does: reserved forms only when serve scoped this user's key.
    const keyHeaders: IncomingHttpHeaders = { "idempotency-key": request.headers["idempotency-key"], ...(request.serveScoped ? { "x-omega-serve-scoped-key": "1" } : {}) };
    admitServeKey(keyHeaders, true);
    const key = idempotencyKeyOf(keyHeaders);
    const inside = (sql: Transact) => write(this.within(sql));
    if (key === undefined) return { status, body: await this.write("write a cron", inside), replayed: false };
    const { runtime } = this.options;
    return this.writeKeys.atomic(key, idempotencyFingerprint(request.method, request.path, request.body), status, inside,
      runtime === undefined ? undefined : (body) => this.ownership.withCurrentAdmission(runtime, body));
  }

  private within(sql: Transact): StudioCronTransaction {
    return { create: (input) => this.createIn(sql, input), delete: async (id) => (await sql("DELETE FROM studio_crons WHERE id = $1", [id])).rowCount === 1 };
  }

  async get(id: string): Promise<StudioCronRow | undefined> {
    return row((await this.read("read a cron", "SELECT * FROM studio_crons WHERE id = $1", [id])).rows[0]);
  }

  /** Every cron, oldest first. */
  async list(): Promise<StudioCronRow[]> {
    return (await this.read("list crons", "SELECT * FROM studio_crons ORDER BY created_at ASC, id ASC")).rows.map(cronFromRow);
  }

  async count(): Promise<number> {
    return Number((await this.read("count crons", "SELECT COUNT(*) AS n FROM studio_crons")).rows[0]?.n ?? 0);
  }

  /** Pauses or resumes a cron; undefined when there is none. */
  setPaused(id: string, paused: boolean): Promise<StudioCronRow | undefined> {
    return this.update(id, { paused });
  }

  /** Applies a checked partial update in one transaction, under the cron's row lock; never changes a firing record or exposes the run input. */
  update(id: string, patch: ReturnType<typeof parseStudioCronUpdate>): Promise<StudioCronRow | undefined> {
    const update = parseStudioCronUpdate(patch);
    const now = this.clock();
    return this.write("update a cron", async (sql) => {
      const found = row((await sql("SELECT * FROM studio_crons WHERE id = $1 FOR UPDATE", [id])).rows[0]);
      if (found === undefined) return undefined;
      const plan = planCronUpdate(found, update, now);
      if (plan.unchanged) return found;
      const { schedule, request, paused, next, missed } = plan;
      await sql(`UPDATE studio_crons SET schedule = $1, timezone = $2, ${Object.hasOwn(found, "dispatchTenant") ? "dispatch_request" : "request_json"} = $3, paused = $4::boolean,
        next_run_at = $5, updated_at = $6,
        last_skipped_at = CASE WHEN $7::text IS NOT NULL AND (last_skipped_at IS NULL OR last_skipped_at < $7::text) THEN $7::text ELSE last_skipped_at END,
        enabled_at = COALESCE(enabled_at, CASE WHEN $4::boolean = false THEN $8::text ELSE NULL END)
        WHERE id = $9`, [schedule.expression, schedule.timezone, JSON.stringify(request), paused, next, iso(now), missed, iso(now), id]);
      return row((await sql("SELECT * FROM studio_crons WHERE id = $1", [id])).rows[0]);
    });
  }

  /** Deletes a cron; false when there was none. Its firing records stay until they age out. */
  delete(id: string): Promise<boolean> {
    return this.write("delete a cron", async (sql) => (await sql("DELETE FROM studio_crons WHERE id = $1", [id])).rowCount === 1);
  }

  /** Unpaused crons whose next time has come by `now`, earliest first. */
  async due(now: number): Promise<StudioCronRow[]> {
    return (await this.read("read the due crons", `SELECT * FROM studio_crons WHERE paused = false AND next_run_at IS NOT NULL AND next_run_at <= $1
      ORDER BY next_run_at ASC, id ASC`, [iso(now)])).rows.map(cronFromRow);
  }

  /**
   * Claims the firing at the cron's next time, moving its next time to `next`, in one transaction whose first write applies only while the row
   * still names that time; records the firing. Undefined when another claim (another server, an earlier tick) got there first, or the cron was
   * paused or deleted meanwhile.
   */
  async claim(found: StudioCronRow, next: number | null): Promise<StudioCronFiring | undefined> {
    if (found.nextRunAt === null) return undefined;
    const scheduledAt = found.nextRunAt;
    const idempotencyKey = this.firingKey(found, studioCronIdempotencyKey(found.id, scheduledAt));
    const at = iso(this.clock());
    const { claimant } = this.options;
    return this.write("claim a cron firing", async (sql) => {
      const moved = (await sql("UPDATE studio_crons SET next_run_at = $1, updated_at = $2 WHERE id = $3 AND paused = false AND next_run_at = $4",
        [isoOrNull(next), at, found.id, scheduledAt])).rowCount;
      if (moved !== 1) return undefined;
      const policy = found.request.newThread === true && found.threadId === null ? found.request.onRunCompleted : undefined;
      const recorded = (await sql(`INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, run_id, state, reason, created_at, on_run_completed, claimant)
        VALUES ($1, $2, $3, NULL, 'claimed', NULL, $4, $5, $6) ON CONFLICT (cron_id, scheduled_at) DO NOTHING`,
      [found.id, scheduledAt, idempotencyKey, at, policy === "keep" || policy === "delete" ? policy : null,
        claimant === undefined ? null : `${claimant.server}/${claimant.process}`])).rowCount;
      return recorded === 1 ? { cron: found, scheduledAt, idempotencyKey } : undefined;
    });
  }

  /**
   * The claim above, fenced by revision admission at exactly the generation the claimer was admitted at and reserved as accepted work in
   * the same transaction. Any refusal rolls all of it back, so the firing stays claimable. A legacy claim of this cron not yet settled blocks
   * its overlap claims.
   */
  async claimForRevision(found: StudioCronRow, next: number | null, given: RevisionCronClaim): Promise<RevisionCronClaimResult> {
    requireRevisionOverlap();
    const scheduledAt = found.nextRunAt;
    const idempotencyKey = this.firingKey(found, studioCronIdempotencyKey(found.id, found.nextRunAt ?? ""));
    const at = iso(this.clock());
    const work = checkRevisionWork({ deploymentId: given.runtime.deploymentId, runId: given.runId, runtime: given.runtime, admittedGeneration: given.admittedGeneration,
      attemptId: given.attemptId, revisionDigest: given.revisionDigest, request: { kind: "cron", cronId: found.id, scheduledAt, idempotencyKey, request: found.request },
      ...(found.threadId === null ? {} : { threadId: found.threadId }) });
    if (scheduledAt === null) return { claimed: false, reason: "taken" };
    try {
      return await this.ownership.withAdmission(work.input.runtime, work.input.admittedGeneration, async (sql): Promise<RevisionCronClaimResult> => {
        if ((await sql("SELECT 1 FROM studio_cron_firings WHERE cron_id = $1 AND state = 'claimed' AND owner_runtime IS NULL LIMIT 1", [found.id])).rows[0] !== undefined) {
          return { claimed: false, reason: "legacy_claim" };
        }
        const moved = (await sql("UPDATE studio_crons SET next_run_at = $1, updated_at = $2 WHERE id = $3 AND paused = false AND next_run_at = $4",
          [isoOrNull(next), at, found.id, scheduledAt])).rowCount;
        if (moved !== 1) return { claimed: false, reason: "taken" };
        const policy = found.request.newThread === true && found.threadId === null ? found.request.onRunCompleted : undefined;
        const recorded = (await sql(`INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, run_id, state, reason, created_at, on_run_completed,
          owner_runtime, admitted_generation, reserved_run_id) VALUES ($1, $2, $3, NULL, 'claimed', NULL, $4, $5, $6, $7, $8) ON CONFLICT (cron_id, scheduled_at) DO NOTHING`,
        [found.id, scheduledAt, idempotencyKey, at, policy === "keep" || policy === "delete" ? policy : null, work.runtimeKey, given.admittedGeneration, given.runId])).rowCount;
        if (recorded !== 1) throw new Refused("taken"); // A record for this time already exists: undo the advance, never take it.
        const reservation = await insertRevisionWork(sql, work);
        if (!reservation.reserved) throw new Refused(reservation.reason);
        return { claimed: true, firing: { cron: found, scheduledAt, idempotencyKey }, runId: given.runId, acceptedAt: reservation.acceptedAt };
      });
    } catch (error) {
      if (error instanceof Refused) return { claimed: false, reason: error.reason };
      throw error;
    }
  }

  /**
   * The claimed overlap firings `runtime` carries on, to dispatch, in one gate proving a live lease: its own, and the same code's (`revisionDigest`)
   * whose owner's lease ended, which it takes over (firing and work owner move, the dead lease is revoked). Never a live owner's or another code's.
   * A firing whose reserved run exists is settled to it instead.
   */
  async recoverRevisionFirings(runtime: RuntimeIdentity, revisionDigest: string): Promise<StudioCronFiring[]> {
    requireRevisionOverlap();
    const key = runtimeKey(runtime);
    const found = await revisionGate(this.pool, "recover cron firings", runtime.deploymentId, async (sql) => {
      await assertLiveLease(sql, key);
      const rows = (await sql(`SELECT f.cron_id, f.scheduled_at, f.idempotency_key, f.reserved_run_id, f.owner_runtime,
          EXISTS (SELECT 1 FROM studio_runs r WHERE r.id = f.reserved_run_id) AS started
        FROM studio_cron_firings f JOIN studio_revision_work w ON w.run_id = f.reserved_run_id
        WHERE f.state = 'claimed' AND f.reserved_run_id IS NOT NULL AND w.deployment_id = $1 AND w.state = 'queued'
        AND (f.owner_runtime = $2 OR (w.revision_digest = $3 AND NOT EXISTS (SELECT 1 FROM studio_runtime_leases l WHERE l.identity = f.owner_runtime
          AND l.phase IN ('prepared', 'active', 'draining') AND l.expires_at > ${NOW_MS}))) ORDER BY f.scheduled_at, f.cron_id`, [runtime.deploymentId, key, revisionDigest])).rows;
      for (const taken of rows) {
        if (taken.owner_runtime === key) continue;
        await sql("UPDATE studio_runtime_leases SET phase = 'revoked', sequence = sequence + 1 WHERE identity = $1 AND phase IN ('prepared', 'active', 'draining')", [String(taken.owner_runtime)]);
        await sql("UPDATE studio_cron_firings SET owner_runtime = $1 WHERE cron_id = $2 AND scheduled_at = $3", [key, String(taken.cron_id), String(taken.scheduled_at)]);
        await sql("UPDATE studio_revision_work SET runtime_identity = $1 WHERE run_id = $2", [key, String(taken.reserved_run_id)]);
      }
      return rows.map((taken) => ({ cronId: String(taken.cron_id), scheduledAt: String(taken.scheduled_at), idempotencyKey: String(taken.idempotency_key),
        reservedRunId: String(taken.reserved_run_id), started: taken.started === true }));
    });
    const out: StudioCronFiring[] = [];
    for (const one of found) {
      if (one.started) { await this.settle(one.cronId, one.scheduledAt, { runId: one.reservedRunId }); continue; }
      const cron = await this.get(one.cronId);
      if (cron !== undefined) out.push({ cron, scheduledAt: one.scheduledAt, idempotencyKey: one.idempotencyKey, reservedRunId: one.reservedRunId });
    }
    return out;
  }

  /**
   * A served overlap firing's run is named by Studio's own run start, not by its claim: moves `runtime`'s claimed firing from the run it reserved to the
   * run that started, in one gate proving a live lease, so it settles once; a run with accepted work of its own ends the reservation instead.
   */
  async rebindRevisionFiring(runtime: RuntimeIdentity, firing: StudioCronFiring, runId: string): Promise<void> {
    const reserved = firing.reservedRunId;
    if (reserved === undefined || reserved === runId) return;
    requireRevisionOverlap();
    const key = runtimeKey(runtime);
    await revisionGate(this.pool, "rebind a cron firing", runtime.deploymentId, async (sql) => {
      await assertLiveLease(sql, key);
      const moved = (await sql(`UPDATE studio_cron_firings SET reserved_run_id = $1 WHERE cron_id = $2 AND scheduled_at = $3 AND state = 'claimed' AND owner_runtime = $4
        AND reserved_run_id = $5`, [runId, firing.cron.id, firing.scheduledAt, key, reserved])).rowCount;
      if (moved !== 1) return;
      if ((await sql("SELECT 1 FROM studio_revision_work WHERE run_id = $1", [runId])).rows[0] === undefined) {
        await sql("UPDATE studio_revision_work SET run_id = $1 WHERE run_id = $2 AND state = 'queued'", [runId, reserved]);
      } else await sql(`UPDATE studio_revision_work SET state = 'cancelled', terminal_at = ${NOW_MS} WHERE run_id = $1 AND state = 'queued'`, [reserved]);
    });
  }

  /**
   * Skips the firings missed from the cron's next time to a minute before `now`: the latest becomes its last skipped time, and it fires next at its
   * first time after that. Applies only while the row still names the same next time; under revision overlap only current admission advances.
   */
  async skipMissed(found: StudioCronRow, now: number, fence?: RevisionCronFence): Promise<boolean> {
    if (found.nextRunAt === null) return false;
    const { next, missed } = planSkipMissed(found, now, LATE_MS);
    const skip = async (sql: Transact) => (await sql(`UPDATE studio_crons SET next_run_at = $1, last_skipped_at = $2, updated_at = $3
      WHERE id = $4 AND paused = false AND next_run_at = $5`, [next, missed, iso(now), found.id, found.nextRunAt])).rowCount === 1;
    if (fence === undefined) return this.write("skip missed cron firings", skip);
    requireRevisionOverlap();
    return this.ownership.withAdmission(fence.runtime, fence.admittedGeneration, skip);
  }

  /** Records what a claimed firing did: its run (the cron's last run), or why it started none (its last skipped time). */
  settle(cronId: string, scheduledAt: string, outcome: StudioCronFireOutcome): Promise<void> {
    const at = iso(this.clock());
    return this.writeHeld("settle a cron firing", async (sql) => {
      if ("runId" in outcome) {
        // An overlap firing settles only to the run it reserved.
        if ((await sql("SELECT 1 FROM studio_cron_firings WHERE cron_id = $1 AND scheduled_at = $2 AND reserved_run_id <> $3", [cronId, scheduledAt, outcome.runId])).rows[0] !== undefined) return;
        // A claimed firing takes the run. So does one that another replica settled skipped `not_started` while this process stalled past the liveness
        // window: the one start it made is recorded, marked `late_start`, and no second start is made. A firing settled any other way is left as it is.
        const started = (await sql(`UPDATE studio_cron_firings SET run_id = $1, state = 'started',
          reason = CASE WHEN state = 'skipped' THEN 'late_start' ELSE NULL END
          WHERE cron_id = $2 AND scheduled_at = $3 AND (state = 'claimed' OR (state = 'skipped' AND reason = 'not_started' AND run_id IS NULL))`,
        [outcome.runId, cronId, scheduledAt])).rowCount;
        if (started !== 1) return;
        await sql("UPDATE studio_crons SET last_run_at = $1, last_run_id = $2, updated_at = $3 WHERE id = $4 AND (last_run_at IS NULL OR last_run_at <= $1)",
          [scheduledAt, outcome.runId, at, cronId]);
        return;
      }
      const skipped = (await sql("UPDATE studio_cron_firings SET state = 'skipped', reason = $1 WHERE cron_id = $2 AND scheduled_at = $3 AND state = 'claimed'",
        [outcome.skipped, cronId, scheduledAt])).rowCount;
      if (skipped !== 1) return;
      // An overlap firing that started no run ends the work it reserved.
      await sql(`UPDATE studio_revision_work SET state = 'cancelled', terminal_at = ${NOW_MS} WHERE state = 'queued'
        AND run_id = (SELECT reserved_run_id FROM studio_cron_firings WHERE cron_id = $1 AND scheduled_at = $2)`, [cronId, scheduledAt]);
      await sql("UPDATE studio_crons SET last_skipped_at = $1, updated_at = $2 WHERE id = $3 AND (last_skipped_at IS NULL OR last_skipped_at <= $1)", [scheduledAt, at, cronId]);
    });
  }

  /**
   * Settles claims made before `before` that have no run yet, by their Idempotency-Key: the run it names started; no key at all means the run never
   * started (skipped). A key still without a run is a start under way and is left alone until the key expires.
   */
  async settleUnsettled(before: number): Promise<void> {
    // An overlap firing has no key of its own: its reserved work settles it, never this.
    await this.settleClaims((await this.read("read unsettled cron claims", `SELECT cron_id, scheduled_at, idempotency_key, run_id, cleanup_thread_id FROM studio_cron_firings
      WHERE state = 'claimed' AND created_at <= $1 AND reserved_run_id IS NULL`, [iso(before)])).rows, false);
  }

  /**
   * Settles, now, the claims an earlier process of this same server left: this server's process stopped between a claim and the start, so the start
   * is not under way. Claims of other servers, and of this process, are left to the usual window.
   */
  async settlePreviousIncarnations(): Promise<void> {
    const { claimant } = this.options;
    if (claimant === undefined) return;
    const { server, process } = claimant;
    const live = this.clock() - PROCESS_LIVE_MS;
    // The server part is matched exactly (the claimant is `<server>/<process>` and a process holds no `/`), so a server named like the start of
    // another's name settles nothing of it; a process with a recent heartbeat is a replica that is still running.
    await this.settleClaims((await this.read("read the claims of earlier processes", `SELECT cron_id, scheduled_at, idempotency_key, run_id, cleanup_thread_id FROM studio_cron_firings
      WHERE state = 'claimed' AND claimant <> $1 AND substr(claimant, 1, $2::integer) = $3 AND strpos(substr(claimant, $4::integer), '/') = 0
        AND substr(claimant, $5::integer) NOT IN (SELECT process FROM studio_cron_processes WHERE server = $6 AND seen_at > $7)`,
    [`${server}/${process}`, server.length + 1, `${server}/`, server.length + 2, server.length + 2, server, live])).rows, true);
  }

  /** Records that this process is running now: a replica that starts later leaves this process's claims to it. */
  async heartbeat(): Promise<void> {
    const { claimant } = this.options;
    if (claimant === undefined) return;
    await this.read("record a cron process", `INSERT INTO studio_cron_processes (process, server, seen_at) VALUES ($1, $2, $3)
      ON CONFLICT (process) DO UPDATE SET seen_at = excluded.seen_at`, [claimant.process, claimant.server, this.clock()]);
  }

  /** Removes this process's heartbeat on a clean stop, so a replica that starts after it settles its claims at once. */
  async releaseProcess(): Promise<void> {
    const { claimant } = this.options;
    if (claimant === undefined) return;
    await this.read("release a cron process", "DELETE FROM studio_cron_processes WHERE process = $1", [claimant.process]);
  }

  private async settleClaims(claims: ReadonlyArray<Record<string, unknown>>, ownerGone: boolean): Promise<void> {
    const now = iso(this.clock());
    for (const claim of claims) {
      // A delegated firing sent its creator's serve-scoped key with serve's marker, so Studio reserved it in the private form.
      const wire = String(claim.idempotency_key);
      const key = (await this.read("read a firing's key", "SELECT resource_id, expires_at FROM studio_idempotency WHERE key = $1",
        [wire.startsWith("p.v1.") ? serveScopedReservation(wire) : wire])).rows[0];
      const cronId = String(claim.cron_id);
      const scheduledAt = String(claim.scheduled_at);
      const runId = claim.run_id ?? key?.resource_id;
      if (typeof runId === "string") await this.settle(cronId, scheduledAt, { runId });
      else if (claim.cleanup_thread_id === null && (ownerGone || key === undefined || String(key.expires_at) <= now)) await this.settle(cronId, scheduledAt, { skipped: "not_started" });
    }
  }

  /** Saves the fresh thread before dispatch, independently of the run and link that retention may remove. */
  async recordCleanupThread(cronId: string, scheduledAt: string, threadId: string): Promise<void> {
    await this.writeHeld("record a cleanup thread", async (sql) => {
      await sql(`UPDATE studio_cron_firings SET cleanup_thread_id = $1
        WHERE cron_id = $2 AND scheduled_at = $3 AND on_run_completed = 'delete' AND cleanup_thread_id IS NULL`, [threadId, cronId, scheduledAt]);
    });
  }

  /** Persists terminal evidence before deleting; a failed delete is retried even if retention removes the run. */
  async cleanupThreads(remove: (threadId: string) => Promise<void>, report: (error: unknown) => void): Promise<void> {
    const terminal = (status: unknown) => status === "succeeded" || status === "failed" || status === "refused" || status === "cancelled";
    const window = iso(this.clock() - UNSETTLED_MS);
    // Age only schedules recovery of missing evidence; it never authorizes deletion.
    if ((await this.read("read pending cron cleanups", `SELECT 1 FROM studio_cron_firings WHERE state = 'claimed' AND on_run_completed = 'delete'
      AND cleanup_thread_id IS NOT NULL AND created_at <= $1 LIMIT 1`, [window])).rows[0] !== undefined) report(new Error("Cron cleanup pending: firing is not settled."));
    const pending = (await this.read("read the crons to clean up", `SELECT f.*, COALESCE(f.cleanup_thread_id, l.thread_id) AS thread_id FROM studio_cron_firings f
      LEFT JOIN studio_runs r ON r.id = f.run_id LEFT JOIN studio_run_links l ON l.run_id = f.run_id
      WHERE f.state = 'started' AND f.run_id IS NOT NULL AND f.on_run_completed = 'delete'
      AND f.cleaned_at IS NULL AND COALESCE(f.cleanup_thread_id, l.thread_id) IS NOT NULL
      AND (r.status IN ${TERMINAL} OR (r.id IS NULL AND (f.cleanup_ready_at IS NOT NULL OR f.created_at <= $1)))`, [window])).rows;
    for (const found of pending) {
      try {
        const threadId = String(found.thread_id);
        const ids = new Set((await this.read("read a thread's runs", "SELECT run_id FROM studio_run_links WHERE thread_id = $1", [threadId])).rows.map((link) => String(link.run_id)));
        if (typeof found.run_id === "string") ids.add(found.run_id);
        for (const id of ids) {
          const coreStatus = (await this.options.runs?.get(id))?.status;
          // Studio's current lifecycle (including cancellation) supersedes core's saved checkpoint.
          const own = (await this.read("read a run's status", "SELECT status FROM studio_runs WHERE id = $1", [id])).rows[0];
          const status = own !== undefined && Object.hasOwn(own, "status") ? own.status : coreStatus;
          if (status !== undefined && !terminal(status)) throw new Error("Cron cleanup pending: a thread run is nonterminal.");
          if (status === undefined && !(found.cleanup_ready_at !== null && id === found.run_id)) throw new Error("Cron cleanup pending: no terminal evidence for a thread run.");
        }
        await this.writeHeld("record cron cleanup evidence", async (sql) => {
          await sql("UPDATE studio_cron_firings SET cleanup_thread_id = $1, cleanup_ready_at = COALESCE(cleanup_ready_at, $2) WHERE cron_id = $3 AND scheduled_at = $4",
            [threadId, iso(this.clock()), String(found.cron_id), String(found.scheduled_at)]);
        });
        await remove(threadId);
        await this.writeHeld("record a cron cleanup", async (sql) => {
          await sql("UPDATE studio_cron_firings SET cleaned_at = $1 WHERE cron_id = $2 AND scheduled_at = $3", [iso(this.clock()), String(found.cron_id), String(found.scheduled_at)]);
        });
      } catch (error) { report(error); }
    }
  }

  /** Drops settled firing records made before `before`, but never pending completion cleanup. */
  async pruneFirings(before: number): Promise<void> {
    await this.writeHeld("prune cron firings", async (sql) => {
      await sql(`DELETE FROM studio_cron_firings WHERE created_at < $1 AND state <> 'claimed'
        AND (on_run_completed IS NULL OR on_run_completed <> 'delete' OR cleaned_at IS NOT NULL OR (state = 'skipped' AND cleanup_thread_id IS NULL))`, [iso(before)]);
    });
  }

  /** A cron's firing records, oldest first. */
  async firings(cronId: string): Promise<StudioCronFiringRecord[]> {
    return (await this.read("read a cron's firings", "SELECT * FROM studio_cron_firings WHERE cron_id = $1 ORDER BY scheduled_at ASC", [cronId])).rows.map((found): StudioCronFiringRecord => ({
      cronId: String(found.cron_id), scheduledAt: String(found.scheduled_at), idempotencyKey: String(found.idempotency_key),
      runId: typeof found.run_id === "string" ? found.run_id : null, state: String(found.state) as StudioCronFiringRecord["state"],
      reason: typeof found.reason === "string" ? found.reason : null,
      ...(found.on_run_completed === "keep" || found.on_run_completed === "delete" ? { onRunCompleted: found.on_run_completed } : {})
    }));
  }
}

/** Throws unless `key` holds an unexpired active or draining lease. */
async function assertLiveLease(sql: Transact, key: string | null): Promise<void> {
  if (key === null || (await sql(`SELECT 1 FROM studio_runtime_leases WHERE identity = $1 AND phase IN ('active', 'draining') AND expires_at > ${NOW_MS}`, [key])).rows[0] === undefined) lost();
}
