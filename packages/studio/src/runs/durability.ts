// What each run was started with, and what a rollback left behind: one concern, the dev store's record of a run's
// policy. A run's durability (`sync`: every checkpoint is saved as it happens; `exit`: only when the run stops) is
// read by the recorder; its other start options (multitask strategy, on-disconnect, delay, the run it repeats)
// are reported with the run. A rolled-back run leaves a tombstone, so a read of it says it was rolled back
// instead of that it never existed. Rows sit beside Studio's run index and never inside core's record.

import {
  isStudioRunNoticeStatus, STUDIO_RESTART_BEFORE_START_MESSAGE, STUDIO_RESTART_QUEUED_MESSAGE,
  type StudioDurability, type StudioRunCancellationReason, type StudioMultitaskStrategy, type StudioOnDisconnect, type StudioRunEventView, type StudioRunPolicy,
  type StudioRunPolicyView, type StudioRunStarter, type StudioRunStreamOptions, type StudioRunWebhook, type StudioWebhookContext, type RunRecordControl
} from "@omega/studio-protocol";
import type { JsonObject } from "@omega/core";
import type { SqliteConnection } from "../store/sqlite.js";
import type { RuntimeIdentity } from "../store/revision-ownership.js";
import { StudioRunNotices } from "./run-index.js";

/** A run's policy as stored: its start options, when it may start, the run it repeats and who queued it. */
export interface StudioStoredRunPolicy extends StudioRunPolicy, StudioRunStreamOptions {
  readonly runId: string;
  /** ISO time before which a queued run does not start. */
  readonly startAfter?: string;
  readonly rerunOf?: string;
  /**
   * Why Studio cancelled this run itself: a successful multitask interrupt (it cannot be continued), or a restart before
   * it started (its delayed start, or its turn in the queue), or a decision's state update superseded it. A user's cancel sets none.
   */
  readonly cancellationReason?: StudioRunCancellationReason;
  /** The run that carries on for this one (a decision's state update), when superseded. */
  readonly supersededBy?: string;
  /** Runtime lease authority when managed; otherwise legacy process/server liveness. */
  readonly queuedBy?: { readonly pid: number; readonly server: string; readonly runtime?: RuntimeIdentity; readonly incarnation?: RuntimeIdentity };
  /** The authorization stamp a queued stateless bridge run was accepted under: its kept pause's thread carries it (K3-A1). */
  readonly keptStamp?: Readonly<Record<string, string>>;
  /** Internal handle principal recorded at admission; omitted from public policy views. */
  readonly askPrincipal?: string;
  /** Studio selected (or will select at dispatch) the checkpoint in the input's `threadState` metadata. */
  readonly threadStateSeeded?: true;
  /** Busy enqueue captures thread checkpoint state at dispatch, not admission. */
  readonly seedFromThreadState?: true;
  readonly threadStateError?: { readonly code: string; readonly message: string };
  /** Who started the run, stamped once at its start (threads/run-starter.ts); never copied to a fork, a Run again or a replay. */
  readonly startedBy?: StudioRunStarter; /** Who stopped the run first (markStopped): stored only, a policy read (`get`) leaves it out. */ readonly stoppedBy?: RunRecordControl;
  readonly createdAt: string;
  /** Read, never stored with the policy: true when the run names a webhook (its value stays in its own row). */
  readonly webhook?: true;
  /** Read, never stored with the policy: the run's notices, on a server that sends run events. */
  readonly runEvents?: readonly StudioRunEventView[];
  /** Read, never stored with the policy: why this server holds the run's notices (StudioRunEventsOptions.held). */
  readonly runEventsHeld?: string;
}

/** Start options that a decision carrying a state write can carry to its fork. */
export function inheritedStudioRunOptions(policy: StudioStoredRunPolicy): StudioRunPolicy & StudioRunStreamOptions {
  const { multitaskStrategy, onDisconnect, durability, streamMode, streamSubgraphs, streamResumable } = policy;
  return { ...(multitaskStrategy === undefined ? {} : { multitaskStrategy }),
    ...(onDisconnect === undefined ? {} : { onDisconnect }), ...(durability === undefined ? {} : { durability }),
    ...(streamMode === undefined ? {} : { streamMode }), ...(streamSubgraphs === undefined ? {} : { streamSubgraphs }),
    ...(streamResumable === undefined ? {} : { streamResumable }) };
}

