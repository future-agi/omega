/**
 * One run-control model (`omega.run-control/v1`), shared by serve, the durable run controller, the CLI and channels.
 * Every control action (a deployment stop, a run cancel, a pause, a resume) answers one RunControlRecord and records one
 * `run.control` event carrying it.
 */

import { redactSecretsInText } from "./secret-redaction.js";
import { regExpReplace } from "./own-fields.js";

export const RUN_CONTROL_SCHEMA = "omega.run-control/v1" as const;

/**
 * What an action applies to. `workspace` and `organization` are kill-switch scopes the enterprise daemon writes; Core
 * accepts them on read and does not emit them. `conversation` is accepted as an alias of `thread` (see normalizeRunControlScope).
 */
export type RunControlScope = "deployment" | "run" | "lane" | "thread" | "workspace" | "organization";
export const RUN_CONTROL_SCOPES: readonly RunControlScope[] = ["deployment", "run", "lane", "thread", "workspace", "organization"];

/**
 * deployment: `stop` refuses new work and lets running work finish; `emergency_stop` also cancels work in flight.
 * run, lane, thread: `cancel` ends it; `pause` parks it at the next step boundary; `resume` continues it.
 * Retry is not a control action: it is a new run whose lineage names the run it retries.
 */
export type RunControlAction = "stop" | "emergency_stop" | "cancel" | "pause" | "resume";
export const RUN_CONTROL_ACTIONS: readonly RunControlAction[] = ["stop", "emergency_stop", "cancel", "pause", "resume"];

export type RunControlActorKind = "user" | "operator" | "agent" | "system";
export const RUN_CONTROL_ACTOR_KINDS: readonly RunControlActorKind[] = ["user", "operator", "agent", "system"];

/**
 * Who took the action, derived by the server from the authenticated identity (the session, the operator key, the channel
 * user or the CLI principal). An actor a client sends in a request body is dropped and logged; it is not an error.
 */
export interface RunControlActor {
  readonly kind: RunControlActorKind;
  /** What people see, on every surface: "Alex", "operator key", "omega deploy", "budget guard". */
  readonly display: string;
  /** An optional role label, such as "admin" or "on-call". */
  readonly role?: string;
  /** Opaque; not shown as an account id. */
  readonly id?: string;
}

/** Refusal codes of the run-control model, with the HTTP status a route answers with. */
export type RunControlRefusalCode = "DEPLOY_STOPPED" | "RUNCTL_VERSION_STALE" | "RUNCTL_NOT_ALLOWED" | "RUNCTL_ALREADY_SETTLED";
export type RunControlRefusalKind = "state" | "policy" | "limit";

/** The refusal envelope a refused action carries: a closed code, its kind and a message that says what to do next. */
export interface RunControlRefusal {
  readonly kind: RunControlRefusalKind;
  readonly code: RunControlRefusalCode;
  readonly message: string;
}

export const RUN_CONTROL_REFUSALS: Readonly<Record<RunControlRefusalCode, { readonly kind: RunControlRefusalKind; readonly httpStatus: number }>> = {
  DEPLOY_STOPPED: { kind: "state", httpStatus: 503 },
  RUNCTL_VERSION_STALE: { kind: "state", httpStatus: 409 },
  RUNCTL_NOT_ALLOWED: { kind: "policy", httpStatus: 403 },
  RUNCTL_ALREADY_SETTLED: { kind: "state", httpStatus: 409 }
};

export interface RunControlAffected { readonly runId: string; readonly from: string; readonly to: string }
export interface RunControlSkipped { readonly runId: string; readonly why: string }

export interface RunControlResult {
  /** `applied`: the action changed something; `noop`: it was already in effect (the same action twice); `refused`: see `refusal`. */
  readonly status: "applied" | "noop" | "refused";
  readonly affected?: readonly RunControlAffected[];
  readonly skipped?: readonly RunControlSkipped[];
  readonly refusal?: RunControlRefusal;
}

/** The body a control route accepts. `version` is the deployment resume compare-and-set. */
export interface RunControlRequest {
  readonly action: RunControlAction;
  readonly reason?: string;
  readonly version?: number;
}

