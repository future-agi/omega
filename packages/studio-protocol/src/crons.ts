// Crons on a deployment: one concern, what a cron request, a cron's view and a cron schedule are. A cron starts a
// run of the deployment at each time its schedule names, read on the wall clock of its time zone (default UTC). A
// schedule is five fields (minute, hour, day of month, month, day of week) or one of four aliases. This file parses
// it, refuses what a cron does not take with one sentence each, and finds the next time it fires. A cron's view says
// who made it only as a short digest of the token that made it, and never shows the input its runs start with.
//
// Daylight saving time follows the classic cron rule. A cron whose minute or hour field starts with `*` follows the
// clock: it does not fire in the minutes a change skips, and fires in both passes of a repeated hour. Any other cron
// fires once at its local time: a time the clock skips fires at the first minute after the change, and a time the
// clock repeats fires on its first pass only.
//
// Browser-safe: no Node or `@omega/core` imports at runtime.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonObject } from "./json.js";
import { parseStudioRunStreamOptions, STUDIO_RUN_STREAM_KEYS, type StudioRunStreamOptions } from "./stream-modes.js";
import { parseStudioEntryRunRequest, type StudioEntryRunRequest } from "./thread.js";

/** The four aliases a schedule may be, and the fields each stands for. */
export const STUDIO_CRON_ALIASES: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *"
};

/** At most this many crons per deployment. */
export const STUDIO_CRON_LIMIT = 50;

/** The time zone of a cron that names none. */
export const STUDIO_CRON_DEFAULT_TIMEZONE = "UTC";

/** A cron error code for an invalid request, a deployment's cron limit or a missing cron. */
export type StudioCronErrorCode = "invalid_cron" | "cron_limit" | "not_found" | "cron_not_found";

/** A refusal of a cron request: its code, its HTTP status and one plain sentence that never repeats the value. */
export class StudioCronError extends Error {
  readonly code: StudioCronErrorCode;
  readonly status: number;
  readonly details?: Record<string, unknown>;

  constructor(code: StudioCronErrorCode, message: string, status = 400, details?: Record<string, unknown>) {
    super(message);
    this.name = "StudioCronError";
    this.code = code;
    this.status = status;
    if (details !== undefined) this.details = details;
  }

  toJSON(): { readonly error: { readonly code: StudioCronErrorCode; readonly message: string; readonly details?: Record<string, unknown> } } {
    return { error: { code: this.code, message: this.message, ...(this.details === undefined ? {} : { details: this.details }) } };
  }
}

/** The sentences of the refusals, as the server and `omega deploy cron` print them. */
export const STUDIO_CRON_SENTENCES = {
  schedule: "schedule must be a cron expression of five fields: minute, hour, day of month, month and day of week.",
  sixFields: "schedule has six fields; a cron takes five (minute, hour, day of month, month and day of week) and no seconds field.",
  subMinute: "schedule fires more than once a minute; the shortest interval a cron takes is one minute (* * * * *).",
  alias: "schedule names an alias a cron does not take; use @hourly, @daily, @weekly or @monthly, or five fields.",
  never: "schedule never fires: no date has that day of month in that month.",
  timezone: "timezone must be an IANA time zone name, such as Europe/Berlin.",
  request: "cron request must be a JSON object.",
  noClient: "A cron cannot set afterSeconds or onDisconnect: it starts its runs at its schedule, with no client attached.",
  update: "cron update takes a JSON object with one or more of paused, schedule, timezone, input, metadata, endTime, config, context, breakpoints, webhook, durability, multitaskStrategy, onRunCompleted, streamMode, streamSubgraphs and streamResumable."
} as const;

/** The cron controls that are not part of the run request each firing sends: when the cron stops, and the run's settings. */
export const STUDIO_CRON_CONTROL_KEYS: readonly string[] = ["endTime", "config", "context"];

/**
 * Checks a cron's end time: an ISO 8601 date and time, with a zone (Z or an offset) or none (read as UTC, as
 * LangGraph's client sends a naive datetime). Returns it as a UTC instant. A cron fires only at times before it.
 */
export function parseStudioCronEndTime(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(Z|[+-]\d{2}:\d{2})?$/i.exec(text);
  const instant = match === null ? Number.NaN : Date.parse(`${match[1]}T${match[2]}${match[3] === undefined ? "Z" : match[3].toUpperCase()}`);
  // A day the month lacks (Feb 30) would roll into the next month, so the date must read back as given.
  const [year, month, day] = match === null ? [0, 0, 0] : match[1]!.split("-").map(Number) as [number, number, number];
  const real = new Date(Date.UTC(year, month - 1, day));
  const dateOk = match !== null && real.getUTCFullYear() === year && real.getUTCMonth() === month - 1 && real.getUTCDate() === day;
  if (Number.isNaN(instant) || !dateOk) throw invalid("endTime must be an ISO 8601 date and time, such as 2026-12-31T23:59:00Z.", "endTime");
  return new Date(instant).toISOString();
}

