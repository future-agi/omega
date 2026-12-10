// What the SQLite cron store (crons.ts) and the Postgres one (postgres-crons.ts) compute the same way: the schedule's next
// time, the row read back from a table, and the plan of a cron update. A store only decides where the rows live and how its
// writes are made atomic; the rules are here, so a cron answers the same on either. Not exported from the package.

import {
  lastStudioCronTimeWithin, nextStudioCronTime, parseStudioCronCreate, parseStudioCronSchedule, parseStudioCronUpdate, refuseProviderFileId,
  STUDIO_CRON_REQUEST_FIELDS, StudioCronError, StudioProtocolError, type JsonObject, type StudioCronSchedule
} from "@omega/studio-protocol";
import { assertServerChatTurn } from "../chat/server-turns.js";
import type { StudioCronRow } from "./crons.js";

export function validateCronCreateRequest(request: JsonObject): void {
  refuseProviderFileId(request);
  if (Object.hasOwn(request, "input")) assertServerChatTurn(request.input);
}

export const iso = (ms: number) => new Date(ms).toISOString();
export const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

export const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The cron's end time (epoch ms) from its saved request, if it has one. */
export function endOf(request: JsonObject): number | undefined {
  const end = Object.hasOwn(request, "endTime") && typeof request.endTime === "string" ? Date.parse(request.endTime) : Number.NaN;
  return Number.isNaN(end) ? undefined : end;
}

/** The schedule's next time after `after`, or null once that time is at or past the cron's end time. */
export function nextBefore(schedule: StudioCronSchedule, after: number, request: JsonObject): number | null {
  const next = nextStudioCronTime(schedule, after), end = endOf(request);
  return next === null || (end !== undefined && next >= end) ? null : next;
}

export function scheduleOf(row: StudioCronRow): StudioCronSchedule {
  return parseStudioCronSchedule(row.schedule, row.timezone);
}

function ownerFromJson(value: unknown): Readonly<Record<string, string>> | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? Object.assign(Object.create(null), parsed) as Record<string, string> : null;
  } catch { return null; }
}

/** The stored creator scope; a value that is not a flat string record is dropped, never widened into something else. */
function scopeOf(value: unknown): { readonly scope?: Readonly<Record<string, string>> } {
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const entries = Object.entries(parsed);
    return entries.length > 0 && entries.every(([, item]) => typeof item === "string") ? { scope: Object.assign(Object.create(null), parsed) as Record<string, string> } : {};
  } catch { return {}; }
}

/** A cron as its table row holds it (`paused` is 0 or 1 in SQLite and a boolean in Postgres; both read the same). */
export function cronFromRow(row: Record<string, unknown>): StudioCronRow {
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    id: String(row.id), threadId: text(row.thread_id), entryId: String(row.entry_id), schedule: String(row.schedule), timezone: String(row.timezone),
    ...(typeof row.dispatch_tenant === "string" ? { dispatchTenant: row.dispatch_tenant } : {}),
    request: JSON.parse(String(row.dispatch_tenant == null ? row.request_json : row.dispatch_request)) as JsonObject, paused: Number(row.paused) === 1, nextRunAt: text(row.next_run_at),
    lastRunAt: text(row.last_run_at), lastRunId: text(row.last_run_id), lastSkippedAt: text(row.last_skipped_at), createdAt: String(row.created_at),
    ...scopeOf(row.creator_scope), createdBy: String(row.created_by), owner: ownerFromJson(row.owner_json), threadStamp: ownerFromJson(row.thread_stamp_json), updatedAt: String(row.updated_at), enabledAt: text(row.enabled_at)
  };
}

/** What an update writes, or that it changes nothing. */
export type CronUpdatePlan =
  | { readonly unchanged: true }
  | {
    readonly unchanged: false;
    readonly schedule: StudioCronSchedule;
    readonly request: JsonObject;
    readonly paused: boolean;
    /** The next time (the internal cursor, kept during a pause). */
    readonly next: string | null;
    /** The latest firing a resume skips, or null. */
    readonly missed: string | null;
  };

/**
 * The checked partial update of `row` made at `now`: the merged run request, the new schedule and pause state, the next time and the
 * firing a resume skips. Rejects invalid updates and writes nothing.
 */
