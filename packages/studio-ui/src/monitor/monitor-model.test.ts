// The Monitor's numbers: the shared run analytics fixture turned into the six charts, the breakdown rows, the notices
// and the formatted figures the sheet shows. Variants (empty, cut, truncated, …) are clones of the fixture edited here,
// so these are deterministic fixture checks, not evidence from a live server.
import { readFileSync } from "node:fs";
import { STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS } from "@omega/studio-protocol/client";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import {
  MONITOR_PRECISION_NOTE, MONITOR_RANGES, breakdownRows, defaultMonitorQuery, formatCount, formatMs, formatRate, formatUsd,
  monitorCharts, monitorGroupLabel, monitorNotices, type MonitorChart
} from "./monitor-model.js";

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
const clone = (): Mutable<StudioRunAnalytics> => structuredClone(fixture) as Mutable<StudioRunAnalytics>;
const chart = (data: StudioRunAnalytics, id: MonitorChart["id"]): MonitorChart => {
  const found = monitorCharts(data).find((item) => item.id === id);
  if (found === undefined) throw new Error(`no ${id} chart`);
  return found;
};
const values = (item: MonitorChart, series = 0) => item.series[series]!.points.map((point) => point.value);

describe("monitorCharts", () => {
  it("gives the six charts in order, with titles and unit words", () => {
    const charts = monitorCharts(fixture);
    expect(charts.map((item) => item.id)).toEqual(["runs", "errors", "latency", "tokens", "cost", "feedback"]);
    expect(charts.map((item) => item.title)).toEqual(["Runs", "Error rate", "Latency", "Tokens", "Cost", "Feedback"]);
    // The fixture’s latency axis runs from 0 s to 1.5 s.
    expect(charts.map((item) => item.unit)).toEqual(["runs", "%", "s", "tokens", "USD", "mean score"]);
    const empty = clone(); empty.buckets = [];
    expect(monitorCharts(empty).map((item) => item.id)).toEqual(["runs", "errors", "latency", "tokens", "cost", "feedback"]);
  });

  it("gives one point per bucket with the bucket's start and end", () => {
    const runs = chart(fixture, "runs");
    expect(runs.series).toHaveLength(1);
    expect(runs.series[0]!.points).toEqual([
      { start: "2026-05-01T00:00:00.000Z", end: "2026-05-02T00:00:00.000Z", value: 1, partial: false },
      { start: "2026-05-02T00:00:00.000Z", end: "2026-05-03T00:00:00.000Z", value: 1, partial: false }
    ]);
    expect(runs.format(1234)).toBe("1,234");
  });

  it("shows error rate as a percent from 0 to 100, and a bucket with no finished runs as a gap", () => {
    const errors = chart(fixture, "errors");
    expect(errors.series).toHaveLength(1);
    expect(values(errors)).toEqual([0, 100]);
    expect(errors.format(50)).toBe("50%");
    expect(errors.format(12.34)).toBe("12.3%");
    const gap = clone();
    gap.buckets[0]!.total.errorRate = null; gap.buckets[0]!.total.finished = 0;
    expect(values(chart(gap, "errors"))).toEqual([null, 100]);
  });

  it("draws latency as p50, p95 and p99 series in milliseconds", () => {
    const latency = chart(fixture, "latency");
    expect(latency.series.map((series) => series.id)).toEqual(["p50", "p95", "p99"]);
    expect(latency.series.map((series) => series.label)).toEqual(["p50", "p95", "p99"]);
    expect(values(latency, 0)).toEqual([1200, 420]);
    expect(values(latency, 1)).toEqual([1200, 420]);
    expect(values(latency, 2)).toEqual([1200, 420]);
    expect(latency.format(1200)).toBe("1.2 s");
    const untimed = clone();
    untimed.buckets[1]!.total.latency = { timed: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
    expect(values(chart(untimed, "latency"), 1)).toEqual([1200, null]);
  });

  it("uses milliseconds below a second and seconds for a longer latency axis", () => {
    const latencyAt = (ms: number | null) => {
      const data = clone();
      for (const bucket of data.buckets) bucket.total.latency = { timed: ms === null ? 0 : 1, p50Ms: ms, p95Ms: ms, p99Ms: ms, maxMs: ms };
      return chart(data, "latency");
    };
    expect(latencyAt(420).unit).toBe("ms");
    expect(latencyAt(800).unit).toBe("ms");
    // 900 ms tops the axis at 1,000 ms, which reads "1 s".
    expect(latencyAt(900).unit).toBe("s");
    expect(latencyAt(1200).unit).toBe("s");
    expect(latencyAt(null).unit).toBe("ms");
  });

  it("draws input and output tokens", () => {
    const tokens = chart(fixture, "tokens");
    expect(tokens.series.map((series) => series.id)).toEqual(["input", "output"]);
    expect(values(tokens, 0)).toEqual([140, 80]);
    expect(values(tokens, 1)).toEqual([28, 15]);
  });

  it("draws priced cost with an exact full-precision figure, and says how many calls were not priced", () => {
    const cost = chart(fixture, "cost");
    expect(cost.series).toHaveLength(1);
    expect(values(cost)).toEqual([0.0006, null]);
    // A sub-cent axis keeps up to 3 significant digits, so its ticks do not all read "<$0.01".
    expect(cost.format(0.0006)).toBe("$0.0006");
    expect(cost.format(0.0006000000000000001)).toBe("$0.0006");
    expect(cost.format(0.00012345)).toBe("$0.000123");
    expect(cost.format(0)).toBe("$0.00");
    expect(cost.format(0.12)).toBe("$0.12");
    // A tick between cents keeps the digits that tell it apart from its neighbours.
    expect(cost.format(0.015)).toBe("$0.015");
    expect(cost.format(0.005)).toBe("$0.005");
    expect(cost.format(0.0125)).toBe("$0.0125");
    expect(cost.format(2)).toBe("$2.00");
    expect(cost.format(1.25)).toBe("$1.25");
    expect(cost.exact?.(0.0006)).toBe("$0.0006");
    expect(cost.exact?.(0.123456789)).toBe("$0.123456789");
    expect(cost.note).toBe("1 call unpriced (local-example: no price)");
    const priced = clone();
    priced.total.cost.unpricedCalls = 0; priced.total.cost.unpriced = [];
    expect(chart(priced, "cost").note).toBeUndefined();
    expect(chart(fixture, "runs").exact).toBeUndefined();
  });

  it("draws one feedback series per key with each bucket's mean, and notes when keys were cut", () => {
    const feedback = chart(fixture, "feedback");
    expect(feedback.series.map((series) => series.id)).toEqual(["helpfulness", "sentiment"]);
    expect(feedback.series.map((series) => series.label)).toEqual(["helpfulness", "sentiment"]);
    expect(values(feedback, 0)).toEqual([1, 0]);
    expect(values(feedback, 1)).toEqual([-1, 0]);
    expect(feedback.format(0.5)).toBe("0.50");
    // The server counts a yes/no score as 1 or 0 in the mean.
    expect(feedback.note).toBe("A yes/no score counts as 1 or 0 in the mean.");
    const missing = clone();
    missing.buckets[1]!.total.feedback = [missing.buckets[1]!.total.feedback[0]!];
    expect(values(chart(missing, "feedback"), 1)).toEqual([-1, null]);
    const cut = clone(); cut.total.feedbackKeysCut = true;
    expect(chart(cut, "feedback").note).toBe(`A yes/no score counts as 1 or 0 in the mean. ` +
      `Feedback shows the ${String(STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS)} keys with the most scores; some keys are not shown.`);
    const none = clone(); none.total.feedback = [];
    expect(chart(none, "feedback").note).toBeUndefined();
  });

  it("summarises every chart in one plain sentence with its unit", () => {
    const charts = monitorCharts(fixture);
    for (const item of charts) {
      expect(item.summary).toMatch(/^[A-Z0-9$].*\.$/);
      expect(item.summary.slice(0, -1)).not.toMatch(/[.!?]\s/);
    }
    const summary = (id: MonitorChart["id"]) => charts.find((item) => item.id === id)!.summary;
    expect(summary("runs")).toMatch(/^2 runs from .+ to .+; peak 1 per day\.$/);
    expect(summary("errors")).toContain("50%");
    expect(summary("errors")).toContain("1 of 2 finished runs");
    expect(summary("latency")).toContain("p50 420 ms");
    expect(summary("latency")).toContain("p95 1.2 s");
    expect(summary("tokens")).toContain("220 input and 43 output tokens");
    expect(summary("cost")).toContain("less than $0.01");
    expect(summary("cost")).toContain("1 unpriced call");
    expect(summary("feedback")).toContain("helpfulness mean 0.50 over 2 scores");
    const empty = clone(); empty.total.runs = 0; empty.buckets = [];
    expect(chart(empty, "runs").summary).toMatch(/^No runs from .+ to .+\.$/);
  });
});

describe("breakdownRows", () => {
  it("gives one row per group key with the fixture's figures", () => {
    const rows = breakdownRows(fixture);
    expect(rows.map((row) => row.key)).toEqual(["review", "triage"]);
    expect(rows[1]).toEqual({
      key: "triage", runs: 1, errors: 0, finished: 1, errorRate: 0, maxMs: 1200, tokensIn: 140, tokensOut: 28,
      costUsd: 0.0006, unpricedCalls: 0, feedback: [{ key: "helpfulness", count: 1, mean: 1 }, { key: "sentiment", count: 1, mean: -1 }]
    });
    expect(rows[0]).toMatchObject({ key: "review", errorRate: 1, costUsd: null, unpricedCalls: 1, maxMs: 420 });
  });

  it("sums a key across buckets, weights feedback means by count and keeps the largest max latency", () => {
    const data = clone();
    const second = structuredClone(data.buckets[0]!.groups[0]!);
    second.runs = 3; second.finished = 2; second.errors = 1; second.errorRate = 0.5;
    second.latency = { timed: 2, p50Ms: 100, p95Ms: 2000, p99Ms: 2500, maxMs: 2500 };
    second.tokens = { input: 10, output: 5, reasoning: 0, total: 15 };
    second.cost = { usd: 0.0004, pricedCalls: 1, unpricedCalls: 2, unpriced: [{ model: "m", calls: 2, reason: "no-usage" }] };
    second.feedback = [{ key: "helpfulness", count: 3, mean: 0 }, { key: "tone", count: 1, mean: 2 }];
    data.buckets[1]!.groups.push(second);
    const rows = breakdownRows(data);
    expect(rows.map((row) => row.key)).toEqual(["triage", "review"]);
    const triage = rows[0]!;
    expect(triage).toMatchObject({ runs: 4, finished: 3, errors: 1, tokensIn: 150, tokensOut: 33, unpricedCalls: 2, maxMs: 2500 });
    expect(triage.errorRate).toBeCloseTo(1 / 3);
    expect(triage.costUsd).toBe(0.001);
    expect(triage.feedback).toEqual([
      { key: "helpfulness", count: 4, mean: 0.25 }, { key: "sentiment", count: 1, mean: -1 }, { key: "tone", count: 1, mean: 2 }
    ]);
  });

  it("sums a key's cost exactly, in whole picodollars as the server does, not as floating-point dollars", () => {
    const data = clone();
    data.buckets[0]!.groups[0]!.cost = { usd: 0.1, pricedCalls: 1, unpricedCalls: 0, unpriced: [] };
    const second = structuredClone(data.buckets[0]!.groups[0]!);
    second.cost = { usd: 0.2, pricedCalls: 1, unpricedCalls: 0, unpriced: [] };
    data.buckets[1]!.groups.push(second);
    const row = breakdownRows(data).find((item) => item.key === second.key)!;
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(row.costUsd).toBe(0.3);
    expect(formatUsd(row.costUsd).exact).toBe("$0.3");
  });

  it("sorts by runs, then key, and gives no error rate without finished runs", () => {
    const data = clone();
    const other = structuredClone(data.buckets[1]!.groups[0]!);
    other.key = "alpha"; other.finished = 0; other.errors = 0; other.errorRate = null;
    other.latency = { timed: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
    data.buckets[1]!.groups.push(other);
    const rows = breakdownRows(data);
    expect(rows.map((row) => row.key)).toEqual(["alpha", "review", "triage"]);
    expect(rows[0]).toMatchObject({ errorRate: null, maxMs: null });
    const none = clone(); none.buckets = [];
    expect(breakdownRows(none)).toEqual([]);
  });
});

describe("monitorGroupLabel", () => {
  it("names the server's placeholder keys in words for their grouping and leaves every other key as sent", () => {
    expect(monitorGroupLabel("(unknown)", "model")).toBe("Totals not readable");
    expect(monitorGroupLabel("(none)", "model")).toBe("No model recorded");
    expect(monitorGroupLabel("(unnamed)", "model")).toBe("Unnamed model");
    expect(monitorGroupLabel("(none)", "entry")).toBe("No entry");
    expect(monitorGroupLabel("", "entry")).toBe("No entry");
    expect(monitorGroupLabel("(unknown)", "entry")).toBe("(unknown)");
    expect(monitorGroupLabel("(none)", "status")).toBe("(none)");
    expect(monitorGroupLabel("triage", "entry")).toBe("triage");
    expect(monitorGroupLabel("small-model", "model")).toBe("small-model");
  });
});

describe("monitorNotices", () => {
  it("reports the fixture's unpriced call and nothing else", () => {
    expect(monitorNotices(fixture)).toEqual({
      empty: false, unpricedCalls: 1, unpriced: [{ model: "local-example", calls: 1, reason: "no-price" }],
      groupsCutBuckets: 0, truncated: null, unreadable: 0, feedbackKeysCut: false
    });
  });

  it("flags an empty window, cut groups, a truncated read, unreadable runs and cut feedback keys", () => {
    const empty = clone(); empty.total.runs = 0; empty.buckets = [];
    expect(monitorNotices(empty).empty).toBe(true);
    const cut = clone(); cut.buckets[0]!.groupsCut = true; cut.buckets[1]!.groupsCut = true;
    expect(monitorNotices(cut).groupsCutBuckets).toBe(2);
    const truncated = clone(); truncated.truncated = true; truncated.read = 5000;
    expect(monitorNotices(truncated).truncated).toEqual({ read: 5000, maxRuns: 5000 });
    const unreadable = clone(); unreadable.unreadable = 3;
    expect(monitorNotices(unreadable).unreadable).toBe(3);
    const keys = clone(); keys.buckets[1]!.total.feedbackKeysCut = true;
    expect(monitorNotices(keys).feedbackKeysCut).toBe(true);
    const priced = clone(); priced.total.cost.unpricedCalls = 0; priced.total.cost.unpriced = [];
    expect(monitorNotices(priced)).toMatchObject({ unpricedCalls: 0, unpriced: [] });
  });
});

describe("formatting", () => {
  it("formatUsd shows two decimals, a floor for tiny amounts and the exact figure unrounded", () => {
    expect(formatUsd(0.12)).toEqual({ shown: "$0.12", exact: "$0.12" });
    expect(formatUsd(0.0006)).toEqual({ shown: "<$0.01", exact: "$0.0006" });
    expect(formatUsd(0.004999)).toEqual({ shown: "<$0.01", exact: "$0.004999" });
    expect(formatUsd(0.005).shown).toBe("$0.01");
    expect(formatUsd(0)).toEqual({ shown: "$0.00", exact: "$0" });
    expect(formatUsd(0.1 + 0.2)).toEqual({ shown: "$0.30", exact: "$0.30000000000000004" });
    expect(formatUsd(1234.5)).toEqual({ shown: "$1,234.50", exact: "$1,234.5" });
    expect(formatUsd(1e-7)).toEqual({ shown: "<$0.01", exact: "$0.0000001" });
    expect(formatUsd(null)).toEqual({ shown: "—", exact: "—" });
  });

  it("formatMs reads as milliseconds, seconds or minutes", () => {
    expect(formatMs(420)).toBe("420 ms");
    expect(formatMs(0)).toBe("0 ms");
    expect(formatMs(1200)).toBe("1.2 s");
    expect(formatMs(1000)).toBe("1 s");
    expect(formatMs(999.7)).toBe("1 s");
    expect(formatMs(42_000)).toBe("42 s");
    expect(formatMs(123_000)).toBe("2 min 3 s");
    expect(formatMs(120_000)).toBe("2 min");
    expect(formatMs(59_990)).toBe("1 min");
    expect(formatMs(3_900_000)).toBe("1 h 5 min");
    expect(formatMs(null)).toBe("—");
  });

  it("formatRate and formatCount", () => {
    expect(formatRate(0.5)).toBe("50%");
    expect(formatRate(0.123)).toBe("12.3%");
    expect(formatRate(0)).toBe("0%");
    expect(formatRate(1)).toBe("100%");
    expect(formatRate(null)).toBe("—");
    expect(formatCount(1234)).toBe("1,234");
    expect(formatCount(0)).toBe("0");
  });

  it("states how cost is estimated", () => {
    // The server sums each slice's cost in whole picodollars and converts to dollars once.
    expect(MONITOR_PRECISION_NOTE).toBe("Cost is an estimate in US dollars from priced calls, summed exactly by the server; " +
      "shown to 2 decimals, with the exact figure under the Cost total and in the data tables.");
    expect(MONITOR_PRECISION_NOTE).not.toContain("hover");
  });
});

describe("queries", () => {
  it("defaults to the last 7 days by day and entry, ending at the next midnight", () => {
    expect(defaultMonitorQuery(new Date("2026-05-03T10:20:30.000Z"), "UTC")).toEqual({
      since: "2026-04-27T00:00:00.000Z", until: "2026-05-04T00:00:00.000Z", bucket: "day", by: "entry", zone: "UTC"
    });
    expect(defaultMonitorQuery(new Date("2026-05-03T00:00:00.000Z"), "UTC").until).toBe("2026-05-04T00:00:00.000Z");
  });

  it("offers 24 hours by hour, 7 or 30 days by day", () => {
    expect(MONITOR_RANGES.map((range) => [range.id, range.ms, range.bucket])).toEqual([
      ["24h", 86_400_000, "hour"], ["7d", 7 * 86_400_000, "day"], ["30d", 30 * 86_400_000, "day"]
    ]);
    for (const range of MONITOR_RANGES) expect(range.label.length).toBeGreaterThan(0);
  });
});

describe("read-outs, the feedback scale and partial buckets", () => {
  const readout = (data: StudioRunAnalytics, id: MonitorChart["id"], at: number, now?: Date) =>
    (now === undefined ? monitorCharts(data) : monitorCharts(data, now)).find((item) => item.id === id)!.readout![at]!;
  const line = (item: { readonly lines: readonly { readonly label: string; readonly value: string }[] }) =>
    item.lines.map((entry) => `${entry.label}: ${entry.value}`);

  it("gives every chart one read-out per bucket, naming each series' value with its unit", () => {
    for (const item of monitorCharts(fixture)) expect(item.readout).toHaveLength(fixture.buckets.length);
    const first = readout(fixture, "runs", 0);
    expect(first).toMatchObject({ start: fixture.buckets[0]!.start, end: fixture.buckets[0]!.end, partial: false, empty: false });
    expect(line(first)).toEqual(["Runs: 1 run"]);
    expect(line(readout(fixture, "errors", 0))).toEqual(["Error rate: 0% (0 of 1 finished run)"]);
    expect(line(readout(fixture, "latency", 0))[0]).toMatch(/^p50: \d/);
    expect(line(readout(fixture, "tokens", 0))).toHaveLength(2);
    expect(line(readout(fixture, "tokens", 0))[0]).toMatch(/^Input: [\d,]+ tokens$/);
    expect(line(readout(fixture, "cost", 0))).toEqual(["Priced cost: $0.0006"]);
    expect(line(readout(fixture, "cost", 1))).toEqual(["Priced cost: no priced calls"]);
  });

  it("says no runs for a bucket with none, in every chart", () => {
    const data = clone();
    const slice = data.buckets[1]!.total;
    slice.runs = 0; slice.finished = 0; slice.errors = 0; slice.errorRate = null; slice.feedback = [];
    slice.latency = { ...slice.latency, timed: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
    slice.tokens = { ...slice.tokens, input: 0, output: 0, total: 0 };
    slice.cost = { ...slice.cost, usd: null, unpricedCalls: 0, unpriced: [] };
    for (const item of monitorCharts(data as StudioRunAnalytics)) {
      expect(item.readout![1]!.empty, item.id).toBe(true);
      expect(line(item.readout![1]!), item.id).toEqual([`${item.title}: no runs`]);
    }
  });

  it("gives the feedback chart a stated scale, each key's window mean, and the mean and count per bucket in its read-out", () => {
    const feedback = chart(fixture, "feedback");
    // Each key has its own axis: helpfulness scores from 0 to 1 sit on a fixed 0 to 1 axis; sentiment scores below
    // zero, so its axis spans its own range and says so.
    expect(feedback.scale).toBeUndefined();
    expect(feedback.panels!.map((panel) => panel.scale)).toEqual([{ low: 0, high: 1, ticks: [0, 0.25, 0.5, 0.75, 1] }, { low: -1, high: 1, ticks: [-1, 0, 1] }]);
    expect(feedback.panels![1]!.axis).toBe("sentiment: mean per bucket from -1.00 to 0.00; axis fitted to this key's scores (the server sends no score range)");
    expect(feedback.series.map((series) => series.mean)).toEqual([0.5, -0.5]);
    expect(feedback.series.map((series) => series.detail)).toEqual(["window mean 0.50 over 2 scores", "window mean -0.50 over 2 scores"]);
    expect(line(readout(fixture, "feedback", 0))).toEqual(["helpfulness: mean 1.00 over 1 score", "sentiment: mean -1.00 over 1 score"]);
    // Scores from 0 to 1 sit on a fixed 0 to 1 axis.
    const data = clone();
    for (const bucket of data.buckets) for (const item of bucket.total.feedback) item.mean = 0.4;
    for (const item of data.total.feedback) item.mean = 0.4;
    const unit = chart(data as StudioRunAnalytics, "feedback");
    expect(unit.panels![1]!.scale).toEqual({ low: 0, high: 1, ticks: [0, 0.25, 0.5, 0.75, 1] });
    expect(unit.panels![1]!.axis).toBe("sentiment: mean per bucket from 0.40 to 0.40, on a 0 to 1 axis");
  });

  it("marks a bucket still in progress, or cut by the window's edge, as partial", () => {
    const data = clone();
    // The read asked from noon on the first day, and the clock is inside the last day.
    data.window.since = "2026-05-01T12:00:00.000Z";
    const now = new Date("2026-05-02T09:30:00.000Z");
    const runs = monitorCharts(data as StudioRunAnalytics, now).find((item) => item.id === "runs")!;
    expect(runs.series[0]!.points.map((point) => point.partial)).toEqual([true, true]);
    expect(readout(data as StudioRunAnalytics, "runs", 0, now).partial).toBe(true);
    // The read-out says why: cut by the window's start, or counted up to the clock.
    expect(readout(data as StudioRunAnalytics, "runs", 0, now).partialWords).toBe("partial: counted from May 1, 12:00 UTC");
    expect(readout(data as StudioRunAnalytics, "runs", 1, now).partialWords).toBe("partial: counted up to May 2, 09:30 UTC");
    expect(readout(fixture, "runs", 0).partialWords).toBeUndefined();
    expect(monitorCharts(fixture, new Date("2026-06-01T00:00:00.000Z"))[0]!.series[0]!.points.map((point) => point.partial)).toEqual([false, false]);
    const late = monitorCharts(fixture, new Date("2026-05-02T09:30:00.000Z"))[0]!;
    expect(late.series[0]!.points.map((point) => point.partial)).toEqual([false, true]);
    expect(late.partialNote).toBe("Data runs to May 2, 09:30 UTC; the current day is partial.");
  });
});

