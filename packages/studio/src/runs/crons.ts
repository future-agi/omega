// Crons on a deployment: one concern, the dev store's record of each cron and the loop that fires them. A cron row
// holds its schedule, its time zone, the run request each firing sends, whether it is paused, when it fires next and
// who made it (a short digest of the token, never the token). The loop reads the rows on every tick: nothing is queued
// ahead in memory, so a restart loses nothing it would have fired.
//
// A firing is claimed in one write that moves the cron's next time on only if the row still names the time being
// claimed, and that records the firing under its cron and scheduled time. Two servers on one store, or one server
// restarted, never fire one scheduled time twice. The run starts after the claim, through the server's own start path
// (`fire`), with an Idempotency-Key named after the firing, so a second start of one firing returns the first run. A
// stop between the claim and the start loses that firing; it then shows as skipped. The run starts from the cron as it is
// when the start begins: a cron paused or deleted after the claim skips that firing (reason `paused` or `cron_deleted`), and an
// update made after the claim is the request the run takes. Each claim carries the process that made it (`<server>/<process>`):
// a server that starts again settles the claims its own earlier processes left at once, and a claim of another server keeps
// the ten-minute window below.
//
// A firing more than a minute late (the server was stopped, or busy) is skipped, and so are the firings a paused cron
// misses after it was first enabled; the cron shows the latest one as its last skipped time. The slots of a cron created
// paused that pass before its first resume were not due, so they are not reported. Deleting a thread deletes its crons through the
// table's foreign key (store/dev-store.ts).

import { createId, type WorkflowRunStore } from "@omega/core";
import {
  parseStudioCronSchedule, parseStudioCronUpdate, STUDIO_CRON_LIMIT, StudioCronError, studioCronLimitSentence,
  type JsonObject, type StudioCronSchedule, type StudioCronView
} from "@omega/studio-protocol";
import { changes, sqliteTransaction, sqliteWrite, type SqliteConnection } from "../store/sqlite.js";
import { cronFromRow, endOf, iso, isoOrNull, nextBefore, planCronUpdate, planSkipMissed, scheduleOf, validateCronCreateRequest } from "./crons-shared.js";
import { serveScopedReservation } from "../threads/idempotency.js";
import { isStudioDeploymentStopped } from "../deployment-stop-effects.js";
import { claimRevisionCronFiring, fenceRevisionCron, rebindRevisionCronFiring, recoverRevisionCronFirings, type RevisionCronClaim, type RevisionCronClaimResult, type RevisionCronFence } from "./revision-crons.js";
import { revisionOverlapEnabled } from "../store/revision-work.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";

// Re-exported for the CLI (`omega deploy cron`), which checks a schedule and prints views without the protocol package.
export {
  parseStudioCronSchedule, studioCronCreatedBy, StudioCronError, STUDIO_CRON_DEFAULT_TIMEZONE, STUDIO_CRON_LIMIT, STUDIO_CRON_SENTENCES,
  type StudioCronDeleted, type StudioCronList, type StudioCronView
} from "@omega/studio-protocol";

/** How late a firing may start and still be on time; a later one is skipped. */
export const STUDIO_CRON_LATE_MS = 60_000;
/** A claim with no run after this long is settled from its Idempotency-Key (the server stopped between claim and start). */
const UNSETTLED_MS = 10 * 60_000;
/** A process whose heartbeat is older than this has stopped; the scheduler writes one every tick (one second). */
const PROCESS_LIVE_MS = 30_000;
/** Firing records are kept as long as runs are (30 days, store/retention.ts). */
const FIRINGS_KEPT_MS = 30 * 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
const TICK_MS = 1_000;

/** A stored cron, including its run request, schedule, pause state and latest firing details. */
export interface StudioCronRow {
  readonly id: string;
  readonly threadId: string | null;
  readonly entryId: string;
  /** The schedule as it was given (alias or five fields). */
  readonly schedule: string;
  readonly timezone: string;
  /** The run request and optional newThread/onRunCompleted controls. Never shown; strip controls before dispatch. */
  readonly request: JsonObject;
  readonly paused: boolean;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly lastRunId: string | null;
  readonly lastSkippedAt: string | null;
  readonly createdAt: string;
  readonly createdBy: string;
  /** Deployment tenant that authorized a dispatch-owned schedule (absent for legacy crons). */
  readonly dispatchTenant?: string;
  /** Server-stamped owner metadata from an authorization handler's `crons:create` allow (null for legacy or unstamped crons). Never shown in a view. */
  readonly owner: Readonly<Record<string, string>> | null;
  /** The creator's threads-side stamp a newThread cron sends as x-omega-thread-stamp when a firing creates its thread (null for none). Never shown in a view. */
  readonly threadStamp: Readonly<Record<string, string>> | null;
  /** The authorization scope its creator had (omega serve), server-owned and never taken from a request body; absent for an unscoped creator. Separate from `owner` and `threadStamp`. */
  readonly scope?: Readonly<Record<string, string>>;
  readonly updatedAt: string;
  /** When the cron was first enabled; null for a cron created paused that has not been resumed. */
  readonly enabledAt: string | null;
}

