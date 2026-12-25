// What a run notice says and when one is due, shared by the SQLite store (runs/run-index.ts StudioRunNotices.queueFor) and
// the Postgres store (runs/postgres-run-notices.ts queueFor), so the two queue the same bytes for the same run: the rows
// each reads differ, the decision and the body do not. Pure: no database access, no clock.

import { AsyncLocalStorage } from "node:async_hooks";
import type { AgentWorkflowCheckpoint } from "@omega/core";
import {
  buildStudioRunNotice, isStudioRunNoticeStatus, serializeStudioRunNotice, studioRunNoticeId,
  type StudioRunInterruptCode, type StudioRunNoticeUsage, type StudioWebhookContext
} from "@omega/studio-protocol";
import type { StudioRunEventsOptions } from "./run-index.js";
import { publicCheckpointState } from "../checkpoint-public-state.js";
import type { StudioReviewerNotes } from "../content-lane/reviewer-notes.js";

const noticeRedaction = new AsyncLocalStorage<StudioReviewerNotes>();

/** The mask for the notice queued by this settlement, including the async store's transaction. */
export function withRunNoticeRedaction<T>(notes: StudioReviewerNotes | undefined, settle: () => T): T {
  return notes === undefined ? settle() : noticeRedaction.run(notes, settle);
}

/** What a store reads of a run to build its notice (one row: the index row, its thread link and its webhook). */
export interface StudioNoticeRunFacts {
  readonly workflowId: string;
  readonly status: string;
  /** The index row's attempt count: 0 for a run that never started. */
  readonly attempt: number;
  readonly traceId: unknown;
  readonly createdAt: string;
  readonly startedAt: string;
  /** The run's last checkpoint as stored JSON (a wait carries it), or null/undefined. */
  readonly checkpointJson: unknown;
  /** The highest superstep of the run's checkpoints and of its steps, when it has any. */
  readonly checkpointSuperstep: unknown;
  readonly stepSuperstep: unknown;
  readonly threadId: unknown;
  readonly webhook: unknown;
  readonly contextJson: unknown;
  /** The studio preset the run started from (`start_metadata_json` studioPreset), when it names one: its id and version as text. */
  readonly presetId?: unknown;
  readonly presetVersion?: unknown;
}

/** Which notice a run's current attempt owes: its kind and attempt number. */
export interface StudioNoticePlan {
  readonly kind: "end" | "wait";
  readonly attempt: number;
  readonly started: boolean;
}

/** The notice this attempt owes, or undefined when it owes none (a direct-only server and a run naming no webhook; a status not notified). */
export function planRunNotice(options: StudioRunEventsOptions, facts: StudioNoticeRunFacts): StudioNoticePlan | undefined {
  if (options.directOrigins !== undefined && typeof facts.webhook !== "string") return undefined;
  const kind = options.directOrigins !== undefined && (facts.status === "waiting" || facts.status === "paused") ? "wait" : "end";
  if (kind === "end" && !isStudioRunNoticeStatus(facts.status)) return undefined;
  // A run that never started (cancelled or failed while queued) has attempt 0 in the index: its notice is attempt 1.
  return { kind, attempt: Math.max(1, Number(facts.attempt)), started: Number(facts.attempt) > 0 };
}

/**
 * The notice's stored bytes. `output` is core's saved output of a run that ended, read by the caller from where core's
 * records are (direct delivery only; null when none is saved).
 */
export function buildRunNoticeBody(input: {
  readonly options: StudioRunEventsOptions;
  readonly interruptCode: StudioRunInterruptCode;
  readonly runId: string;
  readonly facts: StudioNoticeRunFacts;
  readonly plan: StudioNoticePlan;
  readonly at: string;
  readonly endedAt: string;
  readonly revision?: number;
  /** What the run used until now, over all its attempts (run-notice-usage.ts); null when it is not known. */
  readonly usage: StudioRunNoticeUsage | null;
  readonly output: () => unknown;
}): { readonly noticeId: string; readonly body: string } {
  const { options, interruptCode, runId, facts, plan, at, endedAt } = input;
  const status = facts.status;
  const { kind, attempt, started } = plan;
  const steps = [facts.checkpointSuperstep, facts.stepSuperstep].filter((value): value is number | bigint => typeof value === "number" || typeof value === "bigint").map(Number);
  const parsedAt = Date.parse(at);
  const noticeId = studioRunNoticeId(Number.isFinite(parsedAt) ? parsedAt : Date.now());
  const checkpoint = kind === "wait" ? JSON.parse(String(facts.checkpointJson ?? "null")) as AgentWorkflowCheckpoint | null : null;
  // Callers read the public state: the goto line's internal markers are left out (checkpoint-public-state.ts).
  const notes = noticeRedaction.getStore();
  const publicState = checkpoint === null ? undefined : publicCheckpointState(notes?.redact(checkpoint.state) ?? checkpoint.state);
  const omitted = checkpoint !== null && new TextEncoder().encode(JSON.stringify(publicState)).byteLength > 65_536;
  const revision = input.revision ?? options.revision;
  const context = typeof facts.contextJson === "string" ? JSON.parse(facts.contextJson) as StudioWebhookContext : null;
  let body = isStudioRunNoticeStatus(status) ? serializeStudioRunNotice(buildStudioRunNotice({
    noticeId, runId, threadId: typeof facts.threadId === "string" ? facts.threadId : null, workflowId: facts.workflowId,
    revision, environment: options.environment, status, attempt,
    preset: facts.presetId === null || facts.presetId === undefined ? null : { id: facts.presetId as string, version: Number(facts.presetVersion) },
    trigger: { kind: options.triggerKind ?? "api", cronId: null },
    createdAt: facts.createdAt, startedAt: started ? facts.startedAt : null, endedAt,
    supersteps: steps.length === 0 ? 0 : Math.max(...steps) + 1,
    ...(status === "interrupted" ? { interruptCode } : {}),
    traceId: typeof facts.traceId === "string" ? facts.traceId : null,
    webhook: typeof facts.webhook === "string" ? facts.webhook : null,
    webhookContext: context, usage: input.usage
  })) : JSON.stringify({
    protocol: "omega-run-callback/v1", notice_id: noticeId, event: "run.waiting",
    run: {
      id: runId, thread_id: typeof facts.threadId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(facts.threadId) ? facts.threadId : null,
      assistant_id: null, workflow_id: facts.workflowId, revision, environment: options.environment,
      status, attempt, trigger: { kind: options.triggerKind ?? "api", cron_id: null },
      created_at: facts.createdAt, started_at: started ? facts.startedAt : null, ended_at: endedAt,
      supersteps: steps.length === 0 ? 0 : Math.max(...steps) + 1, error: null, output: null,
      trace_id: typeof facts.traceId === "string" && /^(?!0{32})[0-9a-f]{32}$/.test(facts.traceId) ? facts.traceId : null,
      webhook: facts.webhook, webhook_context: context,
      checkpoint: checkpoint === null ? null : {
        id: checkpoint.id, superstep: checkpoint.superstep, state: omitted ? null : publicState,
        ...(omitted ? { state_omitted: "too_large" } : {})
      }
    },
    usage: input.usage
  });
  if (options.directOrigins !== undefined && kind === "end") {
    // Core's run output, read once inside terminal settlement, never a last step or a later retry's record.
    const notice = JSON.parse(body) as { run: Record<string, unknown> };
    const output = input.output();
    body = JSON.stringify({ ...notice, protocol: "omega-run-callback/v1", run: { ...notice.run, output: notes?.redactContent(output) ?? output } });
  }
  return { noticeId, body };
}