/** Returned by every control route and carried on the `run.control` event. */
export interface RunControlRecord {
  readonly schema: typeof RUN_CONTROL_SCHEMA;
  readonly scope: RunControlScope;
  /** The deployment id, run id, lane id or thread id. */
  readonly target: string;
  readonly action: RunControlAction;
  readonly actor: RunControlActor;
  readonly reason?: string;
  readonly at: string;
  readonly result: RunControlResult;
  /** The deployment control version after the action. */
  readonly version?: number;
}

/**
 * Event names of the model. `run.control` carries a RunControlRecord; `run.paused`, `run.resumed` and `run.cancelled`
 * say what happened to one run. `run.cancelled` is the canonical spelling; `run.canceled` is read as an alias.
 */
export const RUN_CONTROL_EVENT = "run.control" as const;
export type RunControlEventName = "run.control" | "run.paused" | "run.resumed" | "run.cancelled";
export const RUN_CONTROL_EVENT_NAMES: readonly RunControlEventName[] = ["run.control", "run.paused", "run.resumed", "run.cancelled"];
export const RUN_CONTROL_EVENT_ALIASES: Readonly<Record<string, RunControlEventName>> = { "run.canceled": "run.cancelled" };

/** The longest reason a control action takes, in characters. */
export const RUN_CONTROL_REASON_LIMIT = 280;
/** The longest actor display, in characters. */
export const RUN_CONTROL_DISPLAY_LIMIT = 120;

/** `conversation` is accepted as an alias of `thread`; any other unknown scope is undefined. */
export function normalizeRunControlScope(value: unknown): RunControlScope | undefined {
  if (value === "conversation") return "thread";
  return typeof value === "string" && (RUN_CONTROL_SCOPES as readonly string[]).includes(value) ? value as RunControlScope : undefined;
}

/** Normalizes an event name: `run.canceled` reads as `run.cancelled`. */
export function normalizeRunControlEventName(value: string): string {
  return Object.hasOwn(RUN_CONTROL_EVENT_ALIASES, value) ? RUN_CONTROL_EVENT_ALIASES[value]! : value;
}

/**
 * Why a reason is not accepted, or undefined when it is: a string of at most 280 printable characters (control,
 * format and separator characters are refused). An absent reason is accepted.
 */
export function runControlReasonProblem(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return "reason must be a string";
  if ([...value].length > RUN_CONTROL_REASON_LIMIT) return `reason must be at most ${RUN_CONTROL_REASON_LIMIT} characters`;
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)) return "reason must be printable text on one line";
  return undefined;
}

export interface RunControlRecordInput {
  readonly scope: RunControlScope;
  readonly target: string;
  readonly action: RunControlAction;
  readonly actor: RunControlActor;
  readonly reason?: string;
  readonly at: string;
  readonly result: RunControlResult;
  readonly version?: number;
}

/**
 * A reason as plain text people can be shown: secrets in it are redacted, and control, format and line-separator
 * characters read as spaces. Channel posts escape their own markup on top of this.
 */
export function scrubRunControlReason(value: string): string {
  return redactSecretsInText(regExpReplace(value, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, " ")).trim();
}

/** Builds a record with the schema set, the reason scrubbed (scrubRunControlReason) and empty optional fields left out. */
export function runControlRecord(input: RunControlRecordInput): RunControlRecord {
  const reason = input.reason === undefined || input.reason.trim() === "" ? undefined : scrubRunControlReason(input.reason);
  const result: RunControlResult = {
    status: input.result.status,
    ...(input.result.affected === undefined ? {} : { affected: input.result.affected.map((row) => ({ runId: row.runId, from: row.from, to: row.to })) }),
    ...(input.result.skipped === undefined ? {} : { skipped: input.result.skipped.map((row) => ({ runId: row.runId, why: row.why })) }),
    ...(input.result.refusal === undefined ? {} : { refusal: { kind: input.result.refusal.kind, code: input.result.refusal.code, message: input.result.refusal.message } })
  };
  const actor: RunControlActor = {
    kind: input.actor.kind, display: input.actor.display,
    ...(input.actor.role === undefined ? {} : { role: input.actor.role }), ...(input.actor.id === undefined ? {} : { id: input.actor.id })
  };
  return {
    schema: RUN_CONTROL_SCHEMA, scope: input.scope, target: input.target, action: input.action, actor,
    ...(reason === undefined ? {} : { reason }), at: input.at, result, ...(input.version === undefined ? {} : { version: input.version })
  };
}