/** The server and the process of it that makes claims: a restart keeps `server` and takes a new `process`. */
export interface StudioCronClaimant {
  readonly server: string;
  readonly process: string;
}

/** The thread, entry, parsed schedule, run request and creator identifier used to create a stored cron. */
export interface StudioCronCreateInput {
  readonly threadId: string | null;
  readonly entryId: string;
  readonly schedule: StudioCronSchedule;
  readonly request: JsonObject;
  /**
   * Create the cron paused. It then has no next run in its view and fires nothing until resumed; its internal cursor is
   * kept so a resume accounts for the firings the pause missed, as it does for a cron paused later.
   */
  readonly paused?: boolean;
  /** studioCronCreatedBy of the token that made it. */
  readonly createdBy: string;
  /** Deployment tenant that authorized a dispatch-owned schedule (absent for legacy crons). */
  readonly dispatchTenant?: string;
  /** Owner metadata stamped by the authorization handler; stored as is, never shown. */
  readonly owner?: Readonly<Record<string, string>>;
  /** The threads-side stamp of a newThread cron's creator, kept apart from `owner`; stored as is, never shown. */
  readonly threadStamp?: Readonly<Record<string, string>>;
  /** The creator's authorization scope, written once at create (immutable after); stored only when it names at least one key. */
  readonly scope?: Readonly<Record<string, string>>;
}

/** One claimed firing: the cron, the time it was due, and the Idempotency-Key its run start carries. */
export interface StudioCronFiring {
  readonly cron: StudioCronRow;
  readonly scheduledAt: string;
  readonly idempotencyKey: string;
  /** Under revision overlap: the run id the claim reserved. */
  readonly reservedRunId?: string;
}

/** What a firing did: the run it started, or why it started none (the refusal's code). */
export type StudioCronFireOutcome = { readonly runId: string } | { readonly skipped: string };

/** Starts a firing's run (the server's own run start); resolves once the run has its id. */
export type StudioCronFire = (firing: StudioCronFiring) => Promise<StudioCronFireOutcome>;

/** A firing's record: what the trigger of the run it started is read from. */
export interface StudioCronFiringRecord {
  readonly cronId: string;
  readonly scheduledAt: string;
  readonly idempotencyKey: string;
  readonly runId: string | null;
  readonly state: "claimed" | "started" | "skipped";
  readonly reason: string | null;
  readonly onRunCompleted?: "keep" | "delete";
}

/** The Idempotency-Key of a firing's run start. */
export function studioCronIdempotencyKey(cronId: string, scheduledAt: string): string {
  return `omega-cron.${cronId}.${scheduledAt}`;
}

/** SQLite-backed storage for cron schedules and firing records, with atomic claims of scheduled firings. */
export class StudioCronStore {
  constructor(private readonly db: SqliteConnection, private readonly clock: () => number = Date.now, private readonly runs?: Pick<WorkflowRunStore, "get">,
    private readonly firingKey: (row: StudioCronRow, key: string) => string = (_row, key) => key,
    private readonly claimant?: StudioCronClaimant) {}

