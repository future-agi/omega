// Each run's policy on the Postgres run store: one concern, runs/durability.ts StudioRunPolicies on the shared database. A
// run's policy (the options it was started with: multitask strategy, on-disconnect, delay, durability, stream options, the run
// it repeats) is written in the transaction that starts the run (`writeRunPolicy`, called by the run's link write), so every
// server on the URL reads the policy the run was started with. `get` is the run's view of it, as the SQLite store builds it:
// the stored policy, whether the run names a webhook, and its notices (never the webhook itself nor a notice's body); a run
// with no policy row that has a webhook or notices gets a policy of the defaults that carries them.

import { isStudioRunNoticeStatus, type RunRecordControl, type StudioRunCancellationReason, type StudioRunEventView, type StudioRunWebhook, type StudioWebhookContext } from "@omega/studio-protocol";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { holdsOnlyStopper, policyToMark, policyWithoutStopper, type StudioStoredRunPolicy } from "./durability.js";
import { query, transaction, type PostgresPool, type Transact } from "./postgres-connection.js";
import { PostgresRevisionOwnership } from "./postgres-revision-ownership.js";
import type { StudioRunNoticeState } from "./run-index.js";

/** What a policy keeps when stored: never what a read adds (the webhook flag, the notices and why they are held). */
function storedForm(policy: StudioStoredRunPolicy): Omit<StudioStoredRunPolicy, "webhook" | "runEvents" | "runEventsHeld"> {
  const { webhook: _webhook, runEvents: _runEvents, runEventsHeld: _runEventsHeld, ...stored } = policy;
  return stored;
}

/** Writes a run's policy on the caller's transaction (the run start's): both the run's rows and the policy commit, or neither does. */
export async function writeRunPolicy(sql: Transact, policy: StudioStoredRunPolicy): Promise<void> {
  const stored = storedForm(policy);
  await sql(`INSERT INTO studio_run_policies (run_id, policy_json, created_at) VALUES ($1, $2, $3)
    ON CONFLICT (run_id) DO UPDATE SET policy_json = EXCLUDED.policy_json`, [stored.runId, JSON.stringify(stored), stored.createdAt]);
}

/** Reads one stored policy, as the row holds it (no webhook flag, no notices), taking the row's lock when `lock`. */
async function readStored(sql: Transact, runId: string, lock: boolean): Promise<StudioStoredRunPolicy | undefined> {
  const row = (await sql(`SELECT policy_json FROM studio_run_policies WHERE run_id = $1${lock ? " FOR UPDATE" : ""}`, [runId])).rows[0];
  return row === undefined ? undefined : JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy;
}

export class PostgresStudioRunPolicyStore {
  private readonly ownership: PostgresRevisionOwnership;

  /** `held`: why this server holds the notices it queues, when it cannot send them (StudioRunEventsOptions.held). */
  constructor(private readonly pool: PostgresPool, private readonly held?: string) {
    this.ownership = new PostgresRevisionOwnership(pool);
  }

  /** One transaction; a managed owner's (given its `runtime`) is the deployment's current-admission gate, holding the revision lock. */
  private transact<T>(operation: string, runtime: RuntimeIdentity | undefined, body: (sql: Transact) => Promise<T>): Promise<T> {
    return runtime === undefined ? transaction(this.pool, operation, body) : this.ownership.withCurrentAdmission(runtime, body);
  }

  private sql(operation: string, text: string, values: readonly unknown[] = []) { return query(this.pool, operation, text, values); }

  /** Stores a run's policy, replacing the one it has. The run start writes it with the run's link instead (one transaction). */
  async set(policy: StudioStoredRunPolicy, runtime?: RuntimeIdentity): Promise<void> {
    await this.transact("record a run's policy", runtime, (sql) => writeRunPolicy(sql, policy));
  }

