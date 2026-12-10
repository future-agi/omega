import { STUDIO_RUN_ANALYTICS_MAX_BUCKETS, type StudioRunAnalytics } from "@omega/studio-protocol/client";
import { studioRunAnalyticsBucketStarts, studioZoneParts } from "@omega/studio-protocol/zone";

export type MonitorBucket = "5m" | "hour" | "day";
export type MonitorBy = "entry" | "model" | "status";
export interface MonitorQuery {
  readonly since: string;
  readonly until: string;
  readonly bucket: MonitorBucket;
  readonly by: MonitorBy;
  readonly zone: string | undefined;
}

const HOUR = 3_600_000, DAY = 24 * HOUR;
export const MONITOR_BUCKET_MS: Readonly<Record<MonitorBucket, number>> = { "5m": 300_000, hour: HOUR, day: DAY };
export const MONITOR_RANGES = [
  { id: "24h", label: "24 hours", ms: DAY, bucket: "hour" },
  { id: "7d", label: "7 days", ms: 7 * DAY, bucket: "day" },
  { id: "30d", label: "30 days", ms: 30 * DAY, bucket: "day" }
] as const;
export type MonitorRange = (typeof MONITOR_RANGES)[number]["id"];
export const monitorBrowserZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone;

function presetWindow(at: Date, id: MonitorRange, zone: string | undefined): Pick<MonitorQuery, "since" | "until" | "bucket"> {
  const range = MONITOR_RANGES.find((item) => item.id === id)!;
  const ms = at.getTime();
  // Include the current bucket. Day presets count local dates, even when an offset change makes a day short or long.
  const from = range.bucket === "hour" ? ms : ms - range.ms - 3 * DAY;
  const boundaries = studioRunAnalyticsBucketStarts(from, ms + 1, range.bucket, zone);
  const end = boundaries.at(-1)!;
  const start = range.bucket === "hour" ? end - range.ms : boundaries.at(-1 - range.ms / DAY)!;
  return { since: new Date(start).toISOString(), until: new Date(end).toISOString(), bucket: range.bucket };
}

export function defaultMonitorQuery(at: Date, zone = monitorBrowserZone()): MonitorQuery {
  return { ...presetWindow(at, "7d", zone), by: "entry", zone };
}

/** Apply a preset with the current clock and grouping, including from the empty state. */
export function monitorPresetQuery(query: MonitorQuery, id: MonitorRange, at: Date): MonitorQuery {
  return { ...query, ...presetWindow(at, id, query.zone) };
}

export function activeMonitorRange(query: MonitorQuery, at: Date): (typeof MONITOR_RANGES)[number] | undefined {
  return MONITOR_RANGES.find(({ id }) => {
    const { since, until } = presetWindow(at, id, query.zone);
    return query.since === since && query.until === until;
  });
}

/** Count the same partial and full buckets as the server. Null marks a window far past the limit. */
export function monitorBucketCount(start: number, end: number, bucket: MonitorBucket, zone: string | undefined): number | null {
  if (zone === undefined) return Math.ceil(end / MONITOR_BUCKET_MS[bucket]) - Math.floor(start / MONITOR_BUCKET_MS[bucket]);
  if ((end - start) / MONITOR_BUCKET_MS[bucket] > 3 * STUDIO_RUN_ANALYTICS_MAX_BUCKETS) return null;
  return studioRunAnalyticsBucketStarts(start, end, bucket, zone).length - 1;
}

const two = (n: number): string => String(n).padStart(2, "0");
const valid = (date: Date): boolean => Number.isFinite(date.getTime());

/** The chosen clock in a datetime-local field. Requests still use UTC instants. */
export function monitorDateToInput(iso: string, zone: string | undefined): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  if (zone === undefined) return new Date(ms).toISOString().slice(0, 16);
  const { year, month, day, hour, minute } = studioZoneParts(ms, zone);
  return `${String(year).padStart(4, "0")}-${two(month)}-${two(day)}T${two(hour)}:${two(minute)}`;
}