/** A refusal envelope for a code, with the kind the model assigns to it. */
export function runControlRefusal(code: RunControlRefusalCode, message: string): RunControlRefusal {
  return { kind: RUN_CONTROL_REFUSALS[code].kind, code, message };
}

/**
 * Run record (`omega.run-record/v1`) names. A cancelled or stopped run reads `stopped` (a user stop may be labelled
 * cancelled in a UI); `paused` is its own status. There is no `cancelled` record status.
 */
export type RunRecordStatus = "queued" | "running" | "waiting_approval" | "paused" | "interrupted" | "done" | "failed" | "stopped" | "refused";
export const RUN_RECORD_STATUSES: readonly RunRecordStatus[] = ["queued", "running", "waiting_approval", "paused", "interrupted", "done", "failed", "stopped", "refused"];

/** The closed words a stopped run's `statusReason` takes when no refusal is present (a refusal's code is used otherwise). */
export type RunRecordStopReason = "stopped_by_operator" | "cancelled_by_user" | "deployment_emergency_stop";
export const RUN_RECORD_STOP_REASONS: readonly RunRecordStopReason[] = ["stopped_by_operator", "cancelled_by_user", "deployment_emergency_stop"];

/** The control a run record carries: the last control action on the run. */
export interface RunRecordControl {
  readonly action: "stop" | "pause" | "resume" | "cancel";
  readonly actor: RunControlActor;
  readonly reason?: string;
  readonly at: string;
}

/**
 * The closed `statusReason` word for a stopped run: an emergency deployment stop, a cancel a user took, or any other
 * stop (an operator key, the CLI, a system actor).
 */
export function runRecordStopReason(control: Pick<RunRecordControl, "actor"> & { readonly emergency?: boolean }): RunRecordStopReason {
  if (control.emergency === true) return "deployment_emergency_stop";
  return control.actor.kind === "user" ? "cancelled_by_user" : "stopped_by_operator";
}

export interface RunControlTextOptions {
  /** The person reading is the actor: the text says "You". */
  readonly viewer?: boolean;
}

/** "Stopped by <display>: <reason>", or "You stopped this run. What it finished is kept." for the actor themself. */
export function runStoppedText(actor: Pick<RunControlActor, "display">, reason?: string, options: RunControlTextOptions = {}): string {
  if (options.viewer === true) return "You stopped this run. What it finished is kept.";
  return reason === undefined || reason.trim() === "" ? `Stopped by ${actor.display}.` : `Stopped by ${actor.display}: ${reason}`;
}

/** The post an emergency stop leaves in a thread whose running reply it cancelled. */
export function runEmergencyStoppedText(actor: Pick<RunControlActor, "display">, reason?: string): string {
  return reason === undefined || reason.trim() === ""
    ? `Stopped by ${actor.display}; the running reply was cancelled.`
    : `Stopped by ${actor.display}: ${reason}. The running reply was cancelled.`;
}

/** The one reply a new message gets while the deployment is stopped; it is answered after the resume. */
export function runHeldWhileStoppedText(actor: Pick<RunControlActor, "display">): string {
  return `This agent is stopped by ${actor.display}. It will answer after it is resumed.`;
}

/** The post a resume leaves in a thread. */
export function runResumedText(actor: Pick<RunControlActor, "display">): string {
  return `Resumed by ${actor.display}.`;
}

/** The reply a cancelled run leaves in its thread. */
export function runCancelledReplyText(actor: Pick<RunControlActor, "display">, options: RunControlTextOptions = {}): string {
  if (options.viewer === true) return "You stopped this run. What it finished is kept.";
  return `Stopped by ${actor.display} before it finished. Send your message again to run it.`;
}

/** The working message a thread shows while a turn runs; `step` is the current tool or agent name. */
export function runWorkingText(step?: string): string {
  return step === undefined || step.trim() === "" ? "Working…" : `Working… ${step}`;
}
