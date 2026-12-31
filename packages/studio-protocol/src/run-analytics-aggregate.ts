import { STUDIO_PICO_PER_USD, studioCostPico } from "./prices.js";
import {
  STUDIO_RUN_ANALYTICS_MAX_BUCKETS, STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS, STUDIO_RUN_ANALYTICS_MAX_GROUPS,
  STUDIO_RUN_ANALYTICS_MAX_RUNS, STUDIO_RUN_ANALYTICS_PROTOCOL, isStudioIsoInstant,
  type StudioRunAnalytics, type StudioRunAnalyticsQuery, type StudioRunAnalyticsSlice,
} from "./run-analytics.js";
import { collectStudioRunAnalyticsBucketStarts } from "./run-analytics-zone.js";
import { STUDIO_RUN_STATS_STATUSES } from "./run-stats.js";
import type { StudioModelTotals, StudioRunTotals, StudioUnpricedReason } from "./run-totals.js";
import type { StudioRunStatus } from "./run.js";
import type { StudioRunListItem } from "./thread.js";

/** The list is authoritative for status and window membership, even if reading totals returned 404. */
export interface StudioRunAnalyticsRow {
  readonly run: StudioRunListItem;
  readonly totals: StudioRunTotals | null;
  readonly feedback: ReadonlyArray<{ readonly key: string; readonly score?: number | boolean | null }>;
}

/**
 * Counts rows by status, with a 0 entry for each status in `STUDIO_RUN_STATS_STATUSES` that no row has.
 * Studio's run stats and each run analytics slice use it.
 */
export function countStudioRunStatuses(rows: readonly Pick<StudioRunListItem, "status">[]): Record<StudioRunStatus, number> {
  const counts = Object.fromEntries(STUDIO_RUN_STATS_STATUSES.map(status => [status, 0])) as Record<StudioRunStatus, number>;
  for (const row of rows) counts[row.status]++;
  return counts;
}

const keyOrder = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
type Usage = Pick<StudioRunTotals, "tokens" | "cost">;
interface Member { row: StudioRunAnalyticsRow; usage: readonly Usage[] }

/** Discard each batch's losers: ranking workspace stays within twice the cut even for very many distinct keys. */
function top<T>(items: Iterable<T>, limit: number, order: (a: T, b: T) => number): T[] {
  const kept: T[] = [];
  for (const item of items) {
    kept.push(item);
    if (kept.length === 2 * limit) { kept.sort(order); kept.length = limit; }
  }
  return kept.sort(order).slice(0, limit);
}
function increment(counts: Map<string, number>, key: string): void { counts.set(key, (counts.get(key) ?? 0) + 1); }

// Every finite binary64 is an integer multiple of 2^-1074. Summing those units
// keeps even the smallest residual exact, independent of order or intermediate overflow.
const scoreBits = new DataView(new ArrayBuffer(8));
const hiddenBit = 1n << 52n;
function scoreUnits(value: number): bigint {
  scoreBits.setFloat64(0, value);
  const bits = scoreBits.getBigUint64(0), exponent = (bits >> 52n) & 0x7ffn;
  const fraction = bits & (hiddenBit - 1n);
  const units = exponent === 0n ? fraction : (hiddenBit + fraction) << (exponent - 1n);
  return value < 0 ? -units : units;
}

// Singletons need no conversion. For a sum, divide once, rounding to the nearest
// representable significand (ties to even) before restoring its power of two.
function scoreMean(sum: bigint | number, count: number): number {
  if (typeof sum === "number") return sum;
  const magnitude = sum < 0n ? -sum : sum, n = BigInt(count);
  const wholeUnits = magnitude / n;
  const shift = Math.max(0, wholeUnits.toString(2).length - 53);
  const divisor = n << BigInt(shift);
  let significand = magnitude / divisor;
  const twiceRemainder = 2n * (magnitude % divisor);
  if (twiceRemainder > divisor || (twiceRemainder === divisor && (significand & 1n) !== 0n)) significand++;
  const value = Number(significand) * 2 ** (shift - 1074);
  return sum < 0n ? -value : value;
}