function zoneWallTime(ms: number, zone: string): number {
  const { year, month, day, hour, minute, second } = studioZoneParts(ms, zone);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second);
  return date.getTime();
}

/** Resolve a clock time, picking the first occurrence if it repeats and refusing a skipped time. */
export function monitorInputToDate(value: string, zone: string | undefined): string | null {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?$/.exec(value);
  if (match === null) return null;
  const wall = `${match[1]}:${match[2] ?? "00"}`;
  const clock = new Date(`${wall}Z`);
  if (!valid(clock) || clock.toISOString().slice(0, 19) !== wall) return null;
  if (zone === undefined) return clock.toISOString();
  const wallMs = clock.getTime();
  const matches = [wallMs - DAY, wallMs, wallMs + DAY].flatMap((sample) => {
    const candidate = wallMs - (zoneWallTime(sample, zone) - sample);
    return zoneWallTime(candidate, zone) === wallMs ? [candidate] : [];
  });
  return matches.length === 0 ? null : new Date(Math.min(...matches)).toISOString();
}

function clockFormatters(timeZone: string) {
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone });
  const clock = new Intl.DateTimeFormat("en-US", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone });
  return { day: day.format, clock: clock.format, at: (date: Date) => `${day.format(date)}, ${clock.format(date)}` };
}
const formats = new Map<string, ReturnType<typeof clockFormatters>>();
function wordsFor(zone: string | undefined): ReturnType<typeof clockFormatters> {
  const key = zone ?? "UTC";
  let words = formats.get(key);
  if (words === undefined) { words = clockFormatters(key); formats.set(key, words); }
  return words;
}

function isDayBucket(start: Date, end: Date, zone: string | undefined, bucket: MonitorBucket | undefined): boolean {
  if (bucket !== undefined) return bucket === "day";
  if (!valid(end)) return false;
  const span = end.getTime() - start.getTime();
  return zone === undefined ? start.getTime() % DAY === 0 && span === DAY : span > HOUR && wordsFor(zone).day(start) !== wordsFor(zone).day(end);
}

/** A day tick names only the date; a shorter tick also names the time. */
export function bucketTickWords(start: string, end: string, zone?: string, bucket?: MonitorBucket): string {
  const from = new Date(start), to = new Date(end);
  if (!valid(from)) return start;
  const words = wordsFor(zone);
  return `${isDayBucket(from, to, zone, bucket) ? words.day(from) : words.at(from)}${zone === undefined ? " UTC" : ""}`;
}

/** A UTC bucket range, or the date of a UTC day. */
export function bucketUtcWords(start: string, end: string, bucket?: MonitorBucket): string {
  const from = new Date(start), to = new Date(end);
  if (!valid(from) || !valid(to)) return `${start}–${end}`;
  const { day, clock, at } = wordsFor(undefined);
  if (isDayBucket(from, to, undefined, bucket)) return `${day(from)} (UTC day)`;
  if (day(from) === day(to)) return `${at(from)}–${clock(to)} UTC`;
  if (to.getTime() - from.getTime() < DAY && to.getTime() % DAY === 0) return `${at(from)}–24:00 UTC`;
  return `${at(from)} – ${at(to)} UTC`;
}

function localSpan(from: Date, to: Date, zone: string): string {
  const { day, clock, at } = wordsFor(zone);
  if (day(from) !== day(to)) return `${at(from)} – ${at(to)}`;
  if (clock(from) < clock(to)) return `${at(from)}–${clock(to)}`;
  // A fall clock change can put both ends in the repeated hour. Name the offsets to tell them apart.
  const offset = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "shortOffset" });
  const atOffset = (date: Date) => `${at(date)} ${offset.formatToParts(date).find((part) => part.type === "timeZoneName")?.value ?? ""}`;
  return `${atOffset(from)} – ${atOffset(to)}`;
}

