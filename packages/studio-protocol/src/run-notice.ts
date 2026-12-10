// The run notice: one concern, what a server that sends run events reports when an attempt of a run ends. Its
// protocol is `omega-deploy-run-event/v1`, a JSON object the server serializes once, when it queues the notice, and
// sends unchanged until the run events route acknowledges it. The route forwards it to the webhooks of the
// deployment's workspace (and to the run's own `webhook`). A notice carries the run's ids, status, attempt, times
// and webhook, and the id and version of the preset it ran with (never the preset's name, agents or other metadata),
// and never its input, output, metadata, error message, or any identity of the organization,
// workspace, project or deployment. Each notice has its own id, a UUIDv7, which the route uses to drop repeats.
//
// Browser-safe: no Node or `@omega/core` imports at runtime.

import type { StudioWebhookContext } from "./webhook.js";

/** The protocol identifier carried by deployment run notices. */
export const STUDIO_RUN_NOTICE_PROTOCOL = "omega-deploy-run-event/v1";

/** The statuses that end an attempt and are notified. A paused, waiting, queued or running run is never notified. */
export type StudioRunNoticeStatus = "succeeded" | "failed" | "cancelled" | "interrupted";
const NOTICE_STATUSES: readonly string[] = ["succeeded", "failed", "cancelled", "interrupted"];

/** The notice event: `run.completed` for success or `run.failed` for failure, cancellation or interruption. */
export type StudioRunNoticeEvent = "run.completed" | "run.failed";

/** Why an interrupted attempt stopped: its process went away (`interrupted`) or the server was shut down (`shutdown`). */
export type StudioRunInterruptCode = "interrupted" | "shutdown";

/** The error of an attempt that did not succeed: its class and a code, never its message. */
export interface StudioRunNoticeError {
  readonly type: string;
  readonly code: string;
}

/** Token counts and model-call count carried by a run notice when usage is available. */
export interface StudioRunNoticeUsage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens: number;
  readonly model_calls: number;
}

/** The preset a run used, as a notice names it. */
export interface StudioRunNoticePreset {
  /** The preset's id. */
  readonly id: string;
  /** The preset's version the run used, an integer from 1. */
  readonly version: number;
}

/** Run identity, outcome, timing and webhook details carried by a notice for an ended attempt. */
export interface StudioRunNoticeRun {
  readonly id: string;
  readonly thread_id: string | null;
  /** The id of the preset the run used (LangGraph's assistant_id); null for a run without one. */
  readonly assistant_id: string | null;
  /** The preset and version the run used: only these two, never its name or settings; null for a run without one. */
  readonly preset: StudioRunNoticePreset | null;
  readonly workflow_id: string;
  readonly revision: number;
  readonly environment: string;
  readonly status: StudioRunNoticeStatus;
  readonly attempt: number;
  readonly trigger: { readonly kind: string; readonly cron_id: string | null };
  readonly created_at: string;
  readonly started_at: string | null;
  readonly ended_at: string;
  readonly supersteps: number;
  readonly error: StudioRunNoticeError | null;
  readonly trace_id: string | null;
  readonly webhook: string | null;
  readonly webhook_context: StudioWebhookContext | null;
}

/** The versioned run-event payload for an ended attempt, with its notice id, run details and nullable usage. */
export interface StudioRunNotice {
  readonly protocol: typeof STUDIO_RUN_NOTICE_PROTOCOL;
  readonly notice_id: string;
  readonly event: StudioRunNoticeEvent;
  readonly run: StudioRunNoticeRun;
  readonly usage: StudioRunNoticeUsage | null;
}

/** What the server knows about an attempt that just ended. */
export interface StudioRunNoticeFacts {
  readonly noticeId: string;
  readonly runId: string;
  readonly threadId: string | null;
  readonly assistantId?: string | null;
  /** The preset the run used (its metadata's `studioPreset`); only its id and version are sent. */
  readonly preset?: { readonly id: string; readonly version: number } | null;
  readonly workflowId: string;
  /** The deployment's revision (an integer, at least 1). */
  readonly revision: number;
  /** The deployment's environment (`production`, `preview`). */
  readonly environment: string;
  readonly status: StudioRunNoticeStatus;
  /** The attempt's number, from 1; a Continue is a new attempt. */
  readonly attempt: number;
  readonly trigger: { readonly kind: string; readonly cronId: string | null };
  readonly createdAt: string;
  /** Null for a run that never started (cancelled or failed while queued). */
  readonly startedAt: string | null;
  readonly endedAt: string;
  readonly supersteps: number;
  /** For an interrupted attempt (default `interrupted`). */
  readonly interruptCode?: StudioRunInterruptCode;
  /** The run's trace id; sent only when it is 32 lowercase hex digits, not all zeros. */
  readonly traceId: string | null;
  readonly webhook: string | null;
  readonly webhookContext: StudioWebhookContext | null;
  readonly usage?: StudioRunNoticeUsage | null;
}