function slice(members: readonly Member[]): StudioRunAnalyticsSlice {
  const statuses = countStudioRunStatuses(members.map(m => m.row.run));
  // A refused run has its own count in `statuses.refused`: it is not an error and not in `finished`, so the error rate reads
  // failed (and interrupted) over succeeded plus those.
  const errors = statuses.failed + statuses.interrupted, finished = statuses.succeeded + errors;
  const times: number[] = [], tokens = { input: 0, output: 0, reasoning: 0, total: 0 };
  const unpriced = new Map<string, { model: string; reason: StudioUnpricedReason; calls: number }>();
  const scores = new Map<string, { count: number; sum: number | bigint }>();
  // Whole picodollars as bigint: exact for any window; Number only at the wire.
  let pico = 0n, pricedCalls = 0, unpricedCalls = 0;
  for (const { row: { run, totals, feedback }, usage } of members) {
    if ((run.status === "succeeded" || run.status === "failed" || run.status === "interrupted" || run.status === "refused") && totals && totals.endedAt !== null && Number.isFinite(totals.wallMs)) times.push(totals.wallMs);
    for (const { tokens: t, cost } of usage) {
      tokens.input += t.input; tokens.output += t.output; tokens.reasoning += t.reasoning; tokens.total += t.total;
      if (cost.usd !== null && Number.isFinite(cost.usd)) pico += BigInt(studioCostPico(cost.usd));
      pricedCalls += cost.pricedCalls;
      for (const { model, reason, calls } of cost.unpriced) {
        const key = `${reason}:${model}`; // The two reason literals contain no colon.
        const prev = unpriced.get(key);
        if (prev) prev.calls += calls; else unpriced.set(key, { model, reason, calls });
        unpricedCalls += calls;
      }
    }
    for (const { key, score } of feedback) {
      if (typeof score !== "boolean" && !(typeof score === "number" && Number.isFinite(score))) continue;
      const value = Number(score), prev = scores.get(key);
      if (!prev) { scores.set(key, { count: 1, sum: value }); continue; }
      prev.sum = (typeof prev.sum === "number" ? scoreUnits(prev.sum) : prev.sum) + scoreUnits(value);
      prev.count++;
    }
  }
  times.sort((a, b) => a - b);
  const rank = (percent: number) => times[Math.ceil(percent * times.length / 100) - 1] ?? null;
  const feedback = top(scores, STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS, ([a, x], [b, y]) => y.count - x.count || keyOrder(a, b))
    .map(([key, { count, sum }]) => ({ key, count, mean: scoreMean(sum, count) }));
  return { runs: members.length, statuses, finished, errors, errorRate: finished ? errors / finished : null,
    latency: { timed: times.length, p50Ms: rank(50), p95Ms: rank(95), p99Ms: rank(99), maxMs: rank(100) }, tokens,
    cost: { usd: pricedCalls ? Number(pico) / STUDIO_PICO_PER_USD : null, pricedCalls, unpricedCalls,
      unpriced: [...unpriced.values()].sort((a, b) => keyOrder(a.model, b.model) || keyOrder(a.reason, b.reason)) },
    feedback, feedbackKeysCut: feedback.length < scores.size };
}

/**
 * Group a run's model shares for analytics and run list filtering. A literal '(unnamed)' and an empty label share a group.
 * The result has one empty group for totals without shares ('(none)') or unreadable totals ('(unknown)').
 */
export function studioRunModelGroups(totals: Pick<StudioRunTotals, "byModel" | "asked"> | null): ReadonlyMap<string, readonly StudioModelTotals[]> {
  const shares = [...totals?.byModel ?? [], ...totals?.asked?.byModel ?? []];
  if (!shares.length) return new Map([[totals ? "(none)" : "(unknown)", []]]);
  const models = new Map<string, StudioModelTotals[]>();
  for (const share of shares) {
    const key = share.model || "(unnamed)", prev = models.get(key);
    if (prev) prev.push(share); else models.set(key, [share]);
  }
  return models;
}

