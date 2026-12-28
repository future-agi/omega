import { describe, expect, it } from "vitest";
import * as protocol from "./index.js";
import type { StudioRunTotals } from "./run-totals.js";
import type { StudioRunListItem } from "./thread.js";

const start = Date.UTC(2026, 2, 10);
const instant = (offset: number) => new Date(start + offset).toISOString();
const hour = 3_600_000;
const window = { since: instant(0), until: instant(hour), bucket: "hour", by: null } as const;
const aggregate = (...args: Parameters<typeof protocol.aggregateStudioRunAnalytics>) => protocol.aggregateStudioRunAnalytics(...args);

function priced(model: string, input: number, usd: number) {
  return { model, calls: 1, tokens: { input, output: 2, reasoning: 1, total: input + 3, reportedCalls: 1 },
    cost: { usd, pricedCalls: 1, unpriced: [] } };
}
type Score = { key: string; score: number | boolean | null };
function row(id: string, opts: { status?: StudioRunListItem["status"]; entryId?: string | null; at?: number;
  wallMs?: number; ended?: boolean; totals?: Partial<StudioRunTotals>; feedback?: Score[] } = {}) {
  const createdAt = instant(opts.at ?? 0), status = opts.status ?? "succeeded", wallMs = opts.wallMs ?? 1;
  const run: StudioRunListItem = { id, status, createdAt, updatedAt: createdAt, workflowId: "w", traceId: id,
    threadId: null, project: null, lastCheckpointId: null, entryId: opts.entryId ?? null };
  const live = status === "running" || status === "waiting";
  const totals: StudioRunTotals = { runId: id, status, live, startedAt: createdAt,
    endedAt: live || opts.ended === false ? null : instant((opts.at ?? 0) + wallMs), wallMs, agentMs: wallMs,
    humanWaitMs: 0, idleMs: 0, waits: 0, modelCalls: 0, toolCalls: 0, models: [], byModel: [],
    tokens: { input: 0, output: 0, reasoning: 0, total: 0, reportedCalls: 0 }, cost: { usd: null, pricedCalls: 0, unpriced: [] },
    steps: [], ...opts.totals };
  return { run, totals, feedback: opts.feedback ?? [] };
}