  /**
   * Read-modify-write of one run's policy in one transaction, under the run's policy lock, so two servers marking one run keep
   * both marks. `change` gets the stored policy (undefined: none) and returns the policy to store, or undefined to store nothing.
   */
  private async mutate(runId: string, change: (current: StudioStoredRunPolicy | undefined) => StudioStoredRunPolicy | undefined,
    runtime: RuntimeIdentity | undefined): Promise<void> {
    await this.transact("update a run's policy", runtime, async (sql) => {
      await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-run-policy:${runId}`]);
      const next = change(await readStored(sql, runId, true));
      if (next !== undefined) await writeRunPolicy(sql, next);
    });
  }

  /** Marks a successful multitask cancellation; never creates a policy for a run without a stored row. */
  markInterrupted(runId: string, runtime?: RuntimeIdentity): Promise<void> { return this.markCancelled(runId, "interrupted", runtime); }

  /** Records why Studio cancelled a run; never creates a policy for a run without a stored row. */
  markCancelled(runId: string, reason: StudioRunCancellationReason, runtime?: RuntimeIdentity): Promise<void> {
    return this.mutate(runId, (current) => current === undefined || holdsOnlyStopper(current) ? undefined : { ...current, cancellationReason: reason }, runtime);
  }

  /** Marks a run superseded by `by` (a decision's state update started it), creating its policy row when it had none. */
  markSuperseded(runId: string, by: string, at: string, runtime?: RuntimeIdentity): Promise<void> {
    return this.mutate(runId, (current) => ({ ...policyToMark(current, runId, at), cancellationReason: "superseded", supersededBy: by }), runtime);
  }

  /** Records why a run that was to start from its thread's state failed to; only a run started that way, with a stored policy, has it. */
  markSeedError(runId: string, diagnostic: { readonly code: string; readonly message: string }, runtime?: RuntimeIdentity): Promise<void> {
    return this.mutate(runId, (current) => current?.seedFromThreadState === true ? { ...current, threadStateError: diagnostic } : undefined, runtime);
  }

  /**
   * Gives `to` the stream fields (`streamMode`, `streamSubgraphs`, `streamResumable`) `from` was started with, next to the policy
   * `to` already has (runs/durability.ts inheritStreamFields on the shared database): `from`'s stored policy is read and `to`'s
   * written in one transaction, under `to`'s policy lock (as `mutate`). Nothing is written when `from` has no policy or none of them.
   */
  async inheritStreamFields(from: string, to: string, at: string, runtime?: RuntimeIdentity): Promise<void> {
    await this.transact("copy a run's stream fields", runtime, async (sql) => {
      const source = await readStored(sql, from, false);
      if (source === undefined) return;
      const { streamMode, streamSubgraphs, streamResumable } = source;
      if (streamMode === undefined && streamSubgraphs === undefined && streamResumable === undefined) return;
      await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-run-policy:${to}`]);
      const own = policyToMark(await readStored(sql, to, true), to, at);
      await writeRunPolicy(sql, { ...own, ...(streamMode === undefined ? {} : { streamMode }), ...(streamSubgraphs === undefined ? {} : { streamSubgraphs }),
        ...(streamResumable === undefined ? {} : { streamResumable }) });
    });
  }

  /** The webhook and context the run's request named, or undefined. */
  async webhookOf(runId: string): Promise<StudioRunWebhook | undefined> {
    const row = (await this.sql("read a run's webhook", "SELECT webhook, context_json FROM studio_run_webhooks WHERE run_id = $1", [runId])).rows[0];
    if (row === undefined) return undefined;
    return {
      webhook: typeof row.webhook === "string" ? row.webhook : null,
      webhookContext: typeof row.context_json === "string" ? JSON.parse(row.context_json) as StudioWebhookContext : null
    };
  }

  /**
   * The run's policy, with whether it names a webhook and its notices (never the webhook itself): runs/durability.ts
   * StudioRunPolicies.get on the shared database. A run started with no policy row of its own that has notices or a webhook gets a
   * policy of the defaults that carries them; a run with neither has no policy. On a server that holds the notices it queues,
   * a run that still waits on a notice also says why (`runEventsHeld`).
   */
  async get(runId: string): Promise<StudioStoredRunPolicy | undefined> {
    const facts = (await this.sql("read a run's policy", `SELECT
        (SELECT policy_json FROM studio_run_policies WHERE run_id = $1) AS policy_json,
        EXISTS (SELECT 1 FROM studio_run_webhooks WHERE run_id = $1) AS named,
        (SELECT status FROM studio_runs WHERE id = $1) AS status,
        COALESCE((SELECT created_at FROM studio_runs WHERE id = $1), (SELECT MIN(created_at) FROM studio_run_notices WHERE run_id = $1)) AS created_at`, [runId])).rows[0];
    const named = facts?.named === true;
    const runEvents = (await this.sql("read a run's notices", `SELECT notice_id, attempt, substring(body from '"event":"([a-z.]+)"') AS event, state, last_code, webhook_status
      FROM studio_run_notices WHERE run_id = $1 ORDER BY attempt ASC, CASE kind WHEN 'wait' THEN 0 ELSE 1 END ASC`, [runId])).rows.map((row): StudioRunEventView => ({
      noticeId: String(row.notice_id), attempt: Number(row.attempt),
      event: row.event === "run.waiting" ? "run.waiting" : row.event === "run.completed" ? "run.completed" : "run.failed", state: String(row.state) as StudioRunNoticeState,
      code: typeof row.last_code === "string" ? row.last_code : null, webhookStatus: typeof row.webhook_status === "string" ? row.webhook_status : null
    }));
    const shown = {
      ...(named ? { webhook: true as const } : {}), ...(runEvents.length === 0 ? {} : { runEvents }),
      ...(this.held !== undefined && this.waitsOnNotice(named, runEvents, facts !== undefined && Object.hasOwn(facts, "status") ? facts.status : undefined) ? { runEventsHeld: this.held } : {})
    };
    const stored = typeof facts?.policy_json === "string" ? policyWithoutStopper(JSON.parse(facts.policy_json) as StudioStoredRunPolicy) : undefined; if (stored !== undefined) return { ...stored, ...shown };
    if (!named && runEvents.length === 0) return undefined;
    return { runId, createdAt: typeof facts?.created_at === "string" ? facts.created_at : "", ...shown };
  }

  /** Whether the run still waits on a notice: one is pending, or it names a webhook and has no final status yet. */
  private waitsOnNotice(named: boolean, runEvents: readonly StudioRunEventView[], status: unknown): boolean {
    if (runEvents.some((event) => event.state === "pending")) return true;
    if (!named) return false;
    return typeof status !== "string" || !isStudioRunNoticeStatus(status);
  }

  /**
   * Records who stopped a run (runs/durability.ts markStopped on the shared database), under the run's policy lock as `mutate`:
   * a run without a policy row gets one that holds only the stopper (a policy read still finds none), and a row that has a
   * stopper keeps it, so the first stopper stays and a later one is dropped.
   */
  async markStopped(runId: string, control: RunRecordControl, runtime?: RuntimeIdentity): Promise<void> {
    await this.transact("record who stopped a run", runtime, async (sql) => {
      await sql("SELECT pg_advisory_xact_lock(hashtext($1))", [`omega-studio-run-policy:${runId}`]);
      const current = await readStored(sql, runId, true);
      if (current === undefined) {
        await sql("INSERT INTO studio_run_policies (run_id, policy_json, created_at) VALUES ($1, $2, $3)", [runId, JSON.stringify({ runId, stoppedBy: control }), control.at]);
      } else if (current.stoppedBy === undefined) {
        await sql("UPDATE studio_run_policies SET policy_json = $2 WHERE run_id = $1", [runId, JSON.stringify({ ...current, stoppedBy: control })]);
      }
    });
  }

  /** Who stopped the run (markStopped), as stored; undefined for a run with none. */
  async stoppedBy(runId: string): Promise<RunRecordControl | undefined> {
    const row = (await this.sql("read who stopped a run", "SELECT policy_json FROM studio_run_policies WHERE run_id = $1", [runId])).rows[0];
    return typeof row?.policy_json === "string" ? (JSON.parse(row.policy_json) as StudioStoredRunPolicy).stoppedBy : undefined;
  }
}
