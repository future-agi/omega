// The run notice queue on the Postgres run store (A7 slice b): runs/run-index.ts StudioRunNotices, statement for statement.
// One row per run, attempt and kind (`UNIQUE (run_id, attempt, kind)`), so a notice queued through two replicas is queued
// once, and only for the run's current attempt. `enqueue` is the owner-fenced write: it locks the run's row with the attempt and runtime fence every owner write of
// the index uses, so a stale attempt (or a run that never existed) queues nothing (StudioRunOwnershipLost). Rows are
// never tied to the run's own row, so deleting a run does not lose a notice still to be sent.

import { ownRuntime, runtimeKey } from "../store/revision-ownership.js";
import type { StudioRunInterruptCode, StudioWebhookContext } from "@omega/studio-protocol";
import { query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import {
  checkNoticeAttempt, noticeFromRow, StudioRunOwnershipLost, type StudioRunEventsOptions, type StudioRunNoticeRow, type StudioRunOwner
} from "./run-index.js";
import { buildRunNoticeBody, planRunNotice, type StudioNoticeRunFacts } from "./run-notice-body.js";
import { postgresNoticeUsage } from "./run-notice-usage.js";
import type { StudioRunNoticeInsert, StudioRunNoticeStore } from "./run-store-records.js";

/** Queues a caller's notice inside the caller's transaction, after its write locked the run's row (run-index.ts insertNotice). */
export async function insertNotice(sql: Transact, runId: string, notice: StudioRunNoticeInsert): Promise<string | undefined> {
  checkNoticeAttempt(runId, (await sql("SELECT attempt FROM studio_runs WHERE id = $1", [runId])).rows[0]?.attempt, notice);
  const queued = await sql(`INSERT INTO studio_run_notices (notice_id, run_id, attempt, kind, environment, body, state, tries, next_try_at, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0, $7, $7) ON CONFLICT DO NOTHING RETURNING notice_id`,
  [notice.noticeId, runId, notice.attempt, notice.kind, notice.environment, notice.body, notice.at]);
  return queued.rows.length === 0 ? undefined : notice.noticeId;
}

/** The studio preset a run's start metadata names (id as text, version as text), as the SQLite read of `studioPreset`; none when absent or malformed. */
function presetOf(startMetadata: unknown): { readonly id: string; readonly version: string } | undefined {
  if (typeof startMetadata !== "string") return undefined;
  try {
    const preset = (JSON.parse(startMetadata) as { studioPreset?: { id?: unknown; version?: unknown } | null } | null)?.studioPreset;
    if (typeof preset?.id !== "string" || preset.version === undefined || preset.version === null) return undefined;
    return { id: preset.id, version: String(preset.version) };
  } catch { return undefined; }
}

export class PostgresStudioRunNoticeStore implements StudioRunNoticeStore {
  private interruptCode: StudioRunInterruptCode = "interrupted";
  private readonly environment: string | undefined;

  /**
   * `runEvents`: as the SQLite store's (runs/run-index.ts StudioRunEventsOptions): given, the write that ends an attempt
   * queues its notice (`queueFor`). `environment`: the environment this store's server sends notices of (default the
   * run events'); none, as SQLite without run events, means `due` finds nothing.
   */
  constructor(private readonly pool: PostgresPool, environment: string | undefined, private readonly runEvents?: StudioRunEventsOptions) {
    this.environment = environment ?? runEvents?.environment;
  }

  /** True when this store queues notices (the server sends run events), as StudioRunNotices.enabled. */
  get enabled(): boolean { return this.runEvents !== undefined; }

  /** From now on an interrupted attempt was cut off by the server's shutdown (`error.code` `shutdown`). */
  shutdown(): void { this.interruptCode = "shutdown"; }

  /** Keeps the webhook and context a run's request named, in a row of their own (runs/durability.ts setWebhook). */
  async setWebhook(runId: string, webhook: { readonly webhook: string | null; readonly webhookContext: StudioWebhookContext | null }): Promise<void> {
    await this.sql("keep a run's webhook", `INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at) VALUES ($1, $2, $3, $4)
      ON CONFLICT (run_id) DO UPDATE SET webhook = EXCLUDED.webhook, context_json = EXCLUDED.context_json`,
    [runId, webhook.webhook, webhook.webhookContext === null ? null : JSON.stringify(webhook.webhookContext), new Date().toISOString()]);
  }

  /**
   * Queues the current attempt's end, or its direct-only pause/wait, once per kind, on `sql`: the caller's transaction,
   * the one whose write ended the attempt (StudioRunNotices.queueFor, statement for statement: the same decision and
   * the same bytes, runs/run-notice-body.ts). Returns the notice id, or undefined when none is owed or one is queued.
   * A direct-delivery end carries core's saved run output, read from core's run records beside this store's tables.
   */
  async queueFor(sql: Transact, runId: string, at: string, endedAt: string = at, revision?: number): Promise<string | undefined> {
    const options = this.runEvents;
    if (options === undefined) return undefined;
    const found = (await sql(`SELECT r.workflow_id, r.status, r.attempt, r.trace_id, r.created_at, r.started_at, r.steps_json, r.checkpoints_json,
        r.start_metadata_json, l.thread_id AS thread_id, w.webhook AS webhook, w.context_json AS context_json
      FROM studio_runs AS r LEFT JOIN studio_run_links AS l ON l.run_id = r.id LEFT JOIN studio_run_webhooks AS w ON w.run_id = r.id
      WHERE r.id = $1`, [runId])).rows[0];
    if (found === undefined) return undefined;
    const row: Record<string, unknown> = Object.assign(Object.create(null) as Record<string, unknown>, found);
    const checkpoints = JSON.parse(String(row.checkpoints_json)) as readonly unknown[];
    const steps = JSON.parse(String(row.steps_json)) as readonly unknown[];
    const highest = (items: readonly unknown[]): number | null => {
      const found = items.map((item) => (item as { superstep?: unknown } | null)?.superstep).filter((value): value is number => typeof value === "number");
      return found.length === 0 ? null : Math.max(...found);
    };
    const last = checkpoints.at(-1);
    const preset = presetOf(row.start_metadata_json);
    const facts: StudioNoticeRunFacts = {
      workflowId: String(row.workflow_id), status: String(row.status), attempt: Number(row.attempt), traceId: row.trace_id,
      createdAt: String(row.created_at), startedAt: String(row.started_at), checkpointJson: last === undefined ? null : JSON.stringify(last),
      checkpointSuperstep: highest(checkpoints), stepSuperstep: highest(steps), threadId: row.thread_id, webhook: row.webhook, contextJson: row.context_json,
      presetId: preset?.id ?? null, presetVersion: preset?.version ?? null
    };
    const plan = planRunNotice(options, facts);
    if (plan === undefined) return undefined;
    if ((await sql("SELECT 1 FROM studio_run_notices WHERE run_id = $1 AND attempt = $2 AND kind = $3", [runId, plan.attempt, plan.kind])).rows.length > 0) return undefined;
    // Core's saved run output (direct delivery only), read in this transaction from core's run records in the same schema,
    // as the SQLite store reads its own file's; null when core saved none (or its table is not there).
    let saved: unknown = null;
    if (options.directOrigins !== undefined && plan.kind === "end" && (facts.status === "succeeded" || facts.status === "failed") &&
      (await sql("SELECT to_regclass('omega_workflow_runs') AS t")).rows[0]?.t !== null) {
      const record = (await sql("SELECT record FROM omega_workflow_runs WHERE id = $1 AND status = $2", [runId, facts.status])).rows[0]?.record as { run?: { output?: unknown } } | undefined;
      saved = record?.run?.output ?? null;
    }
    const { noticeId, body } = buildRunNoticeBody({
      options, interruptCode: this.interruptCode, runId, facts, plan, at, endedAt, ...(revision === undefined ? {} : { revision }),
      usage: await postgresNoticeUsage(sql, runId, plan.started), output: () => saved
    });
    await sql(`INSERT INTO studio_run_notices (notice_id, run_id, attempt, kind, environment, body, state, tries, next_try_at, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, 'pending', 0, $7, $7)`, [noticeId, runId, plan.attempt, plan.kind, options.environment, body, at]);
    return noticeId;
  }

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  enqueue(runId: string, owner: StudioRunOwner, notice: StudioRunNoticeInsert): Promise<string | undefined> {
    return transaction(this.pool, "queue a run notice", async (sql) => {
      // The owner fence, holding the row so the owner cannot change before the notice is stored.
      if ((await sql("SELECT 1 FROM studio_runs WHERE id = $1 AND owner_attempt = $2 AND owner_runtime IS NOT DISTINCT FROM $3 FOR UPDATE",
        [runId, owner.attempt, runtimeKey(ownRuntime(owner))])).rows.length === 0) throw new StudioRunOwnershipLost(runId);
      return insertNotice(sql, runId, notice);
    });
  }

  async forRun(runId: string): Promise<StudioRunNoticeRow[]> {
    return (await this.sql("list a run's notices", "SELECT * FROM studio_run_notices WHERE run_id = $1 ORDER BY attempt ASC, CASE kind WHEN 'wait' THEN 0 ELSE 1 END ASC", [runId])).rows.map(noticeFromRow);
  }

  async get(noticeId: string): Promise<StudioRunNoticeRow | undefined> {
    const row = (await this.sql("read a run notice", "SELECT * FROM studio_run_notices WHERE notice_id = $1", [noticeId])).rows[0];
    return row === undefined ? undefined : noticeFromRow(row);
  }

  async due(now: string, limit: number): Promise<StudioRunNoticeRow[]> {
    if (this.environment === undefined) return [];
    return (await this.sql("list due run notices", `SELECT * FROM studio_run_notices WHERE state = 'pending' AND environment = $1 AND next_try_at <= $2
      ORDER BY created_at ASC, notice_id ASC LIMIT $3`, [this.environment, now, limit])).rows.map(noticeFromRow);
  }

  /** One statement, so of two servers that ask at once each gets other notices, and one that was just settled is not given out. */
  async take(now: string, until: string, limit: number): Promise<StudioRunNoticeRow[]> {
    if (this.environment === undefined) return [];
    const { rows } = await this.sql("take due run notices", `WITH taken AS MATERIALIZED (
        SELECT notice_id FROM studio_run_notices WHERE state = 'pending' AND environment = $1 AND next_try_at <= $2
        ORDER BY created_at ASC, notice_id ASC LIMIT $3 FOR UPDATE SKIP LOCKED)
      UPDATE studio_run_notices AS notice SET next_try_at = $4 FROM taken WHERE notice.notice_id = taken.notice_id RETURNING notice.*`, [this.environment, now, limit, until]);
    return rows.map(noticeFromRow).sort((a, b) => (a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.noticeId < b.noticeId) ? -1 : 1));
  }

  async pendingCount(): Promise<number> {
    const row = (this.environment === undefined
      ? await this.sql("count pending run notices", "SELECT COUNT(*) AS n FROM studio_run_notices WHERE state = 'pending'")
      : await this.sql("count pending run notices", "SELECT COUNT(*) AS n FROM studio_run_notices WHERE state = 'pending' AND environment = $1", [this.environment])).rows[0];
    return Number(row?.n ?? 0);
  }

  async sent(noticeId: string, at: string, accepted: { readonly eventId: string | null; readonly webhookStatus: string | null }, status = 202): Promise<void> {
    await this.sql("settle a run notice", `UPDATE studio_run_notices SET state = 'sent', tries = tries + 1, last_status = $1, last_code = NULL, event_id = $2,
      webhook_status = $3, settled_at = $4 WHERE notice_id = $5 AND state = 'pending'`, [status, accepted.eventId, accepted.webhookStatus, at, noticeId]);
  }

  async rejected(noticeId: string, at: string, status: number, code: string): Promise<void> {
    await this.sql("settle a run notice", `UPDATE studio_run_notices SET state = 'rejected', tries = tries + 1, last_status = $1, last_code = $2, settled_at = $3
      WHERE notice_id = $4 AND state = 'pending'`, [status, code, at, noticeId]);
  }

  async retryLater(noticeId: string, nextTryAt: string, status: number | null, code: string): Promise<void> {
    await this.sql("retry a run notice", `UPDATE studio_run_notices SET tries = tries + 1, next_try_at = $1, last_status = $2, last_code = $3
      WHERE notice_id = $4 AND state = 'pending'`, [nextTryAt, status, code, noticeId]);
  }

  async expire(createdBefore: string, at: string): Promise<number> {
    return (await this.sql("expire run notices", `UPDATE studio_run_notices SET state = 'expired', last_code = 'expired', settled_at = $1
      WHERE state = 'pending' AND created_at < $2`, [at, createdBefore])).rowCount ?? 0;
  }

  /** One statement, so two replicas capping at once never expire more than the excess between them. */
  async capPending(max: number, at: string): Promise<number> {
    return (await this.sql("cap pending run notices", `UPDATE studio_run_notices SET state = 'expired', last_code = 'queue_cap', settled_at = $1
      WHERE notice_id IN (SELECT notice_id FROM studio_run_notices WHERE state = 'pending' ORDER BY created_at ASC, notice_id ASC
        LIMIT GREATEST((SELECT COUNT(*) FROM studio_run_notices WHERE state = 'pending') - $2, 0))
      AND state = 'pending'`, [at, max])).rowCount ?? 0;
  }

  async purge(settledBefore: string): Promise<number> {
    return (await this.sql("purge run notices", "DELETE FROM studio_run_notices WHERE state <> 'pending' AND settled_at < $1", [settledBefore])).rowCount ?? 0;
  }

  async deleteForRun(runId: string): Promise<void> {
    await this.sql("delete a run's notices", "DELETE FROM studio_run_notices WHERE run_id = $1", [runId]);
  }
}