/** A bucket span on the viewer's clock. */
export function bucketLocalWords(start: string, end: string, zone = monitorBrowserZone()): string {
  const from = new Date(start), to = new Date(end);
  return `your time ${!valid(from) || !valid(to) ? `${start}–${end}` : localSpan(from, to, zone)}`;
}

/** One clock per read-out, tooltip or data table. */
export function bucketReaderWords(start: string, end: string, zone?: string, bucket?: MonitorBucket): string {
  if (zone === undefined) return bucketUtcWords(start, end, bucket);
  const from = new Date(start), to = new Date(end);
  if (!valid(from) || !valid(to)) return `${start}–${end}`;
  if (!isDayBucket(from, to, zone, bucket)) return localSpan(from, to, zone);
  const day = wordsFor(zone).day(from);
  const duration = to.getTime() - from.getTime();
  if (duration === DAY) return day;
  const hours = (duration / HOUR).toLocaleString("en-US", { maximumFractionDigits: 4 });
  return `${day} (${hours} hours, ${zone})`;
}

function wallOffset(ms: number, zone: string): number {
  const second = Math.floor(ms / 1000) * 1000;
  return zoneWallTime(second, zone) - second;
}

function repeats(ms: number, zone: string, offset: number): boolean {
  // IANA changes are spaced more than a day apart. Try each day's offset and see if it gives the same wall time.
  return [ms - DAY, ms + DAY].some((sample) => {
    const other = wallOffset(sample, zone);
    return other !== offset && wallOffset(ms + offset - other, zone) === other;
  });
}

function offsetWords(offset: number): string {
  const seconds = Math.abs(offset) / 1000;
  const suffix = seconds % 60 === 0 ? "" : `:${two(seconds % 60)}`;
  return ` UTC${offset < 0 ? "-" : "+"}${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}${suffix}`;
}

/** The selected bucket's two boundaries in one clock, with offsets to disambiguate clock changes. */
export function bucketIntervalWords(start: string, end: string, zone?: string, bucket?: MonitorBucket): string {
  const from = new Date(start), to = new Date(end);
  if (!valid(from) || !valid(to)) return `${start} – ${end}`;
  const { at } = wordsFor(zone);
  const first = from.getTime(), last = to.getTime(), duration = last - first;
  const shortOrLong = isDayBucket(from, to, zone, bucket) && duration !== DAY;
  const hours = shortOrLong ? `${(duration / HOUR).toLocaleString("en-US", { maximumFractionDigits: 4 })} hours, ` : "";
  const clock = zone ?? "UTC";
  if (zone !== undefined && zone !== "UTC") {
    const fromOffset = wallOffset(first, zone), toOffset = wallOffset(last, zone);
    if (shortOrLong || fromOffset !== toOffset || repeats(first, zone, fromOffset) || repeats(last, zone, toOffset)) {
      return `${at(from)}${offsetWords(fromOffset)} – ${at(to)}${offsetWords(toOffset)} (${hours}${clock})`;
    }
  }
  return `${at(from)} – ${at(to)} (${hours}${clock})`;
}

/** Explain UTC days only when their boundaries look different on the viewer's clock. */
export function utcDayNote(start: string, end: string, zone?: string, viewerZone = monitorBrowserZone()): string | undefined {
  const from = new Date(start), to = new Date(end);
  if (zone !== undefined || !valid(from) || !valid(to)) return undefined;
  const utc = wordsFor(undefined), local = wordsFor(viewerZone);
  if ([from, to].every((edge) => utc.at(edge) === local.at(edge))) return undefined;
  return `The first UTC day covers ${localSpan(from, to, viewerZone)} your time.`;
}

/** Translate both UTC window boundaries for readers on a different clock. */
export function utcWindowLocalNote(since: string, end: string, zone?: string, viewerZone = monitorBrowserZone()): string | undefined {
  const from = new Date(since), to = new Date(end);
  if (zone !== undefined || !valid(from) || !valid(to) || [from, to].every((edge) => wallOffset(edge.getTime(), viewerZone) === 0)) return undefined;
  return `Window in your time: ${localSpan(from, to, viewerZone)}.`;
}

