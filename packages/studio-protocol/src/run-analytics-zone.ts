export const studioTimeZonePattern = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+)*$/;
export const studioRunAnalyticsBucketMs = { "5m": 300_000, hour: 3_600_000, day: 86_400_000 } as const;
type Bucket = keyof typeof studioRunAnalyticsBucketMs;
const dayMs = 86_400_000;

// Keep the most recent formatter, without growing a cache from request values.
let last: { zone: string; formatter: Intl.DateTimeFormat } | undefined;
function formatterFor(zone: string): Intl.DateTimeFormat {
  if (last?.zone === zone) return last.formatter;
  const formatter = new Intl.DateTimeFormat("en-US", { timeZone: zone, calendar: "gregory", numberingSystem: "latn",
    year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric", era: "short", hourCycle: "h23" });
  last = { zone, formatter };
  return formatter;
}

export function isStudioTimeZone(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 64 || !studioTimeZonePattern.test(value)) return false;
  try { formatterFor(value); return true; } catch { return false; }
}

/** Calendar and clock fields at an instant, with midnight as hour 0. */
export function studioZoneParts(ms: number, zone = "UTC"): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  let bc = false;
  for (const { type, value } of formatterFor(zone).formatToParts(ms)) {
    switch (type) {
      case "era": bc = value === "BC"; break;
      case "year": case "month": case "day": case "hour": case "minute": case "second": parts[type] = Number(value); break;
    }
  }
  if (bc) parts.year = 1 - parts.year;
  return parts;
}

function offsetAt(ms: number, zone: string): number {
  const { year, month, day, hour, minute, second } = studioZoneParts(ms, zone);
  // setUTCFullYear also works for years 0 to 99, which Date.UTC treats as 1900 to 1999.
  const wall = new Date(0);
  wall.setUTCFullYear(year, month - 1, day);
  wall.setUTCHours(hour, minute, second);
  return wall.getTime() - ms;
}

/** Split UTC spans at offset changes, which are spaced more than a day apart in IANA zones. */
function* offsetSpans(from: number, zone: string): Generator<readonly [from: number, end: number, offset: number]> {
  let offset = offsetAt(from, zone);
  for (let end = from + dayMs; ; end += dayMs) {
    const next = offsetAt(end, zone);
    if (offset !== next) {
      // IANA transition instants have whole-second precision.
      let lo = from, hi = end;
      while (hi - lo > 1000) {
        const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
        if (offsetAt(mid, zone) === offset) lo = mid; else hi = mid;
      }
      yield [from, hi, offset];
      from = hi;
      offset = next;
    }
    if (from < end) yield [from, end, offset];
    from = end;
  }
}

function* boundaries(since: number, bucket: Bucket, zone?: string): Generator<number> {
  const width = studioRunAnalyticsBucketMs[bucket];
  if (zone === undefined || zone === "UTC") {
    for (let at = Math.floor(since / width) * width; ; at += width) yield at;
  } else {
    // Look back far enough to find the containing bucket and see both sides of a roll back across midnight.
    const lookback = Math.floor(since / dayMs) * dayMs - 2 * dayMs;
    let lastDate = -Infinity;
    for (const [from, end, offset] of offsetSpans(lookback, zone)) {
      const wall = from + offset;
      if (bucket === "day") {
        const date = Math.floor(wall / dayMs);
        // A new date can start at a jump past midnight. A repeated midnight does not start a second day.
        if (date > lastDate) { lastDate = date; yield from; }
      }
      for (let mark = Math.ceil(wall / width) * width; mark - offset < end; mark += width) {
        if (bucket === "day") {
          const date = mark / dayMs;
          if (date <= lastDate) continue;
          lastDate = date;
        }
        yield mark - offset;
      }
    }
  }
}

/** The start instants covering the interval, followed by the last bucket's end. */
export function studioRunAnalyticsBucketStarts(sinceMs: number, untilMs: number, bucket: "5m" | "hour" | "day", zone?: string): number[] {
  return collectStudioRunAnalyticsBucketStarts(sinceMs, untilMs, bucket, zone, Infinity);
}

/** Request paths can stop at the first bucket beyond their cap. */
export function collectStudioRunAnalyticsBucketStarts(since: number, until: number, bucket: Bucket, zone: string | undefined, limit: number): number[] {
  const starts: number[] = [];
  if (!Object.hasOwn(studioRunAnalyticsBucketMs, bucket) || !(since < until && Math.abs(since) <= 8.64e15 && Math.abs(until) <= 8.64e15)) return starts;
  for (const at of boundaries(since, bucket, zone)) {
    if (at <= since) starts[0] = at;
    else starts.push(at);
    if (at >= until || starts.length === limit + 2) break;
  }
  return starts;
}