// `RegExp.prototype.test` as it was when this module loaded, so the answer for a preset id cannot be chosen later.
const REGEXP_TEST = RegExp.prototype.test;
const regExpTest = (pattern: RegExp, value: string): boolean => Reflect.apply(REGEXP_TEST, pattern, [value]) as boolean;

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const TRACE_ID = /^(?!0{32})[0-9a-f]{32}$/;

/** Checks whether a status is notified when an attempt ends: succeeded, failed, cancelled or interrupted. */
export function isStudioRunNoticeStatus(status: string): status is StudioRunNoticeStatus {
  return NOTICE_STATUSES.includes(status);
}

/**
 * Builds the notice of an attempt that ended, in the contract's key order. Times are written with milliseconds and
 * `Z`, and kept in order (created, then started, then ended: a clock that ran backwards moves the later time up), so
 * the route never refuses a notice for a value the runtime produced.
 */
export function buildStudioRunNotice(facts: StudioRunNoticeFacts): StudioRunNotice {
  const createdAt = isoMillis(facts.createdAt, facts.endedAt);
  const startedAt = facts.startedAt === null ? null : later(isoMillis(facts.startedAt, createdAt), createdAt);
  const endedAt = later(isoMillis(facts.endedAt, createdAt), startedAt ?? createdAt);
  const preset = noticePreset(facts.preset);
  return {
    protocol: STUDIO_RUN_NOTICE_PROTOCOL,
    notice_id: facts.noticeId,
    event: facts.status === "succeeded" ? "run.completed" : "run.failed",
    run: {
      id: facts.runId,
      thread_id: facts.threadId !== null && ID.test(facts.threadId) ? facts.threadId : null,
      assistant_id: preset?.id ?? (facts.assistantId !== undefined && facts.assistantId !== null && ID.test(facts.assistantId) ? facts.assistantId : null),
      preset,
      workflow_id: facts.workflowId,
      revision: facts.revision,
      environment: facts.environment,
      status: facts.status,
      attempt: Math.max(1, Math.trunc(facts.attempt)),
      trigger: { kind: facts.trigger.kind, cron_id: facts.trigger.cronId },
      created_at: createdAt,
      started_at: startedAt,
      ended_at: endedAt,
      supersteps: Math.max(0, Math.trunc(facts.supersteps)),
      error: noticeError(facts.status, facts.interruptCode),
      trace_id: facts.traceId !== null && TRACE_ID.test(facts.traceId) ? facts.traceId : null,
      webhook: facts.webhook,
      webhook_context: facts.webhookContext
    },
    usage: facts.usage ?? null
  };
}

/** The notice's bytes as they are stored and sent: compact JSON, written once. */
export function serializeStudioRunNotice(notice: StudioRunNotice): string {
  return JSON.stringify(notice);
}

/** A new notice id: a UUIDv7 whose first 48 bits are `atMs` (default now). */
export function studioRunNoticeId(atMs: number = Date.now()): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let time = Math.max(0, Math.floor(atMs));
  for (let index = 5; index >= 0; index--) {
    bytes[index] = time % 256;
    time = Math.floor(time / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Only the id (an id the contract accepts) and the version (an integer from 1) of a preset; anything else, or nothing, is null. */
function noticePreset(preset: StudioRunNoticeFacts["preset"]): StudioRunNoticePreset | null {
  if (preset === undefined || preset === null) return null;
  const id: unknown = Object.hasOwn(preset, "id") ? preset.id : undefined;
  const version: unknown = Object.hasOwn(preset, "version") ? preset.version : undefined;
  if (typeof id !== "string" || !regExpTest(ID, id) || typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) return null;
  return { id, version };
}

function noticeError(status: StudioRunNoticeStatus, interruptCode: StudioRunInterruptCode | undefined): StudioRunNoticeError | null {
  switch (status) {
    case "succeeded": return null;
    case "cancelled": return { type: "RunCancelled", code: "cancelled" };
    case "interrupted": return { type: "RunInterrupted", code: interruptCode ?? "interrupted" };
    case "failed": return { type: "RunFailed", code: "internal" };
  }
}

/** `value` as an ISO time with milliseconds and Z; `fallback` (already one) when it is not a time. */
function isoMillis(value: string, fallback: string): string {
  const time = Date.parse(value);
  if (Number.isFinite(time)) return new Date(time).toISOString();
  const other = Date.parse(fallback);
  return new Date(Number.isFinite(other) ? other : 0).toISOString();
}

function later(value: string, floor: string): string {
  return Date.parse(value) < Date.parse(floor) ? floor : value;
}