function windowSpan(since: string, end: string, zone?: string, bucket?: MonitorBucket): string | undefined {
  const from = new Date(since), to = new Date(end);
  if (!valid(from) || !valid(to)) return undefined;
  const midnight = (date: Date) => {
    if (zone === undefined) return date.getTime() % DAY === 0;
    const { hour, minute, second } = studioZoneParts(date.getTime(), zone);
    return hour === 0 && minute === 0 && second === 0 && date.getUTCMilliseconds() === 0;
  };
  const words = wordsFor(zone);
  const label = bucket === "day" && midnight(from) && midnight(to) ? words.day : words.at;
  return `${label(from)} – ${label(to)}`;
}

/** Both ends of the window in the chosen clock. Whole days only need the dates. */
export function windowSpanWords(since: string, end: string, zone?: string, bucket?: MonitorBucket): string {
  const span = windowSpan(since, end, zone, bucket);
  return span === undefined ? `${since} – ${end}` : `${span} ${zone === undefined ? "UTC" : "your time"}`;
}

/** A compact range with the clock named for the pinned header. */
export function windowHeaderWords(since: string, end: string, zone?: string, bucket?: MonitorBucket): string {
  const span = windowSpan(since, end, zone, bucket) ?? `${since} – ${end}`;
  return `${span} · ${zone === undefined ? "UTC" : `your time, ${zone}`}`;
}

export function windowWords({ since, until, bucket, zone }: StudioRunAnalytics["window"]): string {
  const words = wordsFor(zone);
  const label = bucket === "day" ? words.day : words.at;
  return `from ${label(new Date(since))} to ${label(new Date(until))} ${zone === undefined ? "UTC" : "your time"}`;
}

type Edges = { readonly start: string; readonly end: string };
const instantWords = (ms: number, zone?: string): string => `${wordsFor(zone).at(new Date(ms))}${zone === undefined ? " UTC" : ""}`;

/** The part of a partial bucket the figures count. */
export function countedWords(bucket: Edges, since: number, end: number, zone?: string): string {
  const from = Date.parse(bucket.start) < since ? `from ${instantWords(since, zone)}` : "";
  const to = Date.parse(bucket.end) > end ? `up to ${instantWords(end, zone)}` : "";
  return [from, to].filter(Boolean).join(" ");
}

/** `current`: the clock, not the window's own end, cuts the window. */
export function partialWords(partial: readonly Edges[], since: number, end: number, zone?: string, size?: MonitorBucket, current = false): string | undefined {
  const first = partial[0];
  if (first === undefined) return undefined;
  if (since >= end) return "This window has not started.";
  const cutStart = Date.parse(first.start) < since;
  const cutEnd = partial.find(({ start, end: edge }) => Date.parse(start) < end && end < Date.parse(edge));
  // The cutoff may be a past window edge. Buckets starting at or after it show that the clock cut this window short.
  const hasLater = Date.parse(partial.at(-1)!.start) >= end;
  if (cutEnd === undefined && !hasLater) {
    return `${bucketReaderWords(first.start, first.end, zone, size)} is partial: counted from ${instantWords(since, zone)}.`;
  }
  const unit = size === "5m" ? "5-minute period" : size ?? "bucket";
  const from = cutStart ? ` from ${instantWords(since, zone)}` : "";
  const detail = cutStart
    ? cutEnd !== undefined && cutEnd !== first ? `the first and last ${unit}s are partial` : `the first ${unit} is partial`
    : cutEnd === undefined ? "" : `the ${hasLater || current ? "current" : "last"} ${unit} is partial`;
  const later = hasLater ? `${detail === "" ? "" : " and "}later ${unit}s have not started` : "";
  return `Data runs${from} to ${instantWords(end, zone)}; ${detail}${later}.`;
}