/** Checks a cron's run config: an object holding only `configurable`, an object (LangGraph's `config`). */
export function parseStudioCronConfig(value: unknown): JsonObject {
  if (!isJsonObject(value)) throw invalid("config must be a JSON object with an optional configurable.", "config");
  const extra = Object.keys(value).find(key => key !== "configurable");
  if (extra !== undefined) throw invalid(`config.${extra} is not supported by this server; only config.configurable is.`, "config");
  if (Object.hasOwn(value, "configurable") && !isJsonObject(value.configurable)) throw invalid("config.configurable must be a JSON object.", "config");
  return value;
}

/** Checks a cron's run context: a JSON object (LangGraph's `context`). */
export function parseStudioCronContext(value: unknown): JsonObject {
  if (!isJsonObject(value)) throw invalid("context must be a JSON object.", "context");
  return value;
}

/**
 * The run request a firing sends: the saved request without the cron controls, with `config.configurable` as the run's
 * `metadata.configurable` and `context` as its `metadata.context`, the fields the bridge reads. A configurable or a
 * context the run's own metadata also holds is replaced by the cron's.
 */
export function studioCronRunRequest(saved: JsonObject): JsonObject {
  const request: Record<string, unknown> = Object.fromEntries(Object.entries(saved).filter(([key]) => !STUDIO_CRON_CONTROL_KEYS.includes(key)));
  const config = Object.hasOwn(saved, "config") && isJsonObject(saved.config) ? saved.config : undefined;
  const configurable = config !== undefined && Object.hasOwn(config, "configurable") ? config.configurable : undefined;
  const context = Object.hasOwn(saved, "context") && isJsonObject(saved.context) ? saved.context : undefined;
  if (configurable === undefined && context === undefined) return request as JsonObject;
  const own = Object.hasOwn(saved, "metadata") && isJsonObject(saved.metadata) ? saved.metadata : {};
  request.metadata = { ...own, ...(configurable === undefined ? {} : { configurable }), ...(context === undefined ? {} : { context }) };
  return request as JsonObject;
}

/** The refusal of a cron request with a field the request does not have (the voice of the run request's). */
export function studioCronUnknownField(field: string): string {
  return `cron request has no field ${field}`;
}

/** The refusal of a create when the deployment already has its limit of crons. */
export function studioCronLimitSentence(count: number): string {
  return `This deployment has ${count} crons, its limit; delete one first.`;
}

/** The refusal of a read or change of a cron the deployment does not have. */
export function studioCronNotFoundSentence(id: string): string {
  return `No cron has the id ${JSON.stringify(id)} on this deployment.`;
}

/** A parsed schedule: the expression as given, its five fields, its time zone and the values each field allows. */
export interface StudioCronSchedule {
  /** As given (trimmed), alias or five fields. */
  readonly expression: string;
  /** The five fields it stands for (an alias expanded). */
  readonly fields: string;
  /** The IANA time zone its times are read in. */
  readonly timezone: string;
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly days: readonly number[];
  readonly months: readonly number[];
  /** 0 to 6, Sunday first (7 is read as 0). */
  readonly weekdays: readonly number[];
  /** Day of month and day of week are both restricted: a day matches either. */
  readonly eitherDay: boolean;
  /** The minute or the hour field starts with `*`: the cron follows the clock through a daylight saving change. */
  readonly followsClock: boolean;
}

interface FieldSpec {
  readonly name: string;
  readonly low: number;
  readonly high: number;
  readonly rule: string;
  /** Names for the values, from `low` (months: JAN is 1; days of week: SUN is 0). */
  readonly names?: readonly string[];
}

const MONTH_NAMES = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_NAMES = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

const SECONDS: FieldSpec = { name: "second", low: 0, high: 59, rule: "0 to 59" };
const FIELDS: readonly FieldSpec[] = [
  { name: "minute", low: 0, high: 59, rule: "0 to 59" },
  { name: "hour", low: 0, high: 23, rule: "0 to 23" },
  { name: "day of month", low: 1, high: 31, rule: "1 to 31" },
  { name: "month", low: 1, high: 12, rule: "1 to 12 or JAN to DEC", names: MONTH_NAMES },
  { name: "day of week", low: 0, high: 7, rule: "0 to 7 (0 and 7 are Sunday) or SUN to SAT", names: DAY_NAMES }
];

const MAX_EXPRESSION = 200;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How far a schedule is searched for its next time: past every leap day. */
const SEARCH_YEARS = 9;
/** Wall times are searched from this much before an instant's own: a repeated hour maps later instants to earlier wall times. */
const DST_MARGIN = 3 * HOUR;
const ITEM = /^(?:\*|([0-9A-Za-z]+)(?:-([0-9A-Za-z]+))?)(?:\/([0-9]{1,2}))?$/;
const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

const invalid = (message: string, field: string) => new StudioCronError("invalid_cron", message, 400, { field });

function fieldSentence(spec: FieldSpec): string {
  return `schedule's ${spec.name} field takes ${spec.rule}: a number, a range a-b, *, a step /n, or a list of these separated by commas.`;
}