export function planCronUpdate(row: StudioCronRow, update: ReturnType<typeof parseStudioCronUpdate>, now: number): CronUpdatePlan {
  if (Object.hasOwn(update, "input")) assertServerChatTurn(update.input);
  const paused = Object.hasOwn(update, "paused") ? update.paused! : row.paused;
  if (Object.keys(update).length === 1 && Object.hasOwn(update, "paused") && paused === row.paused) return { unchanged: true };
  const reschedule = Object.hasOwn(update, "schedule") || Object.hasOwn(update, "timezone") || Object.hasOwn(update, "endTime");
  const schedule = parseStudioCronSchedule(
    Object.hasOwn(update, "schedule") ? update.schedule : row.schedule,
    Object.hasOwn(update, "timezone") ? update.timezone : row.timezone
  );
  if (Object.hasOwn(update, "onRunCompleted") && !(row.request.newThread === true && row.threadId === null)) {
    throw new StudioCronError("invalid_cron", "onRunCompleted changes only a cron that starts a new thread for each firing (newThread: true); a cron's thread mode is set when it is created.", 400, { field: "onRunCompleted" });
  }
  // The parsed update's input came from JSON, so the merged request is JSON too.
  const request = {
    ...row.request,
    ...(Object.hasOwn(update, "input") ? { input: update.input! } : {}),
    ...(Object.hasOwn(update, "metadata") ? { metadata: update.metadata! } : {}),
    ...(Object.hasOwn(update, "config") ? { config: update.config! } : {}),
    ...(Object.hasOwn(update, "context") ? { context: update.context! } : {}),
    // Each side an update names replaces that side; a side it leaves out keeps its saved nodes ([] clears one).
    ...(Object.hasOwn(update, "breakpoints") ? { breakpoints: { ...(isPlainObject(row.request.breakpoints) ? row.request.breakpoints : {}), ...update.breakpoints! } } : {}),
    ...(typeof update.endTime === "string" ? { endTime: update.endTime } : {}),
    ...(Object.hasOwn(update, "webhook") ? { webhook: update.webhook ?? null } : {}),
    ...(Object.hasOwn(update, "durability") ? { durability: update.durability! } : {}),
    ...(Object.hasOwn(update, "multitaskStrategy") ? { multitaskStrategy: update.multitaskStrategy! } : {}),
    ...(Object.hasOwn(update, "onRunCompleted") ? { onRunCompleted: update.onRunCompleted! } : {}),
    // The stream fields the firings record replace the stored ones.
    ...(Object.hasOwn(update, "streamMode") ? { streamMode: update.streamMode! } : {}),
    ...(Object.hasOwn(update, "streamSubgraphs") ? { streamSubgraphs: update.streamSubgraphs! } : {}),
    ...(Object.hasOwn(update, "streamResumable") ? { streamResumable: update.streamResumable! } : {})
  } as unknown as JsonObject;
  // An end time of null clears the saved one.
  if (update.endTime === null) delete (request as Record<string, unknown>).endTime;
  if (STUDIO_CRON_REQUEST_FIELDS.some((field) => Object.hasOwn(update, field))) {
    // Validate the complete saved run just as create does, before writing any part of the patch.
    const merged = { ...request, schedule: schedule.expression, timezone: schedule.timezone };
    // Match the cron HTTP create body's 200 KB ceiling, including values retained from the saved request.
    if (Buffer.byteLength(JSON.stringify(merged), "utf8") > 200_000) {
      throw new StudioCronError("invalid_cron", "cron request body must not exceed 200000 bytes.");
    }
    try { parseStudioCronCreate(merged); }
    catch (error) {
      if (!(error instanceof StudioProtocolError) || error.code === "mcp_servers_not_allowed") throw error;
      throw new StudioCronError("invalid_cron", "cron update must contain a valid run request.", 400);
    }
  }
  const resuming = row.paused && !paused;
  // A cron created paused has no slot before its first resume to report: they were not due.
  const missed = resuming && row.nextRunAt !== null && row.enabledAt !== null
    ? isoOrNull(lastStudioCronTimeWithin(scheduleOf(row), Date.parse(row.nextRunAt), now)) : null;
  // Keep the internal cursor during a pause so resume can account for missed times; the view always shows null.
  const next = reschedule || resuming ? isoOrNull(nextBefore(schedule, now, request)) : row.nextRunAt;
  return { unchanged: false, schedule, request, paused, next, missed };
}

/**
 * The write that skips the firings missed from the cron's next time to a minute before `now`: the latest missed time, and the
 * cron's next time after that. `lateMs` is how late a firing may start and still be on time.
 */
export function planSkipMissed(row: StudioCronRow, now: number, lateMs: number): { readonly next: string | null; readonly missed: string } {
  const schedule = scheduleOf(row);
  const due = Date.parse(row.nextRunAt ?? "");
  const until = now - lateMs;
  // A slot at or after the end time is not a firing, so the latest missed one is the latest before it.
  const end = endOf(row.request);
  const missed = lastStudioCronTimeWithin(schedule, due, end === undefined ? until : Math.min(until, end - 1)) ?? due;
  return { next: isoOrNull(nextBefore(schedule, until, row.request)), missed: iso(missed) };
}