export interface StudioRunTombstone {
  readonly runId: string;
  readonly threadId: string | null;
  readonly rolledBackAt: string;
}

export function setupRunPolicySchema(db: SqliteConnection): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_run_policies (run_id TEXT PRIMARY KEY, policy_json TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS studio_run_tombstones (run_id TEXT PRIMARY KEY, thread_id TEXT, rolled_back_at TEXT NOT NULL);
  `);
}

export class StudioRunPolicies {
  /** `notices`: the store's notice queue, so a run's policy can say that this server holds its notices, and why. */
  constructor(private readonly db: SqliteConnection, private readonly notices?: StudioRunNotices) {}

  set(policy: StudioStoredRunPolicy): void {
    const { webhook: _webhook, runEvents: _runEvents, runEventsHeld: _runEventsHeld, ...stored } = policy;
    this.db.prepare(`INSERT INTO studio_run_policies (run_id, policy_json, created_at) VALUES (?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET policy_json = excluded.policy_json`).run(stored.runId, JSON.stringify(stored), stored.createdAt);
  }

  /** Marks a successful multitask cancellation; never creates a policy for a run without a stored row. */
  markInterrupted(runId: string): void { this.markCancelled(runId, "interrupted"); }

  /** Records why Studio cancelled a run; never creates a policy for a run without a stored row. */
  markCancelled(runId: string, reason: StudioRunCancellationReason): void {
    const row = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(runId);
    if (row === undefined) return;
    const policy = JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy;
    this.db.prepare("UPDATE studio_run_policies SET policy_json = ? WHERE run_id = ?")
      .run(JSON.stringify({ ...policy, cancellationReason: reason }), runId);
  }

  /** Marks a run superseded by `by` (a decision's state update started it), creating its policy row when it had none. */
  markSuperseded(runId: string, by: string, at: string): void {
    const row = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(runId);
    const policy = policyToMark(row === undefined ? undefined : JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy, runId, at);
    this.set({ ...policy, cancellationReason: "superseded", supersededBy: by });
  }

  /**
   * Gives `to` the stream fields (`streamMode`, `streamSubgraphs`, `streamResumable`) `from` was started with, next to the policy
   * `to` already has, so a run started again from a cron's run reports them as the cron's did.
   */
  inheritStreamFields(from: string, to: string, at: string): void {
    const source = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(from);
    if (source === undefined) return;
    const { streamMode, streamSubgraphs, streamResumable } = JSON.parse(String(source.policy_json)) as StudioStoredRunPolicy;
    if (streamMode === undefined && streamSubgraphs === undefined && streamResumable === undefined) return;
    const row = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(to);
    const own = policyToMark(row === undefined ? undefined : JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy, to, at);
    this.set({ ...own, ...(streamMode === undefined ? {} : { streamMode }), ...(streamSubgraphs === undefined ? {} : { streamSubgraphs }),
      ...(streamResumable === undefined ? {} : { streamResumable }) });
  }

  /** Gives `to` the webhook and start options (multitask strategy, on-disconnect, durability) `from` was started with. */
  inherit(from: string, to: string, at: string): void {
    const webhook = this.webhookOf(from);
    if (webhook !== undefined) this.setWebhook(to, webhook);
    const row = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(from);
    const stored = row === undefined ? undefined : JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy; if (stored === undefined || holdsOnlyStopper(stored)) return;
    this.set({ runId: to, createdAt: at, ...inheritedStudioRunOptions(stored) });
  }

  /**
   * The run's policy, with whether it names a webhook and its notices (never the webhook itself). A run started with no
   * policy row of its own (a fork or a replay from a checkpoint) that has notices gets a policy of the defaults that
   * carries them, so its view shows them too; a run with neither has no policy. On a server that holds the notices it
   * queues, a run that still waits on a notice also says why (`runEventsHeld`): one of its notices is pending, or it
   * names a webhook and has not ended, so its notice is still to come. A run whose notices were all sent, refused or
   * expired, and that has ended, says nothing of it.
   */
  get(runId: string): StudioStoredRunPolicy | undefined {
    const row = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(runId);
    const named = this.db.prepare("SELECT 1 AS named FROM studio_run_webhooks WHERE run_id = ?").get(runId) !== undefined;
    const runEvents = (this.notices ?? new StudioRunNotices(this.db, undefined)).viewsOf(runId);
    const held = this.notices?.held;
    const shown = {
      ...(named ? { webhook: true as const } : {}), ...(runEvents.length === 0 ? {} : { runEvents }),
      ...(held !== undefined && this.waitsOnNotice(runId, named, runEvents) ? { runEventsHeld: held } : {})
    };
    const stored = row === undefined ? undefined : policyWithoutStopper(JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy); if (stored !== undefined) return { ...stored, ...shown };
    if (!named && runEvents.length === 0) return undefined;
    const created: unknown = this.db.prepare(`SELECT COALESCE((SELECT created_at FROM studio_runs WHERE id = ?),
      (SELECT MIN(created_at) FROM studio_run_notices WHERE run_id = ?)) AS created_at`).get(runId, runId)?.created_at;
    return { runId, createdAt: typeof created === "string" ? created : "", ...shown };
  }

  /**
   * Whether the run still waits on a notice: one of its notices is pending, or it names a webhook and its index row has
   * no final status yet (not started, queued, running, waiting or paused), so the notice of its end is still to come.
   */
  private waitsOnNotice(runId: string, named: boolean, runEvents: readonly StudioRunEventView[]): boolean {
    if (runEvents.some((event) => event.state === "pending")) return true;
    if (!named) return false;
    const status: unknown = this.db.prepare("SELECT status FROM studio_runs WHERE id = ?").get(runId)?.status;
    return typeof status !== "string" || !isStudioRunNoticeStatus(status);
  }

  /**
   * Keeps the webhook and context a run's request named, in a row of their own: a run's view says only that it has
   * one. A notice copies them when an attempt of the run ends; a rerun carries them unless it sends none.
   */
  setWebhook(runId: string, webhook: StudioRunWebhook): void {
    this.db.prepare(`INSERT INTO studio_run_webhooks (run_id, webhook, context_json, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET webhook = excluded.webhook, context_json = excluded.context_json`)
      .run(runId, webhook.webhook, webhook.webhookContext === null ? null : JSON.stringify(webhook.webhookContext), new Date().toISOString());
  }

  /** The webhook and context the run's request named, or undefined. */
  webhookOf(runId: string): StudioRunWebhook | undefined {
    const row = this.db.prepare("SELECT webhook, context_json FROM studio_run_webhooks WHERE run_id = ?").get(runId);
    if (row === undefined) return undefined;
    return {
      webhook: typeof row.webhook === "string" ? row.webhook : null,
      webhookContext: typeof row.context_json === "string" ? JSON.parse(row.context_json) as StudioWebhookContext : null
    };
  }

  /** Policies of runs a server queued (for the start-up sweep of queued runs whose server is gone). */
  queued(): StudioStoredRunPolicy[] {
    return this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE policy_json LIKE '%\"queuedBy\"%'").all()
      .map((row) => JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy);
  }

  delete(runId: string): void { this.db.prepare("DELETE FROM studio_run_policies WHERE run_id = ?").run(runId); }

  tombstone(stone: StudioRunTombstone): void {
    this.db.prepare("INSERT OR REPLACE INTO studio_run_tombstones (run_id, thread_id, rolled_back_at) VALUES (?, ?, ?)")
      .run(stone.runId, stone.threadId, stone.rolledBackAt);
  }

  tombstoneOf(runId: string): StudioRunTombstone | undefined {
    const row = this.db.prepare("SELECT * FROM studio_run_tombstones WHERE run_id = ?").get(runId);
    return row === undefined ? undefined
      : { runId: String(row.run_id), threadId: typeof row.thread_id === "string" ? row.thread_id : null, rolledBackAt: String(row.rolled_back_at) };
  }

  /**
   * Records who stopped a run, in one statement: a run without a policy row gets one that holds only the stopper (a policy read
   * still finds none), and a row that has a stopper keeps it, so the first stopper stays and a later one is dropped.
   */
  markStopped(runId: string, control: RunRecordControl): void {
    this.db.prepare(`INSERT INTO studio_run_policies (run_id, policy_json, created_at) VALUES (?, ?, ?)
      ON CONFLICT(run_id) DO UPDATE SET policy_json = json_set(policy_json, '$.stoppedBy', json(?)) WHERE json_type(policy_json, '$.stoppedBy') IS NULL`)
      .run(runId, JSON.stringify({ runId, stoppedBy: control }), control.at, JSON.stringify(control));
  }

  /** Who stopped the run (markStopped), as stored; undefined for a run with none. */
  stoppedBy(runId: string): RunRecordControl | undefined {
    const row = this.db.prepare("SELECT policy_json FROM studio_run_policies WHERE run_id = ?").get(runId);
    return row === undefined ? undefined : (JSON.parse(String(row.policy_json)) as StudioStoredRunPolicy).stoppedBy;
  }
}

/** The policy a run's view reports; runs started before Studio kept one report none. */
export function runPolicyView(policy: StudioStoredRunPolicy | undefined): StudioRunPolicyView | undefined {
  if (policy === undefined) return undefined;
  return {
    multitaskStrategy: policy.multitaskStrategy ?? null as StudioMultitaskStrategy | null,
    onDisconnect: policy.onDisconnect ?? "continue" as StudioOnDisconnect,
    afterSeconds: policy.afterSeconds ?? null,
    durability: policy.durability ?? "sync" as StudioDurability,
    startAfter: policy.startAfter ?? null,
    rerunOf: policy.rerunOf ?? null,
    ...(policy.streamMode === undefined ? {} : { streamMode: policy.streamMode }),
    ...(policy.streamSubgraphs === undefined ? {} : { streamSubgraphs: policy.streamSubgraphs }),
    ...(policy.streamResumable === undefined ? {} : { streamResumable: policy.streamResumable }),
    ...(policy.cancellationReason === undefined ? {} : { cancellationReason: policy.cancellationReason }),
    ...(policy.cancellationReason === "studio_restart_before_start" ? { cancellationMessage: STUDIO_RESTART_BEFORE_START_MESSAGE }
      : policy.cancellationReason === "studio_restart_queued" ? { cancellationMessage: STUDIO_RESTART_QUEUED_MESSAGE } : {}),
    ...(policy.supersededBy === undefined ? {} : { supersededBy: policy.supersededBy }),
    ...(policy.webhook === true ? { webhook: true as const } : {}),
    ...(policy.runEvents === undefined || policy.runEvents.length === 0 ? {} : { runEvents: policy.runEvents }),
    ...(policy.runEventsHeld === undefined ? {} : { runEventsHeld: policy.runEventsHeld })
  };
}

/** Whether the recorder saves a checkpoint as it happens (`sync`, and `async`, which only a LangGraph bridge entry's process defers) or leaves it for the run's end (`exit`). */
export function savesCheckpointsAsTheyHappen(durability: StudioDurability | undefined): boolean {
  return durability !== "exit";
}

/**
 * The copy of an event a run with durability `exit` stores while it executes: an event that carries a checkpoint
 * (`workflow.checkpointed`, `workflow.waiting`) keeps only the checkpoint's id, with `checkpointSaved: false`, so
 * nothing on disk holds a checkpoint the run has not saved; the full event replaces it when the attempt settles
 * (runs/checkpoint-persistence.ts). Any other event is stored as it is.
 */
export function withUnsavedCheckpoint(event: JsonObject): JsonObject {
  const { checkpoint, ...rest } = event;
  if (checkpoint === undefined) return event;
  const id = typeof checkpoint === "object" && checkpoint !== null && !Array.isArray(checkpoint) ? checkpoint.id : undefined;
  return { ...rest, ...(typeof id === "string" ? { checkpointId: id } : {}), checkpointSaved: false };
}

/** Whether a stored policy row holds only its run's stopper: markStopped wrote it for a run with no policy (it has no `createdAt`). */
export function holdsOnlyStopper(policy: StudioStoredRunPolicy): boolean {
  return !Object.hasOwn(policy, "createdAt");
}

/** A stored row's policy as a policy read shows it: without its stopper, and none for a row that holds only the stopper. */
export function policyWithoutStopper(policy: StudioStoredRunPolicy): StudioStoredRunPolicy | undefined {
  if (holdsOnlyStopper(policy)) return undefined;
  const { stoppedBy: _stoppedBy, ...shown } = policy;
  return shown;
}

/** The policy a mark extends: the stored one, else a policy of the run created at `at` that keeps the stopper a stopper's row holds. */
export function policyToMark(stored: StudioStoredRunPolicy | undefined, runId: string, at: string): StudioStoredRunPolicy {
  return stored !== undefined && !holdsOnlyStopper(stored) ? stored : { ...stored, runId, createdAt: at };
}