/** Parses a schedule and its time zone (default UTC), or refuses with 400 `invalid_cron` and one sentence. */
export function parseStudioCronSchedule(schedule: unknown, timezone?: unknown): StudioCronSchedule {
  const zone = parseStudioCronTimezone(timezone);
  if (typeof schedule !== "string" || schedule.trim() === "" || schedule.length > MAX_EXPRESSION) throw invalid(STUDIO_CRON_SENTENCES.schedule, "schedule");
  const expression = schedule.trim();
  let fields = expression;
  if (expression.startsWith("@")) {
    const expanded = STUDIO_CRON_ALIASES[expression.toLowerCase()];
    if (expanded === undefined) throw invalid(STUDIO_CRON_SENTENCES.alias, "schedule");
    fields = expanded;
  }
  const parts = fields.split(/\s+/);
  if (parts.length === 6) {
    let seconds: number[] | undefined;
    try { seconds = parseField(parts[0]!, SECONDS); } catch { seconds = undefined; }
    throw invalid(seconds !== undefined && seconds.length > 1 ? STUDIO_CRON_SENTENCES.subMinute : STUDIO_CRON_SENTENCES.sixFields, "schedule");
  }
  if (parts.length !== 5) throw invalid(STUDIO_CRON_SENTENCES.schedule, "schedule");
  const [minutes, hours, days, months, weekdays] = parts.map((part, index) => parseField(part, FIELDS[index]!)) as [number[], number[], number[], number[], number[]];
  const parsed: StudioCronSchedule = {
    expression, fields: parts.join(" "), timezone: zone, minutes, hours, days, months, weekdays,
    eitherDay: !parts[2]!.startsWith("*") && !parts[4]!.startsWith("*"),
    followsClock: parts[0]!.startsWith("*") || parts[1]!.startsWith("*")
  };
  // A day of month no month has (30 February) never matches: refused rather than kept and never run.
  if (nextMatchingWall(parsed, Date.UTC(2024, 0, 1)) === null) throw invalid(STUDIO_CRON_SENTENCES.never, "schedule");
  return parsed;
}

/** The canonical IANA name of a time zone (default UTC), or a refusal. */
export function parseStudioCronTimezone(value: unknown): string {
  if (value === undefined || value === null) return STUDIO_CRON_DEFAULT_TIMEZONE;
  if (typeof value !== "string" || value.length > 64 || !ZONE_NAME.test(value)) throw invalid(STUDIO_CRON_SENTENCES.timezone, "timezone");
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    throw invalid(STUDIO_CRON_SENTENCES.timezone, "timezone");
  }
}

function parseField(text: string, spec: FieldSpec): number[] {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    const match = ITEM.exec(item);
    if (match === null) throw invalid(fieldSentence(spec), "schedule");
    let low = spec.low;
    let high = spec.high;
    if (match[1] !== undefined) {
      low = fieldValue(match[1], spec);
      // `a/n` runs from a to the field's end, as `a-max/n` does.
      high = match[2] !== undefined ? fieldValue(match[2], spec) : match[3] !== undefined ? spec.high : low;
      if (high < low) throw invalid(fieldSentence(spec), "schedule");
    }
    const step = match[3] === undefined ? 1 : Number(match[3]);
    if (step < 1 || step > spec.high - spec.low + 1) throw invalid(fieldSentence(spec), "schedule");
    for (let value = low; value <= high; value += step) values.add(spec.name === "day of week" && value === 7 ? 0 : value);
  }
  return [...values].sort((left, right) => left - right);
}

function fieldValue(token: string, spec: FieldSpec): number {
  let value: number | undefined;
  if (/^[0-9]{1,2}$/.test(token)) value = Number(token);
  else if (spec.names !== undefined) {
    const index = spec.names.indexOf(token.toUpperCase());
    if (index >= 0) value = index + (spec.name === "month" ? 1 : 0);
  }
  if (value === undefined || value < spec.low || value > spec.high) throw invalid(fieldSentence(spec), "schedule");
  return value;
}

/**
 * The first time after `afterMs` (epoch ms) the schedule fires, as epoch ms on a whole minute, or null when it fires
 * on no date within the search window (never, for a schedule the parser accepted).
 */
export function nextStudioCronTime(schedule: StudioCronSchedule, afterMs: number): number | null {
  const zone = schedule.timezone;
  const changes = zone !== "UTC" && zoneOffset(zone, afterMs - DAY) !== zoneOffset(zone, afterMs + DAY);
  const startWall = Math.floor(wallTime(zone, afterMs) / MINUTE) * MINUTE - (changes ? DST_MARGIN : MINUTE);
  const limit = startWall + SEARCH_YEARS * 366 * DAY;
  let best: number | null = null;
  let bestWall = 0;
  let cursor = startWall;
  for (;;) {
    const wall = nextMatchingWall(schedule, cursor);
    if (wall === null || wall > limit) return best;
    if (best !== null && wall > bestWall + DST_MARGIN) return best;
    for (const instant of firingInstants(schedule, wall)) {
      if (instant > afterMs && (best === null || instant < best)) { best = instant; bestWall = wall; }
    }
    // Without a change nearby, wall order is instant order: the first instant found is the next.
    if (best !== null && !changes) return best;
    cursor = wall;
  }
}