function memberships(member: Member, by: NonNullable<StudioRunAnalyticsQuery["by"]>): ReadonlyMap<string, readonly Usage[]> {
  const { row: { run, totals }, usage } = member;
  if (by === "entry") return new Map([[run.entryId || "(none)", usage]]);
  if (by === "status") return new Map([[run.status, usage]]);
  return studioRunModelGroups(totals);
}

function bucket(members: Member[], start: number, end: number, by: StudioRunAnalyticsQuery["by"]): StudioRunAnalytics["buckets"][number] {
  const counts = new Map<string, number>(), selected = new Map<string, Member[]>();
  if (by !== null) {
    for (const member of members) for (const key of memberships(member, by).keys()) increment(counts, key);
    for (const [key] of top(counts, STUDIO_RUN_ANALYTICS_MAX_GROUPS, ([a, x], [b, y]) => y - x || keyOrder(a, b))) selected.set(key, []);
    for (const member of members) for (const [key, usage] of memberships(member, by)) {
      // A group without model shares uses the run's totals, if readable.
      selected.get(key)?.push({ row: member.row, usage: usage.length ? usage : member.usage });
    }
  }
  return { start: new Date(start).toISOString(), end: new Date(end).toISOString(), total: slice(members),
    groups: [...selected].map(([key, group]) => ({ key, ...slice(group) })), groupsCut: selected.size < counts.size };
}

/** Aggregate a normalized query. A caller that limited its reads up front can report the cut via `truncated`. */
export function aggregateStudioRunAnalytics(rows: readonly StudioRunAnalyticsRow[], query: StudioRunAnalyticsQuery,
  options: { maxRuns?: number; truncated?: boolean } = {}): StudioRunAnalytics {
  const maxRuns = options.maxRuns ?? STUDIO_RUN_ANALYTICS_MAX_RUNS;
  if (!Number.isInteger(maxRuns) || maxRuns < 1 || maxRuns > STUDIO_RUN_ANALYTICS_MAX_RUNS) throw new RangeError("Invalid analytics maxRuns");
  const since = Date.parse(query.since), until = Date.parse(query.until);
  const zone = Object.hasOwn(query, "zone") ? query.zone : undefined;
  const starts = collectStudioRunAnalyticsBucketStarts(since, until, query.bucket, zone, STUDIO_RUN_ANALYTICS_MAX_BUCKETS);
  const count = starts.length - 1;
  if (count < 1 || count > STUDIO_RUN_ANALYTICS_MAX_BUCKETS) throw new RangeError("Invalid analytics window");
  function* eligible() {
    for (const row of rows) {
      const when = isStudioIsoInstant(row.run.createdAt) ? Date.parse(row.run.createdAt) : NaN;
      if (when >= since && when < until) yield { row, when };
    }
  }
  const newest = top(eligible(), maxRuns + 1, (a, b) => b.when - a.when || keyOrder(a.row.run.id, b.row.run.id));
  const members: Member[] = [], lanes = Array.from({ length: count }, (): Member[] => []);
  let unreadable = 0, lane = count - 1;
  // The selected runs are sorted newest first, so one backward walk covers all bucket boundaries.
  for (const { row, when } of newest.slice(0, maxRuns)) {
    // What the agents that a run asked used is money of the run too; their runs are not in the list.
    const member = { row, usage: row.totals ? [row.totals, ...(row.totals.asked ? [row.totals.asked] : [])] : [] };
    if (!row.totals) unreadable++;
    while (when < starts[lane]!) lane--;
    members.push(member); lanes[lane]!.push(member);
  }
  return { protocol: STUDIO_RUN_ANALYTICS_PROTOCOL, window: query, maxRuns, read: members.length,
    truncated: options.truncated === true || newest.length > maxRuns, unreadable, total: slice(members),
    buckets: lanes.map((lane, i) => bucket(lane, starts[i]!, starts[i + 1]!, query.by)) };
}