describe("aggregateStudioRunAnalytics on recorded rows", () => {
  it("uses CLI finished/error rules, wall time only with an end, and live usage so far", () => {
    const live = priced("main", 10, 0.01);
    const rows = [row("a", { wallMs: 2000 }), row("b", { wallMs: 4000 }),
      row("crash", { status: "interrupted", wallMs: 888_000 }), row("failed", { status: "failed", ended: false }),
      row("cancel", { status: "cancelled", wallMs: 900_000 }), row("live", { status: "running", wallMs: 999_000,
        totals: { modelCalls: 1, models: [live.model], byModel: [live], cost: live.cost, tokens: live.tokens } })];
    // wallMs is authoritative even when event timestamps span a different duration.
    rows[1] = { ...rows[1]!, totals: { ...rows[1]!.totals, endedAt: instant(40_000) } };
    expect(aggregate(rows, window).total).toMatchObject({ runs: 6, finished: 4, errors: 2, errorRate: 0.5,
      statuses: { succeeded: 2, failed: 1, interrupted: 1, cancelled: 1, running: 1, queued: 0, paused: 0, waiting: 0 },
      latency: { timed: 3, p50Ms: 4000, p95Ms: 888_000, p99Ms: 888_000, maxMs: 888_000 },
      tokens: { input: 10, output: 2, reasoning: 1, total: 13 }, cost: { usd: 0.01, pricedCalls: 1 } });
    expect(aggregate(rows.slice(-2), window).total).toMatchObject({ finished: 0, errorRate: null, latency: {
      timed: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null } });
  });

  it.each([1, 2, 20, 101])("selects nearest ranks from %i unsorted wall times", (n) => {
    const rows = Array.from({ length: n }, (_, i) => row(String(i), { wallMs: n - i }));
    expect(aggregate(rows, window).total.latency).toEqual({ timed: n, p50Ms: Math.ceil(n * 0.5),
      p95Ms: Math.ceil(n * 0.95), p99Ms: Math.ceil(n * 0.99), maxMs: n });
  });

  it.each([["5m", 300_000], ["hour", hour], ["day", 24 * hour]] as const)("aligns %s buckets to UTC and filters [since, until)", (bucket, width) => {
    const rows = [0, 1, width * 2, width * 2 + 1].map((at) => row(String(at), { at }));
    const result = aggregate(rows, { since: instant(1), until: instant(width * 2 + 1), bucket, by: null });
    expect(result.total.runs).toBe(2);
    expect(result.buckets.map((b) => [b.start, b.total.runs, b.groups, b.groupsCut])).toEqual([
      [instant(0), 1, [], false], [instant(width), 0, [], false], [instant(2 * width), 1, [], false] ]);
  });

  it("groups by entry id (including absent ids) or listed status", () => {
    const rows = [row("a", { entryId: "one" }), row("b", { entryId: "one", status: "failed" }), row("c")];
    for (const [by, expected] of [["entry", { one: 2, "(none)": 1 }], ["status", { succeeded: 2, failed: 1 }]] as const) {
      const groups = aggregate(rows, { ...window, by }).buckets[0]!.groups;
      expect(Object.fromEntries(groups.map((g) => [g.key, g.runs]))).toEqual(expected);
    }
  });

  it("attributes outcomes to each model but only its own tokens and cost; distinguishes missing model cases", () => {
    const main = priced("main", 10, 0.1), unnamed = priced("", 3, 0.2);
    const rows = [row("two", { status: "failed", wallMs: 40, totals: { modelCalls: 2, models: ["main", ""], byModel: [main, unnamed],
      tokens: { input: 13, output: 4, reasoning: 2, total: 19, reportedCalls: 2 }, cost: { usd: 0.3, pricedCalls: 2, unpriced: [] } } }),
      row("no-calls"), { ...row("deleted", { status: "interrupted" }), totals: null }];
    const result = aggregate(rows, { ...window, by: "model" }), bucket = result.buckets[0]!;
    expect(result).toMatchObject({ unreadable: 1, total: { runs: 3, errors: 2 } });
    expect(bucket.groups).toHaveLength(4);
    for (const m of [main, unnamed]) {
      const { input, output, reasoning, total } = m.tokens;
      expect(bucket.groups.find((g) => g.key === (m.model || "(unnamed)"))).toMatchObject({ runs: 1, errors: 1,
        latency: { timed: 1, p50Ms: 40 }, tokens: { input, output, reasoning, total }, cost: { pricedCalls: 1, usd: m.cost.usd } });
    }
    expect(bucket.groups.find((g) => g.key === "(none)")).toMatchObject({ runs: 1, statuses: { succeeded: 1 } });
    expect(bucket.groups.find((g) => g.key === "(unknown)")).toMatchObject({ runs: 1, statuses: { interrupted: 1 }, latency: { timed: 0 } });
    expect(bucket.groups.reduce((sum, g) => sum + Math.round((g.cost.usd ?? 0) * 1e12), 0)).toBe(Math.round(bucket.total.cost.usd! * 1e12));
  });

  it("counts what asked agents used as the run's money and tokens, under their own models, and never as a run", () => {
    const own = priced("main", 10, 0.01), other = priced("helper", 5, 0.02);
    const rows = [row("a", { totals: { modelCalls: 1, models: ["main"], byModel: [own], cost: own.cost, tokens: own.tokens,
      asked: { runs: 1, modelCalls: 1, toolCalls: 0, byModel: [other], tokens: other.tokens, cost: other.cost } } })];
    const { total, buckets } = aggregate(rows, { ...window, by: "model" });
    expect(total).toMatchObject({ runs: 1, tokens: { total: 21 }, cost: { usd: 0.03, pricedCalls: 2 } });
    expect(buckets[0]!.groups.map(({ key, runs, cost }) => [key, runs, cost.usd]).sort()).toEqual([["helper", 1, 0.02], ["main", 1, 0.01]]);
  });

  it("averages numeric and boolean feedback in the run's bucket; skips absent and null scores", () => {
    // More metadata than the aggregate needs: a later feedback write must not move the score to another bucket.
    const later = { key: "quality", score: -4, createdAt: instant(hour) };
    const missing = { key: "missing" } as Score;
    const rows = [row("a", { feedback: [later, { key: "yes", score: true }, missing] }),
      row("b", { feedback: [{ key: "quality", score: true }, { key: "yes", score: false }] }),
      row("c", { at: hour, feedback: [{ key: "quality", score: false }, { key: "null", score: null }] })];
    const result = aggregate(rows, { ...window, until: instant(2 * hour) });
    expect(result.total.feedback).toHaveLength(2);
    expect(result.total.feedback).toEqual(expect.arrayContaining([{ key: "quality", count: 3, mean: -1 }, { key: "yes", count: 2, mean: 0.5 }]));
    expect(result.buckets[0]!.total.feedback).toContainEqual({ key: "quality", count: 2, mean: -1.5 });
    expect(result.buckets[1]!.total.feedback).toEqual([{ key: "quality", count: 1, mean: 0 }]);
  });

  it("keeps the 50 most frequent feedback keys, breaking count ties by ascending key", () => {
    const keys = Array.from({ length: 51 }, (_, i) => `key${String(i).padStart(2, "0")}`);
    const rows = [row("all", { feedback: [...keys].reverse().map((key) => ({ key, score: 1 })) }),
      row("extra", { at: hour, feedback: [{ key: "key50", score: 1 }] })];
    const result = aggregate(rows, { ...window, until: instant(2 * hour) });
    expect(result.total.feedbackKeysCut).toBe(true);
    expect(result.total.feedback.map((f) => f.key).sort()).toEqual([...keys.slice(0, 49), "key50"]);
    expect(result.buckets.map((b) => b.total.feedbackKeysCut)).toEqual([true, false]);
  });

  it("caps groups per bucket without discarding runs from totals or cutting other buckets", () => {
    const rows = Array.from({ length: 101 }, (_, i) => row(String(i), { entryId: `entry-${i}` }));
    rows.push(row("other-bucket", { at: hour, entryId: "later" }));
    const result = aggregate(rows, { ...window, until: instant(2 * hour), by: "entry" });
    expect(result.total.runs).toBe(102);
    expect(result.buckets.map((b) => [b.groupsCut, b.groups.length, b.total.runs])).toEqual([[true, 100, 101], [false, 1, 1]]);
  });

  it("sums priced calls in whole picodollars and merges unpriced counts by both model and reason", () => {
    const rows = [0.1, 0.2].map((usd, i) => row(`priced-${i}`, { totals: { cost: { usd, pricedCalls: 1, unpriced: [] } } }));
    const unpriced = (model: string, reason: "no-price" | "no-usage", calls: number) => ({ model, reason, calls, pricedNow: false });
    const unpricedRows = [[unpriced("a", "no-price", 2), unpriced("a", "no-usage", 1)],
      [unpriced("a", "no-price", 1), unpriced("b", "no-price", 1)]].map((unpriced, i) =>
      row(`unpriced-${i}`, { totals: { cost: { usd: null, pricedCalls: 0, unpriced } } }));
    const cost = aggregate([...rows, ...unpricedRows], window).total.cost;
    expect(cost).toMatchObject({ usd: 0.3, pricedCalls: 2, unpricedCalls: 5 });
    expect(cost.unpriced).toHaveLength(3);
    expect(cost.unpriced).toEqual(expect.arrayContaining([{ model: "a", calls: 3, reason: "no-price" },
      { model: "a", calls: 1, reason: "no-usage" }, { model: "b", calls: 1, reason: "no-price" }]));
    expect(aggregate(unpricedRows, window).total.cost.usd).toBeNull();
  });

  it("sums window cost past 2^53 picodollars without dropping a picodollar", () => {
    // Float picodollars round 16000 + 3e-12 back to 16000; the 3 pico are visible on the binary64 wire.
    const rows = [8000, 8000, 1e-12, 1e-12, 1e-12].map((usd, i) =>
      row(String.fromCharCode(97 + i), { totals: { cost: { usd, pricedCalls: 1, unpriced: [] } } }));
    expect(aggregate(rows, window).total.cost.usd).toBe(16000.000000000004);
  });

  it("groups totals without byModel (an older server) as (none) instead of throwing", () => {
    const { byModel: _omitted, ...older } = row("old").totals;
    const rows = [{ ...row("old"), totals: older }];
    let result: ReturnType<typeof aggregate> | undefined;
    expect(() => { result = aggregate(rows, { ...window, by: "model" }); }).not.toThrow();
    expect(result!.buckets[0]!.groups.map((g) => [g.key, g.runs])).toEqual([["(none)", 1]]);
  });

  it("cuts its own rows to the newest maxRuns, breaking createdAt ties by ascending id", () => {
    const rows = [["d", 5], ["c", 9], ["b", 5], ["a", 1]].map(([id, at]) => row(id as string, { at: at as number, entryId: id as string }));
    const result = aggregate(rows, { ...window, by: "entry" }, { maxRuns: 2 });
    // c is newest; b and d tie at 5 and b wins on id.
    expect(result).toMatchObject({ maxRuns: 2, read: 2, truncated: true, total: { runs: 2 } });
    expect(result.buckets[0]!.groups.map((g) => g.key)).toEqual(["b", "c"]);
    expect(aggregate(rows, window, { maxRuns: 4 })).toMatchObject({ read: 4, truncated: false });
    expect(aggregate(rows.slice(1), window, { maxRuns: 3, truncated: true })).toMatchObject({ read: 3, truncated: true });
  });

  it("keeps the true top feedback keys and groups past the batch discard (over 2x the cut)", () => {
    // 120 feedback keys: key000..key119; the last 50 by name are scored on 2 runs, so they win regardless of arrival order.
    const keys = Array.from({ length: 120 }, (_, i) => `key${String(i).padStart(3, "0")}`), winners = keys.slice(70);
    const scored = [row("x", { feedback: keys.map((key) => ({ key, score: 1 })) }), row("y", { feedback: winners.map((key) => ({ key, score: 1 })) })];
    const slice = aggregate(scored, window).total;
    expect(slice.feedbackKeysCut).toBe(true);
    expect(slice.feedback.map((f) => f.key)).toEqual(winners);
    expect(slice.feedback.every((f) => f.count === 2)).toBe(true);
    // 250 entries: entry-000..entry-249; the 100 from entry-150 on hold 2 runs each.
    const entries = Array.from({ length: 250 }, (_, i) => `entry-${String(i).padStart(3, "0")}`), top = entries.slice(150);
    const rows = [...entries, ...top].map((entryId, i) => row(`r${i}`, { entryId }));
    const bucket = aggregate(rows, { ...window, by: "entry" }).buckets[0]!;
    expect(bucket).toMatchObject({ groupsCut: true, total: { runs: 350 } });
    expect(bucket.groups.map((g) => [g.key, g.runs])).toEqual(top.map((key) => [key, 2]));
  });
});