  /** Adds a cron, firing first at its schedule's next time after now; refused with 409 `cron_limit` past the limit. */
  create(input: StudioCronCreateInput): StudioCronRow {
    validateCronCreateRequest(input.request);
    const now = this.clock();
    const id = createId("cron");
    const at = iso(now);
    sqliteWrite(this.db, () => {
      const count = this.count();
      if (count >= STUDIO_CRON_LIMIT) throw new StudioCronError("cron_limit", studioCronLimitSentence(count), 409, { limit: STUDIO_CRON_LIMIT });
      const tenant = Object.hasOwn(input, "dispatchTenant") ? input.dispatchTenant : undefined, body = JSON.stringify(input.request);
      const creatorScope = Object.hasOwn(input, "scope") ? input.scope : undefined;
      // A scheduler from before delegation cannot see the request or run it with deployment authority.
      // Invalid breakpoints also survive any legacy PATCH of input/metadata.
      this.db.prepare(`INSERT INTO studio_crons (id, thread_id, entry_id, schedule, timezone, request_json, paused, next_run_at, created_at, created_by, updated_at, dispatch_tenant, dispatch_request, owner_json, enabled_at, thread_stamp_json, creator_scope)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        id, input.threadId, input.entryId, input.schedule.expression, input.schedule.timezone, tenant === undefined ? body : '{"breakpoints":false}',
        input.paused === true ? 1 : 0, isoOrNull(nextBefore(input.schedule, now, input.request)), at, input.createdBy, at, tenant ?? null, tenant === undefined ? null : body,
        Object.hasOwn(input, "owner") && input.owner !== undefined ? JSON.stringify(input.owner) : null, input.paused === true ? null : at,
        Object.hasOwn(input, "threadStamp") && input.threadStamp !== undefined ? JSON.stringify(input.threadStamp) : null,
        creatorScope === undefined || Object.keys(creatorScope).length === 0 ? null : JSON.stringify(creatorScope)
      );
    });
    return this.get(id)!;
  }

  get(id: string): StudioCronRow | undefined {
    const row = this.db.prepare("SELECT * FROM studio_crons WHERE id = ?").get(id);
    return row === undefined ? undefined : cronFromRow(row);
  }

  /** Every cron, oldest first. */
  list(): StudioCronRow[] {
    return this.db.prepare("SELECT * FROM studio_crons ORDER BY created_at ASC, id ASC").all().map(cronFromRow);
  }

  count(): number {
    return Number(this.db.prepare("SELECT COUNT(*) AS n FROM studio_crons").get()?.n ?? 0);
  }

  /**
   * Pauses or resumes a cron; undefined when there is none. A paused cron fires nothing. A resume skips the firings
   * the pause missed (the latest is its last skipped time) and fires next at the first time after now.
   */
  setPaused(id: string, paused: boolean): StudioCronRow | undefined {
    return this.update(id, { paused });
  }

  /** Applies a checked partial update in one transaction; never changes a firing record or exposes the run input. */
  update(id: string, patch: ReturnType<typeof parseStudioCronUpdate>): StudioCronRow | undefined {
    const update = parseStudioCronUpdate(patch);
    const now = this.clock();
    return sqliteTransaction(this.db, () => {
      const row = this.get(id);
      if (row === undefined) return undefined;
      const plan = planCronUpdate(row, update, now);
      if (plan.unchanged) return row;
      const { schedule, request, paused, next, missed } = plan;
      this.db.prepare(`UPDATE studio_crons SET schedule = ?, timezone = ?, ${Object.hasOwn(row, "dispatchTenant") ? "dispatch_request" : "request_json"} = ?, paused = ?, next_run_at = ?, updated_at = ?,
        last_skipped_at = CASE WHEN ? IS NOT NULL AND (last_skipped_at IS NULL OR last_skipped_at < ?) THEN ? ELSE last_skipped_at END,
        enabled_at = COALESCE(enabled_at, CASE WHEN ? = 0 THEN ? ELSE NULL END)
        WHERE id = ?`).run(schedule.expression, schedule.timezone, JSON.stringify(request), paused ? 1 : 0, next, iso(now), missed, missed, missed, paused ? 1 : 0, iso(now), id);
      return this.get(id);
    });
  }

  /** Deletes a cron; false when there was none. Its firing records stay until they age out. */
  delete(id: string): boolean {
    return changes(this.db.prepare("DELETE FROM studio_crons WHERE id = ?").run(id)) === 1;
  }

  /** Unpaused crons whose next time has come by `now`, earliest first. */
  due(now: number): StudioCronRow[] {
    return this.db.prepare(`SELECT * FROM studio_crons WHERE paused = 0 AND next_run_at IS NOT NULL AND next_run_at <= ?
      ORDER BY next_run_at ASC, id ASC`).all(iso(now)).map(cronFromRow);
  }

  /**
   * Claims the firing at the cron's next time, moving its next time to `next`, in one write that applies only while
   * the row still names that time; records the firing. Undefined when another claim (another server, an earlier
   * tick) got there first, or the cron was paused or deleted meanwhile.
   */
  claim(row: StudioCronRow, next: number | null): StudioCronFiring | undefined {
    if (row.nextRunAt === null) return undefined;
    const scheduledAt = row.nextRunAt;
    const idempotencyKey = this.firingKey(row, studioCronIdempotencyKey(row.id, scheduledAt));
    const at = iso(this.clock());
    return sqliteTransaction(this.db, () => {
      const moved = changes(this.db.prepare("UPDATE studio_crons SET next_run_at = ?, updated_at = ? WHERE id = ? AND paused = 0 AND next_run_at = ?")
        .run(isoOrNull(next), at, row.id, scheduledAt));
      if (moved !== 1) return undefined;
      const policy = row.request.newThread === true && row.threadId === null ? row.request.onRunCompleted : undefined;
      const recorded = changes(this.db.prepare(`INSERT INTO studio_cron_firings (cron_id, scheduled_at, idempotency_key, run_id, state, reason, created_at, on_run_completed, claimant)
        VALUES (?, ?, ?, NULL, 'claimed', NULL, ?, ?, ?) ON CONFLICT (cron_id, scheduled_at) DO NOTHING`)
        .run(row.id, scheduledAt, idempotencyKey, at, policy === "keep" || policy === "delete" ? policy : null,
          this.claimant === undefined ? null : `${this.claimant.server}/${this.claimant.process}`));
      return recorded === 1 ? { cron: row, scheduledAt, idempotencyKey } : undefined;
    });
  }

  /** The claim above, fenced by revision admission and reserved as accepted work in the same transaction (revision-crons.ts). */
  claimForRevision(row: StudioCronRow, next: number | null, claim: RevisionCronClaim): RevisionCronClaimResult {
    return claimRevisionCronFiring(this.db, row, isoOrNull(next), this.firingKey(row, studioCronIdempotencyKey(row.id, row.nextRunAt ?? "")), iso(this.clock()), claim);
  }

  /** The claimed overlap firings `runtime` carries on, to dispatch (runs/revision-crons.ts); one whose reserved run exists is settled to it instead. */
  recoverRevisionFirings(runtime: RuntimeIdentity, revisionDigest: string): StudioCronFiring[] {
    const out: StudioCronFiring[] = [];
    for (const found of recoverRevisionCronFirings(this.db, runtime, revisionDigest)) {
      if (found.started) { this.settle(found.cronId, found.scheduledAt, { runId: found.reservedRunId }); continue; }
      const cron = this.get(found.cronId);
      if (cron !== undefined) out.push({ cron, scheduledAt: found.scheduledAt, idempotencyKey: found.idempotencyKey, reservedRunId: found.reservedRunId });
    }
    return out;
  }

  /** A served overlap firing whose run started under another id moves its reservation to that run (runs/revision-crons.ts). */
  rebindRevisionFiring(runtime: RuntimeIdentity, firing: StudioCronFiring, runId: string): void {
    if (firing.reservedRunId !== undefined && firing.reservedRunId !== runId) rebindRevisionCronFiring(this.db, runtime, firing.cron.id, firing.scheduledAt, firing.reservedRunId, runId);
  }

  /**
   * Skips the firings missed from the cron's next time to a minute before `now`: the latest becomes its last skipped
   * time, and it fires next at its first time after that. Applies only while the row still names the same next time.
   */
  skipMissed(row: StudioCronRow, now: number, fence?: RevisionCronFence): boolean {
    if (row.nextRunAt === null) return false;
    const { next, missed } = planSkipMissed(row, now, STUDIO_CRON_LATE_MS);
    const skip = () => changes(this.db.prepare(`UPDATE studio_crons SET next_run_at = ?, last_skipped_at = ?, updated_at = ?
      WHERE id = ? AND paused = 0 AND next_run_at = ?`).run(next, missed, iso(now), row.id, row.nextRunAt)) === 1;
    return fence === undefined ? skip() : fenceRevisionCron(this.db, fence, skip); // Under overlap, only current admission advances.
  }

  /** Records what a claimed firing did: its run (the cron's last run), or why it started none (its last skipped time). */
  settle(cronId: string, scheduledAt: string, outcome: StudioCronFireOutcome): void {
    const at = iso(this.clock());
    sqliteTransaction(this.db, () => {
      if ("runId" in outcome) {
        // An overlap firing settles only to the run it reserved (runs/revision-crons.ts).
        if (this.db.prepare("SELECT 1 FROM studio_cron_firings WHERE cron_id = ? AND scheduled_at = ? AND reserved_run_id <> ?").get(cronId, scheduledAt, outcome.runId)) return;
        // A claimed firing takes the run. So does one that another replica settled skipped `not_started` while this process
        // stalled past the liveness window: the one start it made is recorded, marked `late_start`, and no second start is made.
        // A firing settled any other way (skipped for another reason, or started by another pass) is left as it is.
        const started = changes(this.db.prepare(`UPDATE studio_cron_firings SET run_id = ?, state = 'started',
          reason = CASE WHEN state = 'skipped' THEN 'late_start' ELSE NULL END
          WHERE cron_id = ? AND scheduled_at = ? AND (state = 'claimed' OR (state = 'skipped' AND reason = 'not_started' AND run_id IS NULL))`)
          .run(outcome.runId, cronId, scheduledAt));
        if (started !== 1) return;
        this.db.prepare("UPDATE studio_crons SET last_run_at = ?, last_run_id = ?, updated_at = ? WHERE id = ? AND (last_run_at IS NULL OR last_run_at <= ?)")
          .run(scheduledAt, outcome.runId, at, cronId, scheduledAt);
        return;
      }
      const skipped = changes(this.db.prepare("UPDATE studio_cron_firings SET state = 'skipped', reason = ? WHERE cron_id = ? AND scheduled_at = ? AND state = 'claimed'")
        .run(outcome.skipped, cronId, scheduledAt));
      if (skipped !== 1) return;
      // An overlap firing that started no run ends the work it reserved.
      this.db.prepare(`UPDATE studio_revision_work SET state = 'cancelled', terminal_at = CAST(unixepoch('subsec') * 1000 AS INTEGER) WHERE state = 'queued'
        AND run_id = (SELECT reserved_run_id FROM studio_cron_firings WHERE cron_id = ? AND scheduled_at = ?)`).run(cronId, scheduledAt);
      this.db.prepare("UPDATE studio_crons SET last_skipped_at = ?, updated_at = ? WHERE id = ? AND (last_skipped_at IS NULL OR last_skipped_at <= ?)")
        .run(scheduledAt, at, cronId, scheduledAt);
    });
  }

  /**
   * Settles claims made before `before` that have no run yet, by their Idempotency-Key: the run it names started; no
   * key at all means the run never started (skipped). A key still without a run is a start under way and is left
   * alone until the key expires: then the server stopped after the start recorded the key and before the run's first
   * event, and the run never started (skipped).
   */
  settleUnsettled(before: number): void {
    this.settleClaims(this.db.prepare("SELECT cron_id, scheduled_at, idempotency_key, run_id, cleanup_thread_id FROM studio_cron_firings WHERE state = 'claimed' AND created_at <= ? AND reserved_run_id IS NULL")
      .all(iso(before)), false); // An overlap firing has no key of its own: its reserved work settles it, never this.
  }

  /**
   * Settles, now, the claims an earlier process of this same server left: this server's process stopped between a claim and the
   * start, so the start is not under way. The claim is settled from its Idempotency-Key as `settleUnsettled` does, except that a
   * key with no run does not wait for its expiry. Claims of other servers, and of this process, are left to the usual window.
   */
  settlePreviousIncarnations(): void {
    if (this.claimant === undefined) return;
    const { server, process } = this.claimant;
    const live = this.clock() - PROCESS_LIVE_MS;
    // The server part is matched exactly (the claimant is `<server>/<process>` and a process holds no `/`), so a server named like the
    // start of another's name settles nothing of it; a process with a recent heartbeat is a replica that is still running.
    this.settleClaims(this.db.prepare(`SELECT cron_id, scheduled_at, idempotency_key, run_id, cleanup_thread_id FROM studio_cron_firings
      WHERE state = 'claimed' AND claimant <> ? AND substr(claimant, 1, ?) = ? AND instr(substr(claimant, ?), '/') = 0
        AND substr(claimant, ?) NOT IN (SELECT process FROM studio_cron_processes WHERE server = ? AND seen_at > ?)`)
      .all(`${server}/${process}`, server.length + 1, `${server}/`, server.length + 2, server.length + 2, server, live), true);
  }

  /** Records that this process is running now: a replica that starts later leaves this process's claims to it. */
  heartbeat(): void {
    if (this.claimant === undefined) return;
    this.db.prepare(`INSERT INTO studio_cron_processes (process, server, seen_at) VALUES (?, ?, ?)
      ON CONFLICT (process) DO UPDATE SET seen_at = excluded.seen_at`).run(this.claimant.process, this.claimant.server, this.clock());
  }

  /** Removes this process's heartbeat on a clean stop, so a replica that starts after it settles its claims at once. */
  releaseProcess(): void {
    if (this.claimant === undefined) return;
    this.db.prepare("DELETE FROM studio_cron_processes WHERE process = ?").run(this.claimant.process);
  }

  private settleClaims(claims: ReadonlyArray<Record<string, unknown>>, ownerGone: boolean): void {
    const now = iso(this.clock());
    for (const claim of claims) {
      // A delegated firing sent its creator's serve-scoped key with serve's marker, so Studio reserved it in the private form.
      const wire = String(claim.idempotency_key);
      const key = this.db.prepare("SELECT resource_id, expires_at FROM studio_idempotency WHERE key = ?").get(wire.startsWith("p.v1.") ? serveScopedReservation(wire) : wire);
      const cronId = String(claim.cron_id);
      const scheduledAt = String(claim.scheduled_at);
      const runId = claim.run_id ?? key?.resource_id;
      if (typeof runId === "string") this.settle(cronId, scheduledAt, { runId });
      else if (claim.cleanup_thread_id === null && (ownerGone || key === undefined || String(key.expires_at) <= now)) this.settle(cronId, scheduledAt, { skipped: "not_started" });
    }
  }

  /** Saves the fresh thread before dispatch, independently of the run and link that retention may remove. */
  recordCleanupThread(cronId: string, scheduledAt: string, threadId: string): void {
    this.db.prepare(`UPDATE studio_cron_firings SET cleanup_thread_id = ?
      WHERE cron_id = ? AND scheduled_at = ? AND on_run_completed = 'delete' AND cleanup_thread_id IS NULL`)
      .run(threadId, cronId, scheduledAt);
  }

  /** Persists terminal evidence before deleting; a failed delete is retried even if retention removes the run. */
  async cleanupThreads(remove: (threadId: string) => Promise<void>, report: (error: unknown) => void): Promise<void> {
    const terminal = (status: unknown) => status === "succeeded" || status === "failed" || status === "refused" || status === "cancelled";
    // Age only schedules recovery of missing evidence; it never authorizes deletion.
    if (this.db.prepare(`SELECT 1 FROM studio_cron_firings WHERE state = 'claimed' AND on_run_completed = 'delete'
      AND cleanup_thread_id IS NOT NULL AND created_at <= ? LIMIT 1`).get(iso(this.clock() - UNSETTLED_MS))) report(new Error("Cron cleanup pending: firing is not settled."));
    const pending = this.db.prepare(`SELECT f.*, COALESCE(f.cleanup_thread_id, l.thread_id) AS thread_id FROM studio_cron_firings f
      LEFT JOIN studio_runs r ON r.id = f.run_id LEFT JOIN studio_run_links l ON l.run_id = f.run_id
      WHERE f.state = 'started' AND f.run_id IS NOT NULL AND f.on_run_completed = 'delete'
      AND f.cleaned_at IS NULL AND COALESCE(f.cleanup_thread_id, l.thread_id) IS NOT NULL
      AND (r.status IN ('succeeded', 'failed', 'refused', 'cancelled') OR (r.id IS NULL
        AND (f.cleanup_ready_at IS NOT NULL OR f.created_at <= ?)))`).all(iso(this.clock() - UNSETTLED_MS));
    for (const row of pending) {
      try {
        const threadId = String(row.thread_id);
        const ids = new Set(this.db.prepare("SELECT run_id FROM studio_run_links WHERE thread_id = ?").all(threadId).map((link) => String(link.run_id)));
        if (typeof row.run_id === "string") ids.add(row.run_id);
        for (const id of ids) {
          const coreStatus = (await this.runs?.get(id))?.status;
          // Studio's current lifecycle (including cancellation) supersedes core's saved checkpoint.
          const status = ownStatus(this.db.prepare("SELECT status FROM studio_runs WHERE id = ?").get(id)) ?? coreStatus;
          if (status !== undefined && !terminal(status)) throw new Error("Cron cleanup pending: a thread run is nonterminal.");
          if (status === undefined && !(row.cleanup_ready_at !== null && id === row.run_id)) throw new Error("Cron cleanup pending: no terminal evidence for a thread run.");
        }
        this.db.prepare("UPDATE studio_cron_firings SET cleanup_thread_id = ?, cleanup_ready_at = COALESCE(cleanup_ready_at, ?) WHERE cron_id = ? AND scheduled_at = ?")
          .run(threadId, iso(this.clock()), String(row.cron_id), String(row.scheduled_at));
        await remove(threadId);
        this.db.prepare("UPDATE studio_cron_firings SET cleaned_at = ? WHERE cron_id = ? AND scheduled_at = ?")
          .run(iso(this.clock()), String(row.cron_id), String(row.scheduled_at));
      } catch (error) { report(error); }
    }
  }

  /** Drops settled firing records made before `before`, but never pending completion cleanup. */
  pruneFirings(before: number): void {
    this.db.prepare(`DELETE FROM studio_cron_firings WHERE created_at < ? AND state <> 'claimed'
      AND (on_run_completed IS NULL OR on_run_completed <> 'delete' OR cleaned_at IS NOT NULL OR (state = 'skipped' AND cleanup_thread_id IS NULL))`).run(iso(before));
  }

  /** A cron's firing records, oldest first. */
  firings(cronId: string): StudioCronFiringRecord[] {
    return this.db.prepare("SELECT * FROM studio_cron_firings WHERE cron_id = ? ORDER BY scheduled_at ASC").all(cronId).map((row): StudioCronFiringRecord => ({
      cronId: String(row.cron_id), scheduledAt: String(row.scheduled_at), idempotencyKey: String(row.idempotency_key),
      runId: typeof row.run_id === "string" ? row.run_id : null, state: String(row.state) as StudioCronFiringRecord["state"],
      reason: typeof row.reason === "string" ? row.reason : null,
      ...(row.on_run_completed === "keep" || row.on_run_completed === "delete" ? { onRunCompleted: row.on_run_completed } : {})
    }));
  }
}

/**
 * A cron store as the loop and the routes use it: every method of the SQLite store, each answering at once (the SQLite store) or
 * with a promise (the Postgres store, whose rows are on another database). Callers `await` every answer.
 */
export type StudioCronStoreLike = {
  readonly [K in keyof StudioCronStore]: StudioCronStore[K] extends (...args: infer Args) => infer Result ? (...args: Args) => Result | Promise<Result> : StudioCronStore[K];
};

const isPromise = <T>(value: T | Promise<T>): value is Promise<T> => typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";

/** A cron as the API shows it: never its run request (its input), never a token. */
export function studioCronView(row: StudioCronRow): StudioCronView {
  const webhook = row.request.webhook;
  const context = row.request.webhookContext;
  const named = (webhook !== undefined && webhook !== null) || (context !== undefined && context !== null);
  return {
    id: row.id, schedule: row.schedule, timezone: row.timezone, entry: row.entryId, threadId: row.threadId, paused: row.paused,
    nextRunAt: row.paused ? null : row.nextRunAt, lastRunAt: row.lastRunAt, lastRunId: row.lastRunId, lastSkippedAt: row.lastSkippedAt,
    createdAt: row.createdAt, createdBy: row.createdBy, ...(named ? { webhook: true as const } : {}),
    ...(typeof row.request.endTime === "string" ? { endTime: row.request.endTime } : {}),
    ...(row.request.newThread === true ? { newThread: true as const } : {}),
    ...(row.request.onRunCompleted === "keep" || row.request.onRunCompleted === "delete" ? { onRunCompleted: row.request.onRunCompleted } : {})
  };
}

/** The cron store, run-start callback and optional timing and error-reporting settings for StudioCronScheduler. */
export interface StudioCronSchedulerOptions {
  /** The SQLite store, whose passes run synchronously, or any other store (the Postgres one), whose passes await each call. */
  readonly store: StudioCronStoreLike;
  readonly fire: StudioCronFire;
  /** The existing thread-delete path; success includes a thread already gone. */
  readonly deleteThread?: (threadId: string) => Promise<void>;
  /** Epoch ms (default Date.now). */
  readonly clock?: () => number;
  /** How often the rows are read (default 1 s). */
  readonly tickMs?: number;
  /** Told about a failure the loop survives (a store error, a start that threw). */
  readonly onError?: (error: unknown) => void;
  /** Revision overlap (flag on only): claims and skips are fenced by this runtime's admission, each claim reserves a run id, each tick first dispatches the firings it carries on. */
  readonly revision?: {
    readonly runtime: RuntimeIdentity; readonly revisionDigest: string;
    /** The generation this runtime was admitted at, or throws once it no longer holds it. A store on another database checks it in a gate, so it may answer with a promise. */
    readonly admittedGeneration: () => number | Promise<number>; readonly newRunId: () => string;
  };
}

/** The loop that fires a store's crons. One per server; `stop` before the store closes. */
export class StudioCronScheduler {
  private readonly clock: () => number;
  private readonly tickMs: number;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly dispatching = new Set<string>();
  private claimsLost = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private stopped = false;
  private prunedAt = Number.NEGATIVE_INFINITY;
  private cleaning = false;
  private ticking = false;

  constructor(private readonly options: StudioCronSchedulerOptions) {
    this.clock = options.clock ?? Date.now;
    this.tickMs = options.tickMs ?? TICK_MS;
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    // A start of this server settles what its own earlier processes claimed without starting.
    const { store } = this.options;
    if (store instanceof StudioCronStore) {
      try { store.heartbeat(); store.settlePreviousIncarnations(); } catch (error) { this.report(error); }
    } else {
      this.track((async () => {
        try { await store.heartbeat(); await store.settlePreviousIncarnations(); } catch (error) { this.report(error); }
      })());
    }
    this.schedule();
  }

  /**
   * One pass: settles old claims, skips what was missed, and claims and fires what is due. The runs start in the
   * background; `idle` waits for them.
   */
  tick(): void {
    if (this.stopped) return;
    // A store on another database answers each call with a promise: its pass awaits them, one pass at a time.
    if (!(this.options.store instanceof StudioCronStore)) {
      if (this.ticking) return;
      this.ticking = true;
      this.track(this.tickShared().finally(() => { this.ticking = false; }));
      return;
    }
    const now = this.clock();
    const store = this.options.store;
    try {
      // Each tick shows this process is running and settles what a replica that stopped left, once its heartbeat is old.
      store.heartbeat();
      store.settlePreviousIncarnations();
      store.settleUnsettled(now - UNSETTLED_MS);
      if (this.options.deleteThread !== undefined && !this.cleaning) {
        this.cleaning = true;
        const work = store.cleanupThreads(this.options.deleteThread, (error) => this.report(error))
          .catch((error: unknown) => { this.report(error); }).finally(() => { this.cleaning = false; });
        this.inFlight.add(work);
        void work.finally(() => { this.inFlight.delete(work); });
      }
      if (now - this.prunedAt >= PRUNE_EVERY_MS) { store.pruneFirings(now - FIRINGS_KEPT_MS); this.prunedAt = now; }
      const revision = this.overlap();
      if (revision !== undefined) {
        try { for (const firing of store.recoverRevisionFirings(revision.runtime, revision.revisionDigest)) this.dispatch(firing); } catch (error) { this.lost(error); }
        if (this.claimsLost) try { revision.admittedGeneration(); this.claimsLost = false; } catch { /* still not current: claims stay stopped */ }
      }
      for (const row of this.claimsLost ? [] : store.due(now)) {
        if (this.stopped) break;
        try { this.consider(row, now); } catch (error) { this.lost(error); }
      }
    } catch (error) { this.report(error); }
  }

  /** The pass of `tick` for a store whose calls are promises: the same steps in the same order, each awaited. */
  private async tickShared(): Promise<void> {
    const now = this.clock();
    const { store } = this.options;
    // Without revision overlap there is no admitted generation to wait for: a claim that lost its gate is simply tried again, and refuses again while it has no lease.
    if (this.claimsLost && this.overlap() === undefined) this.claimsLost = false;
    try {
      await store.heartbeat();
      await store.settlePreviousIncarnations();
      await store.settleUnsettled(now - UNSETTLED_MS);
      if (this.options.deleteThread !== undefined && !this.cleaning) {
        this.cleaning = true;
        this.track(Promise.resolve(store.cleanupThreads(this.options.deleteThread, (error) => this.report(error)))
          .catch((error: unknown) => { this.report(error); }).finally(() => { this.cleaning = false; }));
      }
      if (now - this.prunedAt >= PRUNE_EVERY_MS) { await store.pruneFirings(now - FIRINGS_KEPT_MS); this.prunedAt = now; }
      const revision = this.overlap();
      if (revision !== undefined) {
        try { for (const firing of await store.recoverRevisionFirings(revision.runtime, revision.revisionDigest)) if (!this.stopped) this.dispatch(firing); } catch (error) { this.lost(error); }
        if (this.claimsLost) try { await revision.admittedGeneration(); this.claimsLost = false; } catch { /* still not current: claims stay stopped */ }
      }
      for (const row of this.claimsLost ? [] : await store.due(now)) {
        if (this.stopped) break;
        try { await this.considerShared(row, now); } catch (error) { this.lost(error); }
      }
    } catch (error) { this.report(error); }
  }

  /** Holds `work` in flight, so `idle` and `stop` wait for it. */
  private track(work: Promise<void>): void {
    this.inFlight.add(work);
    void work.finally(() => { this.inFlight.delete(work); });
  }

  /** Resolves when every run start this loop began has settled. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight]);
  }

  /** Fires nothing more, and waits for the run starts already begun. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    await this.idle();
    // The claims this process made are settled (or hold their run); a replica that starts now settles any it left.
    try { await this.options.store.releaseProcess(); } catch (error) { this.report(error); }
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.tick();
      this.schedule();
    }, this.tickMs);
    this.timer.unref?.();
  }

  private consider(row: StudioCronRow, now: number): void {
    const store = this.options.store as StudioCronStore; // Only the SQLite store's pass (tick) reaches here.
    const due = Date.parse(row.nextRunAt ?? "");
    if (!Number.isFinite(due)) return;
    const revision = this.overlap();
    const fence = revision && { runtime: revision.runtime, admittedGeneration: revision.admittedGeneration() as number };
    if (now - due > STUDIO_CRON_LATE_MS) { store.skipMissed(row, now, fence); return; }
    const next = nextBefore(scheduleOf(row), due, row.request);
    const runId = revision?.newRunId();
    const claimed = revision && fence ? store.claimForRevision(row, next, { ...fence, runId: runId!, attemptId: runId!, revisionDigest: revision.revisionDigest }) : undefined;
    const firing = claimed === undefined ? store.claim(row, next) : claimed.claimed ? { ...claimed.firing, reservedRunId: runId! } : undefined;
    if (firing !== undefined) this.dispatch(firing);
  }

  /** `consider` for a store whose calls are promises. */
  private async considerShared(row: StudioCronRow, now: number): Promise<void> {
    const { store } = this.options;
    const due = Date.parse(row.nextRunAt ?? "");
    if (!Number.isFinite(due)) return;
    const revision = this.overlap();
    const fence = revision && { runtime: revision.runtime, admittedGeneration: await revision.admittedGeneration() };
    if (now - due > STUDIO_CRON_LATE_MS) { await store.skipMissed(row, now, fence); return; }
    const next = nextBefore(scheduleOf(row), due, row.request);
    const runId = revision?.newRunId();
    const claimed = revision && fence ? await store.claimForRevision(row, next, { ...fence, runId: runId!, attemptId: runId!, revisionDigest: revision.revisionDigest }) : undefined;
    const firing = claimed === undefined ? await store.claim(row, next) : claimed.claimed ? { ...claimed.firing, reservedRunId: runId! } : undefined;
    // A stop that came while the claim committed fires nothing more: the firing stays claimed and is settled as not started, as for a stop between a claim and its start.
    if (firing !== undefined && !this.stopped) this.dispatch(firing);
  }

  private overlap(): StudioCronSchedulerOptions["revision"] { return revisionOverlapEnabled() ? this.options.revision : undefined; }

  /** Lost ownership ends new claims, never the dispatch of firings already held. */
  private lost(error: unknown): void {
    if (error instanceof Error && error.message === "Revision ownership lost") this.claimsLost = true;
    else this.report(error);
  }

  /** Starts a claimed firing's run once; one already being dispatched here is not started again. */
  private dispatch(firing: StudioCronFiring): void {
    const { store } = this.options;
    const id = `${firing.cron.id}\u0000${firing.scheduledAt}`;
    if (this.dispatching.has(id)) return;
    this.dispatching.add(id);
    const row = firing.cron;
    // The start is of the cron as it is now: one paused, or deleted, after the claim skips this firing, and an update made after
    // the claim is the request the run takes.
    const start = (): Promise<StudioCronFireOutcome> => {
      const begin = (current: StudioCronRow | undefined): Promise<StudioCronFireOutcome> => {
        if (current === undefined) return Promise.resolve({ skipped: "cron_deleted" });
        if (current.paused) return Promise.resolve({ skipped: "paused" });
        return this.options.fire({ ...firing, cron: current });
      };
      // The SQLite store answers at once, so its start begins at once; a store on another database is read first.
      const read = store.get(row.id);
      return isPromise(read) ? read.then(begin) : begin(read);
    };
    const work = start().then(
      (outcome) => {
        const revision = this.overlap();
        const rebound = revision !== undefined && "runId" in outcome ? store.rebindRevisionFiring(revision.runtime, firing, outcome.runId) : undefined;
        return isPromise(rebound) ? rebound.then(() => store.settle(row.id, firing.scheduledAt, outcome)) : store.settle(row.id, firing.scheduledAt, outcome);
      },
      (error: unknown) => {
        const stopped = isStudioDeploymentStopped(error);
        const settled = store.settle(row.id, firing.scheduledAt, { skipped: stopped ? "deployment_stopped" : "start_failed" });
        if (!stopped) this.report(error);
        return settled;
      }
    ).catch((error: unknown) => { this.report(error); });
    this.inFlight.add(work);
    void work.finally(() => { this.inFlight.delete(work); this.dispatching.delete(id); });
  }

  private report(error: unknown): void {
    try { this.options.onError?.(error); } catch { /* a reporter that throws changes nothing */ }
  }
}


function ownStatus(row: Record<string, unknown> | undefined): unknown {
  if (row === undefined) return undefined;
  return Object.hasOwn(row, "status") ? row.status : undefined;
}
