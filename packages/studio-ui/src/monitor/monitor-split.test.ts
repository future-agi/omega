// The Monitor's per-key feedback scales, its charts split into one line per group, a group drilled into on its own and
// the words for UTC day buckets on the viewer's clock. Variants are clones of the shared run analytics fixture edited
// here, so these are deterministic fixture checks, not evidence from a live server.
import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { MONITOR_SPLIT_LINES, breakdownRows, drillInto, monitorCharts, sortRows, splitGroups, type MonitorChart } from "./monitor-model.js";

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
const clone = (): Mutable<StudioRunAnalytics> => structuredClone(fixture) as Mutable<StudioRunAnalytics>;
const chartOf = (charts: readonly MonitorChart[], id: MonitorChart["id"]) => charts.find((item) => item.id === id)!;
const values = (item: { readonly points: readonly { readonly value: number | null }[] }) => item.points.map((point) => point.value);
const lines = (item: { readonly lines: readonly { readonly label: string; readonly value: string }[] }) => item.lines.map((line) => `${line.label}: ${line.value}`);

/** The fixture with a third key that rates 1 to 5, so a 0..1 score, a -1..1 score and a rating sit side by side. */
function withRating(): StudioRunAnalytics {
  const data = clone();
  data.buckets[0]!.total.feedback.push({ key: "rating", count: 2, mean: 4 });
  data.buckets[1]!.total.feedback.push({ key: "rating", count: 1, mean: 2 });
  data.total.feedback.push({ key: "rating", count: 3, mean: 10 / 3 });
  return data as StudioRunAnalytics;
}

describe("per-key feedback", () => {
  it("gives each feedback key its own panel and value axis, with its window mean and count", () => {
    const feedback = chartOf(monitorCharts(withRating()), "feedback");
    // The rating has the most scores, so it comes first; a rating and a 0..1 score do not share an axis.
    expect(feedback.panels!.map((panel) => panel.key)).toEqual(["rating", "helpfulness", "sentiment"]);
    const [rating, helpfulness, sentiment] = feedback.panels!;
    expect(rating!.scale).toEqual({ low: 0, high: 4, ticks: [0, 1, 2, 3, 4] });
    expect(helpfulness!.scale).toEqual({ low: 0, high: 1, ticks: [0, 0.25, 0.5, 0.75, 1] });
    expect(sentiment!.scale).toEqual({ low: -1, high: 1, ticks: [-1, 0, 1] });
    expect(rating!.axis).toBe("rating: mean per bucket from 2.00 to 4.00; axis fitted to this key's scores (the server sends no score range)");
    expect(helpfulness!.axis).toBe("helpfulness: mean per bucket from 0.00 to 1.00, on a 0 to 1 axis");
    expect(rating!.mean).toBeCloseTo(10 / 3);
    expect(rating!.count).toBe(3);
    expect(values(rating!.series[0]!)).toEqual([4, 2]);
    expect(rating!.series[0]!.mean).toBeCloseTo(10 / 3);
    expect(values(sentiment!.series[0]!)).toEqual([-1, 0]);
    // The chart's own series are the panels' series, so the hidden table lists every key.
    expect(feedback.series.map((series) => series.label)).toEqual(["rating", "helpfulness", "sentiment"]);
  });

  it("reads out every key at the crosshair's bucket", () => {
    const feedback = chartOf(monitorCharts(withRating()), "feedback");
    expect(lines(feedback.readout![0]!)).toEqual([
      "rating: mean 4.00 over 2 scores", "helpfulness: mean 1.00 over 1 score", "sentiment: mean -1.00 over 1 score"
    ]);
  });

  it("draws at most six key panels and says how many keys are left to the table", () => {
    const data = clone();
    const keys = Array.from({ length: 8 }, (_, at) => `key-${String(at + 1)}`);
    data.total.feedback = keys.map((key, at) => ({ key, count: 20 - at, mean: 0.5 }));
    for (const bucket of data.buckets) bucket.total.feedback = keys.map((key) => ({ key, count: 1, mean: 0.5 }));
    const feedback = chartOf(monitorCharts(data as StudioRunAnalytics), "feedback");
    expect(feedback.panels!.map((panel) => panel.key)).toEqual(keys.slice(0, 6));
    expect(feedback.note).toContain("6 of 8 keys are drawn, those with the most scores; the table lists every key.");
  });
});

