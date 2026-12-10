import {
  RUN_CONTROL_ACTIONS, RUN_CONTROL_ACTOR_KINDS, RUN_CONTROL_REFUSALS, RUN_CONTROL_SCHEMA, normalizeRunControlScope, runControlRecord,
  runResumedText, runStoppedText,
  type RunControlAction, type RunControlActor, type RunControlActorKind, type RunControlAffected, type RunControlRecord,
  type RunControlRefusal, type RunControlRefusalCode, type RunControlResult, type RunControlScope, type RunControlSkipped
} from "@omega/core";
import { ownField } from "./own-fields.js";

/**
 * The one summary line every CLI control verb prints (omega runs cancel|pause|resume, omega deploy stop|start), and the
 * reader for the `control` record a Studio server adds to a control answer (omega.run-control/v1).
 */

/** The CLI's own principal on a local action: the person at this terminal. */
export const RUN_CONTROL_SELF: RunControlActor = { kind: "user", display: "you" };

export interface RunControlSummaryOptions {
  /** The person reading took the action: the line names "you" in place of the record's actor. */
  readonly viewer?: boolean;
}

/** How many runs the record's `affected` rows say were cancelled, or undefined when the record lists none (a run's own action). */
function cancelledCount(record: RunControlRecord): number | undefined {
  if (record.scope === "run" || record.result.affected === undefined) return undefined;
  return record.result.affected.filter((row) => row.to === "cancelled").length;
}

/**
 * "Stopped by you: <reason>", "Paused by you: <reason>", "Resumed by you."; for another actor's record "Stopped by <display>: <reason>".
 * A deployment record that lists the runs it cancelled adds "(2 runs cancelled)". A noop record says the action was already in
 * effect; a refused one is its refusal's message. The line is the record's text as it is: the caller makes it printable.
 */
export function runControlSummaryLine(record: RunControlRecord, options: RunControlSummaryOptions = {}): string {
  const display = options.viewer === true ? RUN_CONTROL_SELF.display : record.actor.display;
  const { status } = record.result;
  if (status === "refused") return record.result.refusal?.message ?? `The ${record.action} was refused.`;
  if (status === "noop") return record.action === "pause" ? "Already paused." : record.action === "resume" ? "Already resumed." : "Already stopped.";
  const reason = record.reason === undefined || record.reason.trim() === "" ? undefined : record.reason;
  if (record.action === "resume") return runResumedText({ display });
  if (record.action === "pause") return reason === undefined ? `Paused by ${display}.` : `Paused by ${display}: ${reason}`;
  const count = cancelledCount(record);
  if (count === undefined) return runStoppedText({ display }, reason);
  const counted = `(${count} ${count === 1 ? "run" : "runs"} cancelled)`;
  return reason === undefined ? `Stopped by ${display} ${counted}.` : `${runStoppedText({ display }, reason)} ${counted}`;
}

/** The longest string field read from a server's record. */
const FIELD_MAX = 4096;
/** The most affected or skipped rows read from a server's record. */
const ROWS_MAX = 10000;

function plainObject(value: unknown): value is object {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function own(value: unknown, key: string): unknown {
  return plainObject(value) && Object.hasOwn(value, key) ? ownField(value as Record<string, unknown>, key) : undefined;
}
function shortText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= FIELD_MAX;
}
function rows<T>(value: unknown, read: (row: unknown) => T | undefined): T[] | undefined | false {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > ROWS_MAX) return false;
  const read_ = value.map(read);
  return read_.every((row) => row !== undefined) ? read_ as T[] : false;
}
function affectedRow(row: unknown): RunControlAffected | undefined {
  const runId = own(row, "runId"), from = own(row, "from"), to = own(row, "to");
  return shortText(runId) && shortText(from) && shortText(to) ? { runId, from, to } : undefined;
}
function skippedRow(row: unknown): RunControlSkipped | undefined {
  const runId = own(row, "runId"), why = own(row, "why");
  return shortText(runId) && shortText(why) ? { runId, why } : undefined;
}
function refusalOf(value: unknown): RunControlRefusal | undefined | false {
  if (value === undefined) return undefined;
  const code = own(value, "code"), kind = own(value, "kind"), message = own(value, "message");
  if (typeof code !== "string" || !Object.hasOwn(RUN_CONTROL_REFUSALS, code) || !shortText(message)) return false;
  const known = RUN_CONTROL_REFUSALS[code as RunControlRefusalCode];
  if (kind !== known.kind) return false;
  return { code: code as RunControlRefusalCode, kind: known.kind, message };
}
function actorOf(value: unknown): RunControlActor | undefined {
  const kind = own(value, "kind"), display = own(value, "display"), role = own(value, "role"), id = own(value, "id");
  if (typeof kind !== "string" || !(RUN_CONTROL_ACTOR_KINDS as readonly string[]).includes(kind) || !shortText(display)) return undefined;
  if ((role !== undefined && !shortText(role)) || (id !== undefined && !shortText(id))) return undefined;
  return { kind: kind as RunControlActorKind, display, ...(role === undefined ? {} : { role }), ...(id === undefined ? {} : { id }) };
}

/**
 * A RunControlRecord read from untrusted JSON (a server's `control`, a deployer's result): own data fields only, every
 * field checked and copied. Undefined when the value is not a record of this schema.
 */
export function runControlFromJson(value: unknown): RunControlRecord | undefined {
  if (!plainObject(value) || own(value, "schema") !== RUN_CONTROL_SCHEMA) return undefined;
  const scope: RunControlScope | undefined = normalizeRunControlScope(own(value, "scope"));
  const target = own(value, "target"), action = own(value, "action"), at = own(value, "at"), reason = own(value, "reason"), version = own(value, "version");
  const actor = actorOf(own(value, "actor")), result = own(value, "result"), status = own(result, "status");
  if (scope === undefined || !shortText(target) || typeof action !== "string" || !(RUN_CONTROL_ACTIONS as readonly string[]).includes(action)
    || actor === undefined || !shortText(at) || (reason !== undefined && typeof reason !== "string") || (typeof reason === "string" && reason.length > FIELD_MAX)
    || (version !== undefined && !(typeof version === "number" && Number.isSafeInteger(version) && version >= 0))
    || (status !== "applied" && status !== "noop" && status !== "refused")) return undefined;
  const affected = rows(own(result, "affected"), affectedRow), skipped = rows(own(result, "skipped"), skippedRow), refusal = refusalOf(own(result, "refusal"));
  if (affected === false || skipped === false || refusal === false) return undefined;
  const read: RunControlResult = { status, ...(affected === undefined ? {} : { affected }), ...(skipped === undefined ? {} : { skipped }),
    ...(refusal === undefined ? {} : { refusal }) };
  return runControlRecord({ scope, target, action: action as RunControlAction, actor, ...(typeof reason === "string" ? { reason } : {}), at, result: read,
    ...(typeof version === "number" ? { version } : {}) });
}

/** The `control` record of a server's answer, when it carries a valid one. */
export function runControlOfAnswer(answer: unknown): RunControlRecord | undefined {
  return runControlFromJson(own(answer, "control"));
}