/**
 * The latest time the schedule fired in [fromMs, toMs], or null: what a cron shows as its last skipped time when the
 * firings in that span were missed (the server was stopped, or the cron was paused). It is searched back from `toMs`
 * in windows twice as wide each time, then narrowed by halves, so it costs a few searches for the next time however
 * many firings the span holds (a search near a daylight saving change reads many wall times).
 */
export function lastStudioCronTimeWithin(schedule: StudioCronSchedule, fromMs: number, toMs: number): number | null {
  if (toMs < fromMs) return null;
  // Whether the schedule's first firing at or after `at` is no later than `toMs`.
  const firesBy = (at: number): boolean => {
    const first = nextStudioCronTime(schedule, at - 1);
    return first !== null && first <= toMs;
  };
  // A firing at or after `low` is no later than `toMs`; none at or after `high` is.
  let high = toMs + 1;
  let width = MINUTE;
  let low = Math.max(fromMs, toMs - width);
  while (!firesBy(low)) {
    if (low === fromMs) return null;
    high = low;
    width *= 2;
    low = Math.max(fromMs, toMs - width);
  }
  while (high - low > MINUTE) {
    const middle = low + Math.floor((high - low) / 2);
    if (firesBy(middle)) low = middle; else high = middle;
  }
  // At most a minute is left: the last firing in it is the latest in the span.
  let last = nextStudioCronTime(schedule, low - 1)!;
  for (let found = nextStudioCronTime(schedule, last); found !== null && found <= toMs; found = nextStudioCronTime(schedule, found)) last = found;
  return last;
}

/** The instants a matching wall time fires at, by the daylight saving rule above. */
function firingInstants(schedule: StudioCronSchedule, wall: number): number[] {
  const instants = instantsOf(schedule.timezone, wall);
  if (schedule.followsClock) return instants;
  if (instants.length === 0) return [gapEnd(schedule.timezone, wall)];
  return [instants[0]!];
}

/** The first wall time after `wall` (both as UTC ms of the wall clock's fields) that the schedule's fields match. */
function nextMatchingWall(schedule: StudioCronSchedule, wall: number): number | null {
  const lastYear = new Date(wall).getUTCFullYear() + SEARCH_YEARS;
  let cursor = Math.floor(wall / MINUTE) * MINUTE + MINUTE;
  for (;;) {
    const date = new Date(cursor);
    const year = date.getUTCFullYear();
    const month = date.getUTCMonth() + 1;
    const day = date.getUTCDate();
    const hour = date.getUTCHours();
    if (year > lastYear) return null;
    if (!schedule.months.includes(month)) { cursor = Date.UTC(year, month, 1); continue; }
    if (!dayMatches(schedule, year, month, day)) { cursor = Date.UTC(year, month - 1, day + 1); continue; }
    if (!schedule.hours.includes(hour)) { cursor = Date.UTC(year, month - 1, day, hour + 1); continue; }
    const minute = schedule.minutes.find((value) => value >= date.getUTCMinutes());
    if (minute === undefined) { cursor = Date.UTC(year, month - 1, day, hour + 1); continue; }
    return Date.UTC(year, month - 1, day, hour, minute);
  }
}

function dayMatches(schedule: StudioCronSchedule, year: number, month: number, day: number): boolean {
  const byDate = schedule.days.includes(day);
  const byWeekday = schedule.weekdays.includes(new Date(Date.UTC(year, month - 1, day)).getUTCDay());
  return schedule.eitherDay ? byDate || byWeekday : byDate && byWeekday;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let found = formatters.get(zone);
  if (found === undefined) {
    found = new Intl.DateTimeFormat("en-US", {
      timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric"
    });
    formatters.set(zone, found);
  }
  return found;
}

/** The zone's wall clock at an instant, as the UTC ms of the same fields (whole seconds). */
function wallTime(zone: string, instant: number): number {
  if (zone === "UTC") return Math.floor(instant / 1000) * 1000;
  const parts: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(instant))) {
    if (part.type !== "literal") parts[part.type] = Number(part.value);
  }
  return Date.UTC(parts.year ?? 1970, (parts.month ?? 1) - 1, parts.day ?? 1, (parts.hour ?? 0) % 24, parts.minute ?? 0, parts.second ?? 0);
}

/** The zone's offset from UTC at an instant, in ms. */
function zoneOffset(zone: string, instant: number): number {
  return wallTime(zone, instant) - Math.floor(instant / 1000) * 1000;
}

/** The instants whose wall clock reads `wall`, earliest first: none in a skipped hour, two in a repeated one. */
function instantsOf(zone: string, wall: number): number[] {
  if (zone === "UTC") return [wall];
  const offsets = new Set([zoneOffset(zone, wall - DAY), zoneOffset(zone, wall + DAY)]);
  return [...new Set([...offsets].map((offset) => wall - offset))].filter((instant) => wallTime(zone, instant) === wall).sort((a, b) => a - b);
}