describe("splitGroups", () => {
  it("lists the groups with the most runs first, each with a fixed colour, and counts the rest", () => {
    const { groups, more } = splitGroups(fixture, "entry");
    expect(groups.map(({ key, runs, errors }) => [key, runs, errors])).toEqual([["review", 1, 1], ["triage", 1, 0]]);
    expect(new Set(groups.map(({ colour }) => colour)).size).toBe(2);
    expect(more).toBe(0);
    const many = clone();
    many.buckets[0]!.groups = Array.from({ length: 8 }, (_, at) => ({ ...structuredClone(many.buckets[0]!.groups[0]!), key: `agent-${String(at)}`, runs: at + 1 }));
    const cut = splitGroups(many as StudioRunAnalytics, "entry");
    expect(cut.groups).toHaveLength(MONITOR_SPLIT_LINES);
    expect(cut.groups[0]!.key).toBe("agent-7");
    expect(cut.more).toBe(9 - MONITOR_SPLIT_LINES);
  });

  it("names the server's placeholder keys in words", () => {
    const data = clone();
    data.buckets[0]!.groups[0]!.key = "(none)";
    expect(splitGroups(data as StudioRunAnalytics, "entry").groups.map((group) => group.label)).toContain("No entry");
  });
});

describe("split charts", () => {
  const split = { by: "entry" as const, keys: ["review", "triage"] };

  it("draws one line per group on each chart, keeping each group's colour", () => {
    const charts = monitorCharts(fixture, undefined, split);
    const runs = chartOf(charts, "runs");
    expect(runs.series.map((series) => series.label)).toEqual(["review", "triage"]);
    expect(runs.series.map((series) => series.colour)).toEqual(splitGroups(fixture, "entry").groups.map(({ colour }) => colour));
    // A group with no runs in a bucket the server did not cut ran nothing there.
    expect(values(runs.series[0]!)).toEqual([0, 1]);
    expect(values(runs.series[1]!)).toEqual([1, 0]);
    expect(values(chartOf(charts, "errors").series[0]!)).toEqual([null, 100]);
    expect(chartOf(charts, "latency").title).toBe("Latency p95");
    expect(chartOf(charts, "latency").series.map((series) => series.label)).toEqual(["review", "triage"]);
    expect(chartOf(charts, "tokens").title).toBe("Tokens (input + output)");
    expect(chartOf(charts, "tokens").series).toHaveLength(2);
    const feedback = chartOf(charts, "feedback");
    expect(feedback.panels![0]!.series.map((series) => series.label)).toEqual(["review", "triage"]);
    expect(values(feedback.panels![0]!.series[1]!)).toEqual([1, null]);
    // Hidden groups are not asked for, and the remaining one keeps its colour.
    const one = chartOf(monitorCharts(fixture, undefined, { by: "entry", keys: ["triage"], colours: [1] }), "runs");
    expect(one.series.map((series) => [series.label, series.colour])).toEqual([["triage", 1]]);
  });

  it("reads out each group at the crosshair's bucket, and says nothing is known where the server cut the groups", () => {
    const runs = chartOf(monitorCharts(fixture, undefined, split), "runs");
    expect(lines(runs.readout![0]!)).toEqual(["review: 0 runs", "triage: 1 run"]);
    const cut = clone();
    cut.buckets[0]!.groupsCut = true;
    const cutRuns = chartOf(monitorCharts(cut as StudioRunAnalytics, undefined, split), "runs");
    expect(values(cutRuns.series[0]!)).toEqual([null, 1]);
    expect(lines(cutRuns.readout![0]!)).toEqual(["review: not among the groups the server kept", "triage: 1 run"]);
  });

  it("sums up each chart by group in its summary", () => {
    expect(chartOf(monitorCharts(fixture, undefined, split), "runs").summary).toBe("Runs by entry from May 1 to May 3 UTC: review 1, triage 1.");
  });
});

