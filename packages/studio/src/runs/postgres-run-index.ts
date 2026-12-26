// The run index and run claims (runs/run-index.ts) on the Postgres store (A7 slice a1). Every statement mirrors the
// SQLite store's, column for column, so its contract (fixtures/run-store-contract.ts) holds on both:
// - The Continue claim is ONE conditional UPDATE ... RETURNING: of concurrent claims from any number of replicas exactly
//   one matches the row (Postgres re-checks the WHERE against the row a concurrent winner left), never a read then a write.
// - Every owner-fenced write names the owner's attempt and runtime in its WHERE, and throws StudioRunOwnershipLost
//   when it changed no row, as the SQLite store does.
// - Lease liveness is always on (runs/runtime-leases.ts): `leases` is this store's lease rows.
// The lock rule: a write by a managed owner (one that names a runtime) takes the deployment's revision lock first, in the
// write's own transaction, before any row lock; a settle, checkpoint, attach or release then needs the owner's live lease
// in that same transaction. A write by an owner without a runtime takes neither.
// `revisionOwnership` (the synchronous SQLite gates) does not exist here: `revisionGates` are the Postgres gates
// (runs/postgres-revision-ownership.ts), each handing its callback the recorder's writes bound to the gate's own transaction.

import { isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import type { JsonObject, WorkflowBreakpoints } from "@omega/core";
import { publishedRequestMetadata, type StudioRunStatus } from "@omega/studio-protocol";
import { ownRuntime, revisionOwner, runtimeKey, type RevisionOwnership, type RuntimeIdentity } from "../store/revision-ownership.js";
import { query, transaction, type PostgresPool, type PostgresRows, type Transact } from "./postgres-connection.js";
import { finalWrite, liveAttempt, PostgresRunEndings, requireLiveLease } from "./postgres-run-endings.js";
import { lockRevisionDeployment } from "./postgres-revision-lock.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import { appendRunEvent, catchUpRunEvents, completeUnsavedRunEvents } from "./postgres-run-events.js";
import type { PostgresStudioRunNoticeStore } from "./postgres-run-notices.js";
import type { StudioRunNoticeInsert } from "./run-store-records.js";
import { readRunWithCheckpoints, writePostgresRunCheckpoints } from "./postgres-run-checkpoints.js";
import { checkpointsInRow } from "./checkpoint-rows.js";
import { PostgresRunRevision, type AdmittedRunRecord, type QueuedRevisionWork } from "./postgres-run-revision.js";
import type { QueuedRevisionRequest, ThreadAdmissionInput, ThreadAdmissionReservation } from "../store/revision-work.js";
import { PostgresStudioRuntimeLeases } from "./postgres-runtime-leases.js";
import {
  entriesWithoutBulk, entryFromRow, json, LIGHT_COLUMNS, LISTED_COLUMNS, ownIncarnation, withNewest, startMetadataJson, StudioRunOwnershipLost, type StudioRunAttachment, type StudioRunClaimOptions, type StudioRunIndexEntry,
  type StudioRunOwner, type StudioRunProgress, type StudioRunStart
} from "./run-index.js";
import { listOf, readOf } from "./run-row.js";
import type { StudioGatedRunWrites, StudioRevisionGates, StudioRunIndexStore } from "./run-store.js";

/** Byte order, as SQLite compares text: list order and the change signature do not depend on the database's collation. */
const C = 'COLLATE "C"';
/** What a NUL and half of an emoji are in a JSON text: the database's JSON functions refuse such a text whole. */
const ODD_ESCAPE = "\\\\u(0000|d[89a-f])";

/** A run that waits to start: no owner, no attempt yet. */
export type QueuedRunRow = Pick<StudioRunStart, "id" | "workflowId" | "createdAt" | "workflow" | "input" | "breakpoints">;

/** The queue row's one INSERT, on whichever statement function the caller's transaction (or none) gives. */
export async function insertQueuedRun(sql: Transact, run: QueuedRunRow, maskScope?: string): Promise<void> {
  // The accepting server's mask scope (runs/run-masks.ts): what masked the input it accepted.
  await sql(`
    INSERT INTO studio_runs (
      id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, execution_id, trace_id,
      created_at, started_at, updated_at, interrupted_at, last_checkpoint_id, core_claim_id,
      workflow_json, input_json, breakpoints_json, steps_json, checkpoints_json, start_metadata_json, mask_scope
    ) VALUES ($1, $2, 'queued', NULL, NULL, NULL, 0, NULL, '', $3, $3, $3, NULL, NULL, NULL, $4, $5, $6, '[]', '[]', $7, $8)
  `, [run.id, run.workflowId, run.createdAt, JSON.stringify(run.workflow), JSON.stringify(run.input), json(run.breakpoints),
    startMetadataJson(run.input), maskScope ?? null]);
}

export class PostgresStudioRunIndexStore implements StudioRunIndexStore {
  readonly leases: PostgresStudioRuntimeLeases;
  private readonly endings: PostgresRunEndings;
  private readonly sql: Transact;

  constructor(private readonly pool: PostgresPool, revisionOverlap = false, private readonly notices?: PostgresStudioRunNoticeStore) {
    this.leases = new PostgresStudioRuntimeLeases(pool);
    this.endings = new PostgresRunEndings(pool, revisionOverlap, notices);
    this.revision = new PostgresRunRevision(pool, notices, () => this.maskScope);
    this.sql = (text, values = []) => query(pool, "use the run index", text, values);
    const gates = new PostgresRevisionOwnership(pool);
    this.revisionGates = {
      withCurrentAdmission: (runtime, write) => gates.withCurrentAdmission(runtime, (sql) => write(this.gatedWrites(sql))),
      withAttempt: (runId, owner, write) => gates.withAttempt(runId, owner, (sql) => write(this.gatedWrites(sql))),
      withQueuedRun: (runId, runtime, policyJson, write) => gates.withQueuedRun(runId, runtime, policyJson, (sql) => write(this.gatedWrites(sql)))
    };
  }

  /** The synchronous SQLite gates do not exist here: this store's gates are `revisionGates`. */
  get revisionOwnership(): RevisionOwnership {
    throw new Error("The Postgres run store's revision gates are asynchronous: use revisionGates.");
  }

  /** The managed-revision gates (runs/postgres-revision-ownership.ts), each handing its callback the writes bound to its transaction. */
  readonly revisionGates: StudioRevisionGates;

  /** One run with every checkpoint; asked by `runRow` or `lightRun` (runs/run-row.ts): without any. */
  async get(id: string): Promise<StudioRunIndexEntry | undefined> {
    const how = readOf(arguments);
    if (how === "whole") return this.entry(this.sql, id);
    const columns = how === "row" ? "*" : `${LIGHT_COLUMNS}, '[]' AS steps_json, '[]' AS checkpoints_json`;
    const row = (await this.sql(`SELECT ${columns} FROM studio_runs WHERE id = $1`, [id])).rows[0];
    return row === undefined ? undefined : entryFromRow(row, []);
  }

  private async entry(sql: Transact, id: string): Promise<StudioRunIndexEntry | undefined> {
    const found = await readRunWithCheckpoints(sql, id);
    return found === undefined ? undefined : entryFromRow(found.row, found.checkpoints);
  }

  /** Each run with the checkpoints of its row: a long run's first and newest (`get` reads them all). */
  async list(): Promise<StudioRunIndexEntry[]> {
    const order = `ORDER BY created_at ${C} DESC, id ${C} ASC`, read = listOf(arguments);
    if (read === "whole") return this.entries(order);
    if (typeof read === "object") return entriesWithoutBulk((await this.sql(`SELECT ${LISTED_COLUMNS}, input_json FROM studio_runs
      WHERE strpos(input_json, $1) > 0 OR id = ANY($2) ${order}`, [JSON.stringify(read.session), [...read.runs]])).rows);
    const listed = entriesWithoutBulk((await this.sql(`SELECT ${LISTED_COLUMNS} FROM studio_runs ${order}`)).rows);
    const newest = new Map<string, unknown>();
    for (const { id, workflow } of listed) {
      if (!isBridgeWorkflow(workflow)) continue;
      newest.set(id, await this.newestCheckpoint(id).catch(() => undefined)); // more than one read takes: listed without it
    }
    return listed.map((entry) => withNewest(entry, newest.get(entry.id)));
  }

  /** The newest checkpoint of the row, as JSON. A text with a NUL or half of an emoji, which the database's JSON functions refuse, is read whole. */
  private async newestCheckpoint(id: string): Promise<unknown> {
    const row = (await this.sql(`SELECT CASE WHEN odd THEN list END AS whole, CASE WHEN odd THEN NULL ELSE (list::json -> -1)::text END AS newest
      FROM (SELECT checkpoints_json AS list, checkpoints_json ~ '${ODD_ESCAPE}' AS odd FROM studio_runs WHERE id = $1 OFFSET 0) AS one`, [id])).rows[0];
    return typeof row?.whole === "string" ? JSON.stringify((JSON.parse(row.whole) as unknown[]).at(-1)) : row?.newest;
  }

  /** The runs' rows; when one answer cannot hold them, one by one, and one that cannot be read comes without its steps and checkpoints: it hides no other run. */
  private async entries(which: string): Promise<StudioRunIndexEntry[]> {
    try { return (await this.sql(`SELECT * FROM studio_runs ${which}`)).rows.map((row) => entryFromRow(row)); }
    catch {
      const entries: StudioRunIndexEntry[] = [];
      const one = async (columns: string, id: unknown) => (await this.sql(`SELECT ${columns} FROM studio_runs WHERE id = $1`, [id])).rows.map((row) => entryFromRow(row));
      for (const { id } of (await this.sql(`SELECT id FROM studio_runs ${which}`)).rows) {
        entries.push(...await one("*", id).catch(() => one(`${LIGHT_COLUMNS}, '[]' AS steps_json, '[]' AS checkpoints_json`, id)));
      }
      return entries;
    }
  }

  async changeSignature(): Promise<string> {
    const row = (await this.sql(`SELECT COUNT(*)::integer AS n, string_agg(id || '/' || status || '/' || attempt::text || '/' || COALESCE(owner_attempt, '') || '/' ||
      COALESCE(last_checkpoint_id, '') || '/' || updated_at, ',' ORDER BY id ${C}) AS runs FROM studio_runs`)).rows[0];
    return `${String(row?.n ?? 0)}:${String(row?.runs ?? "")}`;
  }

  async attempts(): Promise<Map<string, number>> {
    return new Map((await this.sql("SELECT id, attempt FROM studio_runs")).rows.map((row) => [String(row.id), Number(row.attempt)]));
  }

  async running(): Promise<StudioRunIndexEntry[]> {
    const which = "WHERE status = 'running'";
    return listOf(arguments) === "whole" ? this.entries(which)
      : entriesWithoutBulk((await this.sql(`SELECT ${LISTED_COLUMNS} FROM studio_runs ${which}`)).rows);
  }

  async start(start: StudioRunStart, owner: StudioRunOwner | undefined): Promise<void> {
    await this.locked("start a run", owner, (sql) => this.startRow(sql, start, owner), start.checkpoints);
  }

  /** The start's one statement, and its earlier checkpoints when it has many (a fork's), on the caller's transaction. */
  private async startRow(sql: Transact, start: StudioRunStart, owner: StudioRunOwner | undefined): Promise<void> {
    const status = (Object.hasOwn(start, "status") ? start.status : undefined) ?? "running";
    const now = start.checkpoints.at(-1)?.createdAt ?? start.startedAt;
    await writePostgresRunCheckpoints(sql, start.id, start.checkpoints, false, (checkpointsJson, returning) => sql(`
      INSERT INTO studio_runs (
        id, workflow_id, status, owner_pid, owner_server, owner_attempt, attempt, execution_id, trace_id,
        created_at, started_at, updated_at, interrupted_at, last_checkpoint_id, core_claim_id,
        workflow_json, input_json, breakpoints_json, steps_json, checkpoints_json, owner_runtime, owner_incarnation, start_metadata_json
      ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9, $10, $11, NULL, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
      ON CONFLICT (id) DO UPDATE SET
        status = excluded.status, owner_pid = excluded.owner_pid, owner_server = excluded.owner_server,
        owner_attempt = excluded.owner_attempt, execution_id = excluded.execution_id, owner_runtime = excluded.owner_runtime,
        owner_incarnation = excluded.owner_incarnation,
        attempt = CASE WHEN studio_runs.status = 'queued' THEN 1 ELSE studio_runs.attempt + 1 END,
        started_at = CASE WHEN studio_runs.status = 'queued' THEN excluded.started_at ELSE studio_runs.started_at END,
        trace_id = excluded.trace_id, updated_at = excluded.updated_at, interrupted_at = NULL,
        last_checkpoint_id = excluded.last_checkpoint_id, core_claim_id = excluded.core_claim_id,
        workflow_json = excluded.workflow_json, input_json = excluded.input_json,
        breakpoints_json = excluded.breakpoints_json, steps_json = excluded.steps_json, checkpoints_json = excluded.checkpoints_json,
        start_metadata_json = COALESCE(studio_runs.start_metadata_json, excluded.start_metadata_json)
      ${returning}
    `, [
      start.id, start.workflowId, status, owner?.pid ?? null, owner?.server ?? null, owner?.attempt ?? null,
      start.executionId, start.traceId, start.createdAt, start.startedAt, now,
      start.checkpoints.at(-1)?.id ?? null, start.coreClaimId ?? null,
      JSON.stringify(start.workflow), JSON.stringify(start.input), json(start.breakpoints),
      JSON.stringify(start.steps), checkpointsJson, runtimeKey(ownRuntime(owner)), runtimeKey(ownIncarnation(owner)),
      startMetadataJson(start.startMetadata === undefined ? start.input : { metadata: start.startMetadata })
    ]));
    await this.scopeRow(sql, start.id);
  }

  /**
   * The mask scope this handle's server writes on each run it executes (http/server.ts: the shared mask set's, or the local file's
   * when the server has no mask key). Unset: none is written.
   */
  private maskScope: string | undefined;

  /** Sets the scope, and `executed` is told each run this handle starts or claims (runs/run-masks.ts). */
  setMaskScope(scope: string, executed?: (id: string) => void): void { this.maskScope = scope; this.executed = executed; }

  private executed: ((id: string) => void) | undefined;

  /**
   * The masks a run's executing servers used (`scope`: one scope, "*" when servers of different scopes executed it, null for a run
   * stored before scopes were written), with the server executing it now and the runtime that last owned it (a managed one's, which
   * outlives the attempt): who may serve a run that has no scope. Undefined for no such run.
   */
  async maskInfoOf(id: string): Promise<{ readonly scope: string | null; readonly ownerServer: string | null; readonly ownerRuntime: string | null } | undefined> {
    const row = (await this.sql("SELECT mask_scope, owner_server, owner_runtime FROM studio_runs WHERE id = $1", [id])).rows[0];
    if (row === undefined) return undefined;
    const text = (name: string) => (Object.hasOwn(row, name) && typeof row[name] === "string" ? row[name] as string : null);
    return { scope: text("mask_scope"), ownerServer: text("owner_server"), ownerRuntime: text("owner_runtime") };
  }

  /** Adds this server's scope to a run it starts or claims, in the same transaction: a second scope makes it "*". */
  private async scopeRow(sql: Transact, id: string): Promise<void> {
    if (this.maskScope === undefined) return;
    this.executed?.(id);
    await sql(`UPDATE studio_runs SET mask_scope = CASE WHEN mask_scope IS NULL OR mask_scope = $2 THEN $2 ELSE '*' END
      WHERE id = $1 AND mask_scope IS DISTINCT FROM $2`, [id, this.maskScope]);
  }

  /** Write-once, fenced on the owner; a managed-revision owner also needs its live lease (the SQLite withAttempt gate). */
  async publishRequestMetadata(id: string, owner: StudioRunOwner, requestMetadata: JsonObject | undefined): Promise<void> {
    const metadata = publishedRequestMetadata(requestMetadata);
    if (metadata === undefined) return;
    const write = (sql: Transact) => this.fenced(sql, id, owner, `UPDATE studio_runs SET published_metadata_json = COALESCE(published_metadata_json, $1)
      WHERE id = $2 AND owner_attempt = $3`, [JSON.stringify(metadata), id, owner.attempt]);
    const expected = revisionOwner(owner);
    if (expected === undefined) return write(this.sql);
    await transaction(this.pool, "publish request metadata", async (sql) => {
      await lockRevisionDeployment(sql, expected.runtime.deploymentId);
      await liveAttempt(sql, id, expected.attempt, runtimeKey(expected.runtime));
      await write(sql);
    });
  }

  async queue(run: QueuedRunRow): Promise<void> {
    await insertQueuedRun(this.sql, run, this.maskScope);
  }

  /** The managed-revision writes whose ledger rows commit with the run's own (postgres-run-revision.ts). */
  readonly revision: PostgresRunRevision;

  failQueued(id: string, at: string): Promise<boolean> { return this.endings.failQueued(id, at); }

  /** One statement: of concurrent claims, Postgres lets exactly one match the unowned row at the caller's checkpoint. */
  async claim(id: string, owner: StudioRunOwner, options: StudioRunClaimOptions): Promise<boolean> {
    return this.locked("claim a run", owner, (sql) => this.claimRow(sql, id, owner, options));
  }

  /** The claim's one statement, on the caller's transaction. */
  private async claimRow(sql: Transact, id: string, owner: StudioRunOwner, options: StudioRunClaimOptions): Promise<boolean> {
    const result = await sql(`
      UPDATE studio_runs SET status = 'running', owner_pid = $1, owner_server = $2, owner_attempt = $3, attempt = attempt + 1,
        interrupted_at = NULL, updated_at = $4, owner_runtime = $5, owner_incarnation = $6
      WHERE id = $7 AND status = ANY($8::text[]) AND last_checkpoint_id IS NOT DISTINCT FROM $9 AND owner_attempt IS NULL
      RETURNING id
    `, [owner.pid, owner.server, owner.attempt, options.at, runtimeKey(ownRuntime(owner)), runtimeKey(ownIncarnation(owner)), id,
      [...options.from], options.lastCheckpointId]);
    if (result.rows.length !== 1) return false;
    await this.scopeRow(sql, id);
    return true;
  }

  async release(id: string, owner: StudioRunOwner, status: StudioRunStatus, interruptedAt?: string, dropCoreClaim = false): Promise<void> {
    await this.live("release a run", id, owner, (sql) => this.releaseRow(sql, id, owner, status, interruptedAt, dropCoreClaim));
  }

  private releaseRow(sql: Transact, id: string, owner: StudioRunOwner, status: StudioRunStatus, interruptedAt?: string, dropCoreClaim = false): Promise<void> {
    return this.fenced(sql, id, owner, `UPDATE studio_runs SET status = $1, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL,
        interrupted_at = $2, attempt = attempt - 1${dropCoreClaim ? ", core_claim_id = NULL" : ""}
      WHERE id = $3 AND owner_attempt = $4`, [status, interruptedAt ?? null, id, owner.attempt]);
  }

  async attach(id: string, owner: StudioRunOwner, attachment: StudioRunAttachment): Promise<void> {
    await this.live("attach to a run", id, owner, (sql) => this.attachRow(sql, id, owner, attachment));
  }

  private attachRow(sql: Transact, id: string, owner: StudioRunOwner, attachment: StudioRunAttachment): Promise<void> {
    return this.fenced(sql, id, owner, `UPDATE studio_runs SET execution_id = COALESCE($1, execution_id), core_claim_id = COALESCE($2, core_claim_id),
        breakpoints_json = COALESCE($3, breakpoints_json)
      WHERE id = $4 AND owner_attempt = $5`, [attachment.executionId ?? null, attachment.coreClaimId ?? null, json(attachment.breakpoints), id, owner.attempt]);
  }

  async checkpoint(id: string, owner: StudioRunOwner, progress: StudioRunProgress): Promise<void> {
    await this.live("checkpoint a run", id, owner, (sql) => this.checkpointRow(sql, id, owner, progress), progress.checkpoints);
  }

  /** Records a checkpointed event and advances the run's checkpoint in the same transaction. */
  async appendCheckpoint(id: string, owner: StudioRunOwner, event: JsonObject, progress: StudioRunProgress): Promise<number> {
    const before = this.beforeLive(id, owner);
    return transaction(this.pool, "store a checkpointed event", async (sql) => {
      await before?.(sql);
      const seq = await appendRunEvent(sql, id, owner.attempt, event, undefined, runtimeKey(ownRuntime(owner)));
      await this.checkpointRow(sql, id, owner, progress);
      return seq;
    });
  }

  /** The run as of its newest checkpoint: of a long run, only the checkpoints that are not stored yet. */
  private checkpointRow(sql: Transact, id: string, owner: StudioRunOwner, progress: StudioRunProgress): Promise<void> {
    return writePostgresRunCheckpoints(sql, id, progress.checkpoints, true, (checkpointsJson, returning) =>
      this.fencedRow(sql, id, owner, `UPDATE studio_runs SET last_checkpoint_id = $1, steps_json = $2, checkpoints_json = $3, updated_at = $4
      WHERE id = $5 AND owner_attempt = $6`,
      [progress.checkpoints.at(-1)?.id ?? null, JSON.stringify(progress.steps), checkpointsJson, progress.at, id, owner.attempt], returning));
  }

  /** The attempt ended: the run is no longer owned, and its notice (queued by this store's run events, or the caller's) joins the same transaction. */
  async settle(id: string, owner: StudioRunOwner, status: StudioRunStatus, progress: StudioRunProgress, notice?: StudioRunNoticeInsert): Promise<void> {
    await finalWrite(this.pool, this.notices, id, progress.at, async (sql) => {
      await this.settleRow(sql, id, owner, status, progress);
      return true;
    }, undefined, undefined, notice, this.beforeLive(id, owner) ?? (checkpointsInRow(progress.checkpoints) === undefined ? () => Promise.resolve() : undefined));
  }

  private settleRow(sql: Transact, id: string, owner: StudioRunOwner, status: StudioRunStatus, progress: StudioRunProgress): Promise<void> {
    return writePostgresRunCheckpoints(sql, id, progress.checkpoints, false, (checkpointsJson, returning) =>
      this.fencedRow(sql, id, owner, `UPDATE studio_runs SET status = $1, owner_pid = NULL, owner_server = NULL, owner_attempt = NULL, core_claim_id = NULL,
        last_checkpoint_id = $2, steps_json = $3, checkpoints_json = $4, updated_at = $5
      WHERE id = $6 AND owner_attempt = $7`,
      [status, progress.checkpoints.at(-1)?.id ?? null, JSON.stringify(progress.steps), checkpointsJson, progress.at, id, owner.attempt], returning));
  }

  /**
   * A managed owner's recorder writes, bound to one gate's transaction: the same statements as start, attach, checkpoint,
   * settle and the event log's append and completeUnsaved, none of which opens a transaction of its own. The settle queues
   * the attempt's notice in that transaction, as `finalWrite` does.
   */
  private gatedWrites(sql: Transact): StudioGatedRunWrites {
    return {
      start: (start, owner) => this.startRow(sql, start, owner),
      attach: (id, owner, attachment) => this.attachRow(sql, id, owner, attachment),
      checkpoint: (id, owner, progress) => this.checkpointRow(sql, id, owner, progress),
      settle: async (id, owner, status, progress) => {
        await this.settleRow(sql, id, owner, status, progress);
        if (this.notices !== undefined && this.notices.enabled) await this.notices.queueFor(sql, id, progress.at, progress.at);
      },
      append: (runId, ownerAttempt, event, approvalDispatch) => appendRunEvent(sql, runId, ownerAttempt, event, approvalDispatch),
      completeUnsaved: (runId, events) => completeUnsavedRunEvents(sql, runId, events),
      get: (id) => this.entry(sql, id),
      claim: (id, owner, options) => this.claimRow(sql, id, owner, options),
      release: (id, owner, status, interruptedAt, dropCoreClaim) => this.releaseRow(sql, id, owner, status, interruptedAt, dropCoreClaim === true),
      catchUp: (runId, recorded) => catchUpRunEvents(sql, runId, recorded)
    };
  }

  cancelUnowned(id: string, from: readonly StudioRunStatus[], at: string, notice?: StudioRunNoticeInsert): Promise<boolean> {
    return this.endings.cancelUnowned(id, from, at, notice);
  }
  supersede(id: string, at: string): Promise<boolean> { return this.endings.supersede(id, at); }
  cancelOwned(id: string, ownerAttempt: string, at: string): Promise<boolean> { return this.endings.cancelOwned(id, ownerAttempt, at); }
  interrupt(id: string, ownerAttempt: string | undefined, at: string): Promise<boolean> { return this.endings.interrupt(id, ownerAttempt, at); }
  endGone(id: string, ownerAttempt: string | undefined, at: string): Promise<StudioRunStatus | undefined> { return this.endings.endGone(id, ownerAttempt, at); }
  endOwnedRevision(id: string, owner: StudioRunOwner, at: string, cancelled: boolean): Promise<StudioRunStatus | undefined> {
    return this.endings.endOwnedRevision(id, owner, at, cancelled);
  }
  /** Ends the accepted work of a run that ended, and frees its thread reservation, in the work module's gate. */
  settleWork(runId: string, runtime: RuntimeIdentity, state: "terminal" | "cancelled"): Promise<boolean> { return this.revision.settleWork(runId, runtime, state); }
  queueRevision(run: QueuedRunRow, runtime: RuntimeIdentity, work?: QueuedRevisionWork): Promise<void> { return this.revision.queueRevision(run, runtime, work); }
  endQueuedRevision(runId: string, runtime: RuntimeIdentity, status: "failed" | "cancelled", at: string): Promise<boolean> {
    return this.revision.endQueuedRevision(runId, runtime, status, at);
  }
  cancelExpiredQueue(runId: string, runtime: RuntimeIdentity, at: string): Promise<boolean> { return this.revision.cancelExpiredQueue(runId, runtime, at); }
  hasQueuedWork(runId: string): Promise<boolean> { return this.revision.hasQueuedWork(runId); }
  adoptRevisionQueue(runtime: RuntimeIdentity, revisionDigest: string, queuedBy: { readonly pid: number; readonly server: string }):
    Promise<Array<{ readonly runId: string; readonly request: QueuedRevisionRequest }>> { return this.revision.adoptRevisionQueue(runtime, revisionDigest, queuedBy); }
  reserveThreadAdmission(given: ThreadAdmissionInput): Promise<ThreadAdmissionReservation> { return this.revision.reserveThreadAdmission(given); }
  bindThreadAdmission(deploymentId: string, threadId: string, attemptId: string, runId: string): Promise<boolean> {
    return this.revision.bindThreadAdmission(deploymentId, threadId, attemptId, runId);
  }
  releaseThreadAdmission(deploymentId: string, threadId: string, attemptId: string): Promise<boolean> {
    return this.revision.releaseThreadAdmission(deploymentId, threadId, attemptId);
  }
  recordAdmittedRun(given: AdmittedRunRecord): Promise<boolean> { return this.revision.recordAdmittedRun(given); }
  endExpiredRevision(id: string, owner: StudioRunOwner, at: string): Promise<StudioRunStatus | undefined> {
    return this.endings.endExpiredRevision(id, owner, at);
  }
  discardBreakpoints(id: string, owner: StudioRunOwner, takeLive: () => WorkflowBreakpoints | undefined): Promise<string[]> {
    return this.endings.discardBreakpoints(id, owner, takeLive);
  }

  /** One write on its own, or, when it stores checkpoints beside the run's row (a long run's), a transaction of its statements. */
  private alone<T>(operation: string, write: (sql: Transact) => Promise<T>, checkpoints: StudioRunProgress["checkpoints"]): Promise<T> {
    return checkpointsInRow(checkpoints) === undefined ? transaction(this.pool, operation, write) : write(this.sql);
  }

  /** A managed owner's write: the deployment lock first, in the write's own transaction; any other owner's write runs on its own, as before. */
  private locked<T>(operation: string, owner: StudioRunOwner | undefined, write: (sql: Transact) => Promise<T>, checkpoints: StudioRunProgress["checkpoints"] = []): Promise<T> {
    const expected = owner === undefined ? undefined : revisionOwner(owner);
    if (expected === undefined) return this.alone(operation, write, checkpoints);
    return transaction(this.pool, operation, async (sql) => {
      await lockRevisionDeployment(sql, expected.runtime.deploymentId);
      return write(sql);
    });
  }

  /** What a managed owner's settle, checkpoint, attach or release does first, inside its transaction: lock, then its live lease. */
  private beforeLive(id: string, owner: StudioRunOwner): ((sql: Transact) => Promise<void>) | undefined {
    const expected = revisionOwner(owner);
    if (expected === undefined) return undefined;
    return async (sql) => {
      await lockRevisionDeployment(sql, expected.runtime.deploymentId);
      await requireLiveLease(sql, id, expected.runtime);
    };
  }

  /** `locked`, and a managed owner's live lease in the same transaction: no live lease throws StudioRunOwnershipLost and writes nothing. */
  private live<T>(operation: string, id: string, owner: StudioRunOwner, write: (sql: Transact) => Promise<T>, checkpoints: StudioRunProgress["checkpoints"] = []): Promise<T> {
    const before = this.beforeLive(id, owner);
    if (before === undefined) return this.alone(operation, write, checkpoints);
    return transaction(this.pool, operation, async (sql) => {
      await before(sql);
      return write(sql);
    });
  }

  /** `text` plus the owner's runtime fence; StudioRunOwnershipLost when it changed no row (the SQLite store's `fenced`). */
  private async fenced(sql: Transact, id: string, owner: StudioRunOwner, text: string, values: readonly unknown[]): Promise<void> {
    await this.fencedRow(sql, id, owner, text, values, "");
  }

  /** `fenced`, answering what `returning` names of the row it changed. */
  private async fencedRow(sql: Transact, id: string, owner: StudioRunOwner, text: string, values: readonly unknown[], returning: string): Promise<PostgresRows> {
    const result = await sql(`${text} AND owner_runtime IS NOT DISTINCT FROM $${String(values.length + 1)} ${returning}`, [...values, runtimeKey(ownRuntime(owner))]);
    if (result.rowCount !== 1) throw new StudioRunOwnershipLost(id);
    return result;
  }
}