/** For a wall time a change skipped: the first whole minute after the change. */
function gapEnd(zone: string, wall: number): number {
  const before = zoneOffset(zone, wall - DAY);
  const after = zoneOffset(zone, wall + DAY);
  const from = Math.floor((wall - Math.max(before, after)) / MINUTE) * MINUTE;
  const to = wall - Math.min(before, after);
  for (let instant = from; instant <= to; instant += MINUTE) {
    if (zoneOffset(zone, instant) === after) return instant;
  }
  return to;
}

/** `sha256:` and the first 12 hex digits of a token's SHA-256 digest (given as `sha256:<hex>` or bare hex). */
export function studioCronCreatedBy(digest: string): string {
  const hex = digest.toLowerCase().replace(/^sha256:/, "");
  return `sha256:${hex.slice(0, 12)}`;
}

/**
 * What a cron create asks for: the schedule, and the run each firing starts.
 * With `newThread: true`, `onRunCompleted: "keep" | "delete"` controls the fresh thread's lifetime; omission keeps it.
 * `delete` removes the thread and its deletable runs through normal thread deletion after the run succeeds, fails or
 * is cancelled. Cleanup is retried on scheduler ticks and survives restarts; queued, running, waiting, paused and
 * interrupted runs are not deleted. The policy requires `newThread: true`; threadless jobs are unchanged.
 */
export interface StudioCronCreateRequest extends StudioRunStreamOptions {
  readonly schedule: string;
  readonly timezone?: string;
  /**
   * Create the cron paused: it has no next run and fires nothing until a `PATCH` with `paused: false` resumes it. Absent
   * or false creates it running. A cron control, so it is not part of the run request each firing sends.
   */
  readonly paused?: boolean;
  /** Create a new durable thread for each firing; absent or false keeps stateless runs. */
  readonly newThread?: boolean;
  /** Fresh-thread completion policy; only with newThread: true. Absent means keep. */
  readonly onRunCompleted?: "keep" | "delete";
  readonly entry?: string;
  readonly input: StudioEntryRunRequest["input"];
  readonly metadata?: StudioEntryRunRequest["metadata"];
  readonly preset?: StudioEntryRunRequest["preset"];
  readonly multitaskStrategy?: StudioEntryRunRequest["multitaskStrategy"];
  readonly durability?: StudioEntryRunRequest["durability"];
  readonly webhook?: string | null;
  readonly webhookContext?: StudioEntryRunRequest["webhookContext"];
  /** Breakpoints each firing's run takes (LangGraph's interrupt_before and interrupt_after). */
  readonly breakpoints?: StudioEntryRunRequest["breakpoints"];
  /** The cron stops firing at this time: no firing is due at or after it. ISO 8601; absent means it has no end. */
  readonly endTime?: string;
  /** LangGraph's run config: only `configurable`. Each firing's run takes it as `metadata.configurable`. */
  readonly config?: { readonly configurable?: JsonObject };
  /** Each firing's run takes this as `metadata.context`; a create is accepted whether or not the entry declares a context schema; nothing enforces one. */
  readonly context?: JsonObject;
}

/** A cron create, checked: its schedule, and the run request each firing sends (the request without the schedule). */
export interface StudioCronCreate {
  readonly schedule: StudioCronSchedule;
  readonly newThread: boolean;
  /** True only when the request asked for a paused cron; a running cron omits it. */
  readonly paused?: true;
  /** Omission keeps each fresh thread, as before. */
  readonly onRunCompleted?: "keep" | "delete";
  readonly run: StudioEntryRunRequest;
  /** The run request's body as JSON: what each firing posts, before the cron controls below are merged in. */
  readonly runBody: JsonObject;
  /** The cron's end time as a UTC instant, if it has one. */
  readonly endTime?: string;
  readonly config?: JsonObject;
  readonly context?: JsonObject;
}

const CRON_KEYS = new Set([
  "schedule", "timezone", "newThread", "onRunCompleted", "paused", "entry", "input", "metadata", "preset", "multitaskStrategy", "durability",
  ...STUDIO_RUN_STREAM_KEYS, "webhook", "webhookContext", "breakpoints", ...STUDIO_CRON_CONTROL_KEYS
]);

/**
 * Checks a cron create body: the schedule and time zone, and the run part with the run request's own parser, so a
 * firing never fails on the request's shape. `afterSeconds` and `onDisconnect` are refused: a cron's runs start at
 * its schedule, with no client attached. Any other field the list above lacks is refused by name.
 */