describe("drillInto", () => {
  it("makes one group the whole sheet: its buckets, its totals and its feedback", () => {
    const { data, missingBuckets } = drillInto(fixture, "triage");
    expect(missingBuckets).toBe(0);
    expect(data.buckets.map((bucket) => bucket.total.runs)).toEqual([1, 0]);
    expect(data.total.runs).toBe(1);
    expect(data.total.errors).toBe(0);
    expect(data.total.errorRate).toBe(0);
    expect(data.total.feedback).toEqual([{ key: "helpfulness", count: 1, mean: 1 }, { key: "sentiment", count: 1, mean: -1 }]);
    expect(data.total.cost.usd).toBe(fixture.buckets[0]!.groups[0]!.cost.usd);
    // Percentiles do not merge across buckets: the window keeps only its slowest run.
    expect(data.total.latency.p50Ms).toBeNull();
    expect(data.total.latency.maxMs).toBe(fixture.buckets[0]!.groups[0]!.latency.maxMs);
    expect(data.buckets[0]!.groups.map((group) => group.key)).toEqual(["triage"]);
    expect(data.buckets[1]!.groups).toEqual([]);
    expect(data.window).toEqual(fixture.window);
  });

  it("counts the buckets where the server cut the groups and this one was not kept", () => {
    const cut = clone();
    cut.buckets[1]!.groupsCut = true;
    expect(drillInto(cut as StudioRunAnalytics, "triage").missingBuckets).toBe(1);
    expect(drillInto(cut as StudioRunAnalytics, "review").missingBuckets).toBe(0);
  });

  it("words the latency summary from the slowest run when the window has no percentiles", () => {
    const latency = chartOf(monitorCharts(drillInto(fixture, "triage").data), "latency");
    expect(latency.summary).toMatch(/percentiles per bucket in the chart; slowest run 1\.2 s\.$/);
  });
});

describe("choosing which groups to draw and ordering the table", () => {
  it("selects the leaders by errors or by runs according to the line choice", () => {
    const data = clone();
    const base = data.buckets[0]!.groups[0]!;
    data.buckets[0]!.groups = Array.from({ length: 7 }, (_, at) => ({ ...structuredClone(base), key: `agent-${String(at)}`, runs: 11 - at, errors: at === 6 ? 3 : 0 }));
    expect(splitGroups(data as StudioRunAnalytics, "entry", "runs").groups.map((group) => group.key)).not.toContain("agent-6");
    const byErrors = splitGroups(data as StudioRunAnalytics, "entry", "errors").groups;
    expect(byErrors[0]!.key).toBe("agent-6");
    expect(new Set(byErrors.map((group) => group.colour)).size).toBe(byErrors.length);
  });

  it("ranks groups with at least five runs first for Top 5 by errors, then fills any open spots", () => {
    const bucket = fixture.buckets[0]!;
    const groups = ([
      ["one-run", 1, 1], ["four-runs", 4, 3], ["refunds", 17, 0], ["summarize", 19, 2],
      ["triage", 17, 0], ["search", 8, 0], ["review", 5, 0]
    ] as const).map(([key, runs, errors]) => ({ ...bucket.groups[0]!, key, runs, finished: runs, errors }));
    const byErrors = (chosen: typeof groups) => splitGroups({ ...fixture, buckets: [{ ...bucket, groups: chosen }] }, "entry", "errors")
      .groups.map(({ key }) => key);
    expect(byErrors(groups)).toEqual(["summarize", "refunds", "triage", "search", "review"]);
    expect(byErrors(groups.filter(({ key }) => key !== "review"))).toEqual(["summarize", "refunds", "triage", "search", "four-runs"]);
  });

  it("sorts the table's rows by a column, most first, or by name from A", () => {
    const rows = breakdownRows(fixture);
    expect(sortRows(rows, { column: "errors", descending: true }).map((row) => row.key)).toEqual(["review", "triage"]);
    expect(sortRows(rows, { column: "errors", descending: false }).map((row) => row.key)).toEqual(["triage", "review"]);
    expect(sortRows(rows, { column: "name", descending: false }).map((row) => row.key)).toEqual(["review", "triage"]);
    expect(sortRows(rows, { column: "name", descending: true }).map((row) => row.key)).toEqual(["triage", "review"]);
    // A row with no figure (no error rate, no cost) goes last whichever way.
    expect(sortRows(rows, { column: "cost", descending: true }).map((row) => row.key)).toEqual(["triage", "review"]);
    expect(sortRows(rows, { column: "cost", descending: false }).map((row) => row.key)).toEqual(["triage", "review"]);
  });
});