export function parseStudioCronCreate(value: unknown): StudioCronCreate {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value)) throw new StudioCronError("invalid_cron", STUDIO_CRON_SENTENCES.request);
  if (Object.hasOwn(value, "afterSeconds") || Object.hasOwn(value, "onDisconnect")) {
    throw new StudioCronError("invalid_cron", STUDIO_CRON_SENTENCES.noClient, 400, { field: Object.hasOwn(value, "afterSeconds") ? "afterSeconds" : "onDisconnect" });
  }
  const unknown = Object.keys(value).find((key) => !CRON_KEYS.has(key));
  if (unknown !== undefined) throw new StudioCronError("invalid_cron", studioCronUnknownField(unknown), 400, { field: unknown });
  const scheduleValue = Object.hasOwn(value, "schedule") ? value.schedule : undefined;
  const timezone = Object.hasOwn(value, "timezone") ? value.timezone : undefined;
  const newThread = Object.hasOwn(value, "newThread") ? value.newThread : undefined;
  const onRunCompleted = Object.hasOwn(value, "onRunCompleted") ? value.onRunCompleted : undefined;
  const paused = Object.hasOwn(value, "paused") ? value.paused : undefined;
  const runBody = Object.fromEntries(Object.entries(value).filter(([key]) =>
    !["schedule", "timezone", "newThread", "onRunCompleted", "paused", ...STUDIO_CRON_CONTROL_KEYS].includes(key)));
  const endTime = Object.hasOwn(value, "endTime") && value.endTime !== null ? parseStudioCronEndTime(value.endTime) : undefined;
  const config = Object.hasOwn(value, "config") ? parseStudioCronConfig(value.config) : undefined;
  const context = Object.hasOwn(value, "context") ? parseStudioCronContext(value.context) : undefined;
  if (Object.hasOwn(value, "paused") && typeof paused !== "boolean") throw invalid("paused must be true or false.", "paused");
  if (newThread !== undefined && typeof newThread !== "boolean") {
    throw new StudioCronError("invalid_cron", "newThread must be true or false.", 400, { field: "newThread" });
  }
  if (Object.hasOwn(value, "onRunCompleted")) {
    if (newThread !== true) throw invalid("onRunCompleted requires newThread: true.", "onRunCompleted");
    if (onRunCompleted !== "keep" && onRunCompleted !== "delete") throw invalid('onRunCompleted must be "keep" or "delete".', "onRunCompleted");
  }
  const schedule = parseStudioCronSchedule(scheduleValue, timezone);
  return {
    schedule, newThread: newThread === true, ...(paused === true ? { paused } : {}), ...(onRunCompleted === "keep" || onRunCompleted === "delete" ? { onRunCompleted } : {}),
    run: parseStudioEntryRunRequest(runBody, { streamFields: "cron" }), runBody,
    ...(endTime === undefined ? {} : { endTime }), ...(config === undefined ? {} : { config }), ...(context === undefined ? {} : { context })
  };
}

/** A partial cron update. Input and metadata replace, rather than merge with, the saved run's values. */
export interface StudioCronUpdate extends StudioRunStreamOptions {
  readonly paused?: boolean;
  readonly schedule?: string;
  readonly timezone?: string;
  readonly input?: StudioEntryRunRequest["input"];
  readonly metadata?: JsonObject;
  /** The time the cron stops firing, as a UTC instant; null clears it. */
  readonly endTime?: string | null;
  /** Replace the run config (only `configurable`) and the run context each firing takes. */
  readonly config?: JsonObject;
  readonly context?: JsonObject;
  /** Each side named replaces that side of the breakpoints each firing's run takes (LangGraph's interrupt_before and interrupt_after); a side left out is kept. */
  readonly breakpoints?: StudioEntryRunRequest["breakpoints"];
  /** Replace the webhook (null clears it), the durability and the multitask strategy each firing's run takes. */
  readonly webhook?: string | null;
  readonly durability?: StudioEntryRunRequest["durability"];
  readonly multitaskStrategy?: StudioEntryRunRequest["multitaskStrategy"];
  /** Whether a cron that starts a new thread each firing keeps or deletes it; refused on a cron that does not. */
  readonly onRunCompleted?: "keep" | "delete";
}

/** The cron update fields that change the run request each firing sends (the rest are cron controls). */
export const STUDIO_CRON_REQUEST_FIELDS: readonly string[] = ["input", "metadata", "config", "context", "breakpoints", "endTime", "webhook", "durability", "multitaskStrategy", "onRunCompleted", ...STUDIO_RUN_STREAM_KEYS];

const CRON_UPDATE_KEYS = new Set(["paused", "schedule", "timezone", "input", "metadata", "config", "context", "breakpoints", "endTime", "webhook", "durability", "multitaskStrategy", "onRunCompleted", ...STUDIO_RUN_STREAM_KEYS]);

/** Checks own update fields, sharing create's schedule/timezone parser and the legacy pause refusal. */
export function parseStudioCronUpdate(value: unknown): StudioCronUpdate {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  if (!isJsonObject(value) || Object.keys(value).length === 0) throw invalid(STUDIO_CRON_SENTENCES.update, "body");
  const unknown = Object.keys(value).find(key => !CRON_UPDATE_KEYS.has(key));
  if (unknown !== undefined) throw invalid(studioCronUnknownField(unknown), unknown);
  const hasPaused = Object.hasOwn(value, "paused");
  if (hasPaused && typeof value.paused !== "boolean") throw invalid("paused must be true or false.", "paused");
  const hasTimezone = Object.hasOwn(value, "timezone");
  const schedule = Object.hasOwn(value, "schedule")
    ? parseStudioCronSchedule(value.schedule, hasTimezone ? value.timezone : undefined) : undefined;
  const timezone = hasTimezone ? schedule?.timezone ?? parseStudioCronTimezone(value.timezone) : undefined;
  if (Object.hasOwn(value, "metadata") && !isJsonObject(value.metadata)) throw invalid("metadata must be a JSON object.", "metadata");
  if (Object.hasOwn(value, "input") && value.input === undefined) throw invalid("input must be a JSON value.", "input");
  // The stream fields replace the stored ones the firings record; they do not change a run's own stream.
  const stream = parseStudioRunStreamOptions(value);
  const onRunCompleted = Object.hasOwn(value, "onRunCompleted") ? value.onRunCompleted : undefined;
  if (Object.hasOwn(value, "onRunCompleted") && onRunCompleted !== "keep" && onRunCompleted !== "delete") throw invalid('onRunCompleted must be "keep" or "delete".', "onRunCompleted");
  return {
    ...stream,
    ...(hasPaused ? { paused: value.paused as boolean } : {}),
    ...(schedule === undefined ? {} : { schedule: schedule.expression }),
    ...(timezone === undefined ? {} : { timezone }),
    ...(Object.hasOwn(value, "input") ? { input: value.input as StudioEntryRunRequest["input"] } : {}),
    ...(Object.hasOwn(value, "metadata") ? { metadata: value.metadata as JsonObject } : {}),
    ...(Object.hasOwn(value, "endTime") ? { endTime: value.endTime === null ? null : parseStudioCronEndTime(value.endTime) } : {}),
    ...(Object.hasOwn(value, "config") ? { config: parseStudioCronConfig(value.config) } : {}),
    ...(Object.hasOwn(value, "context") ? { context: parseStudioCronContext(value.context) } : {}),
    ...(Object.hasOwn(value, "breakpoints") ? { breakpoints: value.breakpoints as StudioEntryRunRequest["breakpoints"] } : {}),
    ...(Object.hasOwn(value, "webhook") ? { webhook: value.webhook as string | null } : {}),
    ...(Object.hasOwn(value, "durability") ? { durability: value.durability as StudioEntryRunRequest["durability"] } : {}),
    ...(Object.hasOwn(value, "multitaskStrategy") ? { multitaskStrategy: value.multitaskStrategy as StudioEntryRunRequest["multitaskStrategy"] } : {}),
    ...(Object.hasOwn(value, "onRunCompleted") ? { onRunCompleted: onRunCompleted as "keep" | "delete" } : {})
  };
}

/** A cron as the API shows it. Never its input, and never a token: who made it is a short digest of the token. */
export interface StudioCronView {
  readonly id: string;
  readonly schedule: string;
  readonly timezone: string;
  readonly entry: string;
  /** The selected thread, or null for stateless runs or a new thread per firing. */
  readonly threadId: string | null;
  /** Present when each firing creates a new durable thread. */
  readonly newThread?: true;
  /** Omission keeps each fresh thread, as before. */
  readonly onRunCompleted?: "keep" | "delete";
  readonly paused: boolean;
  /** The next time it fires; null while it is paused. */
  readonly nextRunAt: string | null;
  /** When the last firing that started a run was due, and that run. */
  readonly lastRunAt: string | null;
  readonly lastRunId: string | null;
  /** The latest firing that started no run: missed while the server was stopped or the cron paused, or refused. */
  readonly lastSkippedAt: string | null;
  readonly createdAt: string;
  /** `sha256:` and the first 12 hex digits of the digest of the token that made it. */
  readonly createdBy: string;
  /** Present when its runs name a webhook or a context (never the values). */
  readonly webhook?: true;
  /** When it stops firing, as a UTC instant; absent when it has no end time. */
  readonly endTime?: string;
}

/** The cron-list response: the deployment's cron views and its maximum number of crons. */
export interface StudioCronList {
  readonly crons: readonly StudioCronView[];
  /** The most crons this deployment takes. */
  readonly limit: number;
}

/** Confirmation that the cron with the returned id was deleted. */
export interface StudioCronDeleted {
  readonly id: string;
  readonly deleted: true;
}

/** A cron search or count filter (LangGraph `POST /runs/crons/search` and `/count`): every field given must match. */
export interface StudioCronFilter {
  /** LangGraph's assistant_id: the preset id a cron was made from, or the entry id (the graph name) it runs. */
  readonly assistantId?: string;
  readonly entry?: string;
  readonly threadId?: string;
  readonly paused?: boolean;
  /** Exact match: every key given equals the same key of the cron's saved run metadata. */
  readonly metadata?: JsonObject;
}

/** The fields `select` names: the cron view's own, and `metadata` and `updatedAt`, which only a select shows. A cron's run input is not one. */
export const STUDIO_CRON_SELECT_FIELDS = [
  "id", "schedule", "timezone", "entry", "threadId", "newThread", "onRunCompleted", "paused", "nextRunAt", "lastRunAt", "lastRunId", "lastSkippedAt",
  "createdAt", "createdBy", "webhook", "endTime", "metadata", "updatedAt"
] as const;
/** One field name a cron search may list in `select`. */
export type StudioCronSelectField = (typeof STUDIO_CRON_SELECT_FIELDS)[number];

/** A cron search: the filter, then an order (paused crons, with no next run, sort last) and a page of it. */
export interface StudioCronSearch extends StudioCronFilter {
  /** The view fields each cron shows (id is always there); absent: the whole view. */
  readonly select?: readonly StudioCronSelectField[];
  readonly sortBy: "createdAt" | "nextRunAt";
  readonly sortOrder: "asc" | "desc";
  /** 1 to 100; default 10. */
  readonly limit: number;
  readonly offset: number;
}

/** The cron-search response: one page of cron views and how many crons match the filter in all. */
export interface StudioCronSearchPage {
  readonly crons: readonly StudioCronView[];
  readonly total: number;
}

/** The cron-count response: how many crons match the filter. */
export interface StudioCronCount {
  readonly count: number;
}

/**
 * Reads a cron search body (`mode: "search"`) or count body (`"count"`, filter fields only). Undefined (an empty body) is
 * an empty search. Refuses anything else with a 400 `invalid_request` whose details name the field (`body` for a non-object).
 */
export function parseStudioCronSearch(value: unknown, mode: "search"): StudioCronSearch;
export function parseStudioCronSearch(value: unknown, mode: "count"): StudioCronFilter;
export function parseStudioCronSearch(value: unknown, mode: "search" | "count"): StudioCronSearch | StudioCronFilter {
  const body = value === undefined ? {} : value;
  const invalid = (field: string, message: string) => new StudioProtocolError("invalid_request", message, 400, { field });
  if (!isJsonObject(body)) throw invalid("body", `cron ${mode} takes a JSON object.`);
  const fields = mode === "search" ? ["assistantId", "entry", "threadId", "paused", "metadata", "select", "sortBy", "sortOrder", "limit", "offset"] : ["assistantId", "entry", "threadId", "paused", "metadata"];
  const unknown = Object.keys(body).find(key => !fields.includes(key));
  if (unknown !== undefined) throw invalid(unknown, `cron ${mode} has no field ${unknown}`);
  const filter: { assistantId?: string; entry?: string; threadId?: string; paused?: boolean; metadata?: JsonObject } = {};
  for (const field of ["assistantId", "entry", "threadId"] as const) {
    if (!Object.hasOwn(body, field)) continue;
    const text = body[field];
    if (typeof text !== "string" || text === "") throw invalid(field, `${field} must be a non-empty string.`);
    filter[field] = text;
  }
  if (Object.hasOwn(body, "paused")) {
    if (typeof body.paused !== "boolean") throw invalid("paused", "paused must be true or false.");
    filter.paused = body.paused;
  }
  if (Object.hasOwn(body, "metadata")) {
    if (!isJsonObject(body.metadata)) throw invalid("metadata", "metadata must be a JSON object.");
    filter.metadata = body.metadata as JsonObject;
  }
  if (mode === "count") return filter;
  const choice = <T extends string>(field: string, allowed: readonly T[], fallback: T): T => {
    if (!Object.hasOwn(body, field)) return fallback;
    const item = body[field];
    if (typeof item !== "string" || !(allowed as readonly string[]).includes(item)) throw invalid(field, `${field} must be ${allowed.join(" or ")}.`);
    return item as T;
  };
  const integer = (field: string, min: number, max: number, fallback: number): number => {
    if (!Object.hasOwn(body, field)) return fallback;
    const item = body[field];
    if (typeof item !== "number" || !Number.isInteger(item) || item < min || item > max) throw invalid(field, `${field} must be an integer from ${min} to ${max}.`);
    return item;
  };
  let select: StudioCronSelectField[] | undefined;
  if (Object.hasOwn(body, "select")) {
    const named = body.select;
    const allowed: readonly unknown[] = STUDIO_CRON_SELECT_FIELDS;
    if (!Array.isArray(named) || named.length === 0 || new Set(named).size !== named.length || !named.every(item => allowed.includes(item))) {
      throw invalid("select", `select must be a non-empty list of distinct fields from ${STUDIO_CRON_SELECT_FIELDS.join(", ")}; a cron's run input is not shown.`);
    }
    select = named as StudioCronSelectField[];
  }
  return {
    ...filter, ...(select === undefined ? {} : { select }), sortBy: choice("sortBy", ["createdAt", "nextRunAt"], "createdAt"), sortOrder: choice("sortOrder", ["asc", "desc"], "desc"),
    limit: integer("limit", 1, 100, 10), offset: integer("offset", 0, Number.MAX_SAFE_INTEGER, 0)
  };
}
