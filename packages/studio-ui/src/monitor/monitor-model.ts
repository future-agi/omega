// What the Monitor shows, worked out from one run analytics answer: the six charts (runs, error rate, latency, tokens,
// cost, feedback) with their unit words and a one-sentence summary each for screen readers, the breakdown rows per group,
// the notices that say what the figures leave out, and the formatting of money, durations, rates and counts. Pure
// functions only, so the sheet, the charts and the table read the same numbers and tests can check them without a page.
import {
  STUDIO_PICO_PER_USD, STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS, studioCostPico, type StudioRunAnalytics, type StudioRunAnalyticsSlice
} from "@omega/studio-protocol/client";

import { countedWords, partialWords, windowWords, type MonitorBucket, type MonitorBy } from "./monitor-time.js";

export { MONITOR_RANGES, bucketLocalWords, bucketReaderWords, bucketTickWords, bucketUtcWords, defaultMonitorQuery,
  monitorPresetQuery, utcDayNote, windowSpanWords } from "./monitor-time.js";
export type { MonitorBucket, MonitorBy, MonitorQuery } from "./monitor-time.js";

/** A bucket's value; `partial` when the bucket is still in progress or the window cuts it, so it holds only part of its time. */
export interface MonitorPoint { readonly start: string; readonly end: string; readonly value: number | null; readonly partial?: boolean }
/**
 * `mean` and `detail` are a series' figure over the whole window (feedback: each key's mean), drawn as a reference line.
 * `colour` is a group's slot in the group palette; `fixedColour` is a metric's slot in the non-split palette.
 */
export interface MonitorSeries {
  readonly id: string; readonly label: string; readonly points: readonly MonitorPoint[]; readonly mean?: number; readonly detail?: string;
  readonly colour?: number; readonly fixedColour?: number;
}
/** One feedback key's own plot: its series (the key, or one per group when split), its own value axis and the words for it. */
export interface MonitorPanel {
  readonly key: string; readonly series: readonly MonitorSeries[]; readonly scale: ChartScale; readonly axis: string;
  /** The key's mean and score count over the whole window. */
  readonly mean: number; readonly count: number;
}
/** Selected groups set the scale; hidden groups do not draw a line or appear in the read-out. */
export interface MonitorSplit {
  readonly by: MonitorBy;
  readonly keys: readonly string[];
  readonly colours?: readonly number[];
  readonly hidden?: ReadonlySet<string>;
}
/** What the crosshair reads out at one bucket: one line per series (or "no runs"), in words with units. */
export interface MonitorReadout {
  readonly start: string; readonly end: string; readonly partial: boolean; readonly empty: boolean;
  /** Why a partial bucket holds only part of its time: "partial: counted from May 1, 12:00 UTC". */
  readonly partialWords?: string;
  readonly lines: readonly { readonly label: string; readonly value: string; readonly panelKey?: string }[];
  readonly note?: string;
}
export const MONITOR_LATENCY_PERCENTILES = ["p50", "p95", "p99"] as const;
export type MonitorLatencyPercentile = typeof MONITOR_LATENCY_PERCENTILES[number];
export interface MonitorChart {
  readonly id: "runs" | "errors" | "latency" | "tokens" | "cost" | "feedback";
  readonly title: string;
  readonly unit: string;
  readonly series: readonly MonitorSeries[];
  readonly format: (value: number) => string;
  readonly formatAxis?: (value: number) => string;
  readonly exact?: (value: number) => string;
  readonly split?: boolean;
  readonly latencyPercentile?: MonitorLatencyPercentile;
  readonly zone?: string | undefined;
  readonly bucket?: MonitorBucket;
  readonly summary: string;
  readonly note?: string;
  /** One per bucket, in bucket order. */
  readonly readout?: readonly MonitorReadout[];
  /** A fixed value axis (feedback), in place of one fitted to the data, and the words that state it. */
  readonly scale?: ChartScale;
  readonly axis?: string;
  /** Feedback: one plot per key, each on its own axis. */
  readonly panels?: readonly MonitorPanel[];
  /** Which bucket is partial and why it can read low. */
  readonly partialNote?: string;
}

// The server sums each slice's cost in whole picodollars and converts to dollars once, so its figures carry no float drift.
export const MONITOR_PRECISION_NOTE =
  "Cost is an estimate in US dollars from priced calls, summed exactly by the server; " +
  "shown to 2 decimals, with the exact figure under the Cost total and in the data tables.";

/**
 * A group key as a reader names it. The server puts runs with no entry under "(none)"; by model, "(none)" is a run
 * whose totals list no model, "(unknown)" a run whose totals could not be read and "(unnamed)" a model with no name.
 * Every other key is shown as sent.
 */
export function monitorGroupLabel(key: string, by: MonitorBy): string {
  if (by === "entry") return key === "" || key === "(none)" ? "No entry" : key;
  if (by === "model") return key === "(unknown)" ? "Totals not readable" : key === "(none)" ? "No model recorded" : key === "(unnamed)" ? "Unnamed model" : key;
  return key;
}

const MAX_TICKS = 5;

/** 1, 2 or 5 times a power of ten at or above `raw`; falls back to `raw` itself where that would overflow. */
function niceStep(raw: number): number {
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const power = 10 ** Math.floor(Math.log10(raw));
  const fraction = raw / power;
  const step = (fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10) * power;
  return Number.isFinite(step) && step >= raw ? step : raw;
}

export interface ChartScale { readonly low: number; readonly high: number; readonly ticks: readonly number[] }

/**
 * A chart's value axis: a zero-based (or zero-spanning) domain with 3-5 round ticks, whole steps when every value is
 * whole. It lives here rather than in the chart so the model can word a unit after the ticks the chart will draw.
 */
export function chartScale(values: readonly number[]): ChartScale {
  let low = Math.min(0, ...values);
  let high = Math.max(0, ...values);
  if (low === high) high = low + 1;
  const whole = values.every(Number.isInteger);
  // Halving before subtracting keeps the span finite for values near Number.MAX_VALUE.
  const half = high / 2 - low / 2;
  let step = niceStep(half / 2);
  if (whole) step = Math.max(1, Math.ceil(step));
  for (let guard = 0; guard < 8; guard++) {
    const from = Math.floor(low / step) * step;
    const to = Math.ceil(high / step) * step;
    const count = Math.round(to / step - from / step) + 1;
    if (Number.isFinite(from) && Number.isFinite(to) && count <= MAX_TICKS) {
      const ticks = Array.from({ length: count }, (_, index) => (index === count - 1 ? to : from + index * step));
      if (count >= 3) return { low: from, high: to, ticks };
      // Two ticks are too few; whole values (counts) get a third whole step on top rather than a "0.5" between.
      if (whole && Number.isFinite(to + step)) return { low: from, high: to + step, ticks: [from, to, to + step] };
      return { low: from, high: to, ticks: [from, from / 2 + to / 2, to] };
    }
    if (!Number.isFinite(from) || !Number.isFinite(to)) return { low, high, ticks: [low, low / 2 + high / 2, high] };
    step = niceStep(step * 1.5);
  }
  return { low, high, ticks: [low, low / 2 + high / 2, high] };
}

const grouping = new Intl.NumberFormat("en-US");
const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function formatCount(n: number): string {
  return grouping.format(n);
}

const percent = (value: number): string => `${String(Number(value.toFixed(1)))}%`;

/** A share from 0 to 1 as a percent with at most one decimal. */
export function formatRate(rate: number | null): string {
  return rate === null ? "—" : percent(rate * 100);
}

export function formatMs(ms: number | null): string {
  if (ms === null) return "—";
  if (Math.round(ms) < 1000) return `${String(Math.round(ms))} ms`;
  if (ms < 9_950) return `${String(Number((ms / 1000).toFixed(1)))} s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${String(seconds)} s`;
  if (seconds < 3600) {
    const rest = seconds % 60;
    return `${String(Math.floor(seconds / 60))} min${rest ? ` ${String(rest)} s` : ""}`;
  }
  const minutes = Math.round(seconds / 60), rest = minutes % 60;
  return `${String(Math.floor(minutes / 60))} h${rest ? ` ${String(rest)} min` : ""}`;
}

/** The shortest decimal that reads back as the same number, written out in full (not "1e-7"). */
function plainDecimal(value: number): string {
  const text = String(Math.abs(value));
  const [mantissa = "0", power] = text.split("e");
  let [whole = "0", fraction = ""] = mantissa.split(".");
  if (power !== undefined) {
    const shift = Number(power);
    const digits = whole + fraction;
    const point = whole.length + shift;
    if (point <= 0) { whole = "0"; fraction = "0".repeat(-point) + digits; }
    else if (point >= digits.length) { whole = digits + "0".repeat(point - digits.length); fraction = ""; }
    else { whole = digits.slice(0, point); fraction = digits.slice(point); }
    fraction = fraction.replace(/0+$/, "");
  }
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `${value < 0 ? "-" : ""}${grouped}${fraction ? `.${fraction}` : ""}`;
}

/** Cost as shown (2 decimals, "<$0.01" for a positive amount that would round to nothing) and as summed (every digit kept). */
export function formatUsd(value: number | null): { readonly shown: string; readonly exact: string } {
  if (value === null) return { shown: "—", exact: "—" };
  const sign = value < 0 ? "-" : "";
  return { shown: value > 0 && value < 0.005 ? "<$0.01" : dollars.format(value), exact: `${sign}$${plainDecimal(Math.abs(value))}` };
}

/** Small amounts in charts keep up to three significant digits, including values below a cent. */
function chartUsd(value: number): string {
  if (value === 0 || !Number.isFinite(value) || Math.abs(value) >= 1) return formatUsd(value).shown;
  const text = plainDecimal(Number(Math.abs(value).toPrecision(3)));
  const [whole, fraction = ""] = text.split(".");
  return `${value < 0 ? "-" : ""}$${whole}.${fraction.padEnd(2, "0")}`;
}

const plural = (n: number, one: string, many = `${one}s`): string => `${formatCount(n)} ${n === 1 ? one : many}`;
const usdWords = (value: number): string => {
  const shown = formatUsd(value).shown;
  return shown === "<$0.01" ? "less than $0.01" : shown;
};
const bucketWords = { "5m": "5 minutes", hour: "hour", day: "day" } as const;

const peak = (values: readonly (number | null)[]): number | null =>
  values.reduce<number | null>((max, value) => value === null ? max : max === null ? value : Math.max(max, value), null);

function unpricedNote(cost: StudioRunAnalyticsSlice["cost"]): string | undefined {
  if (cost.unpricedCalls === 0) return undefined;
  const why = cost.unpriced.map((item) => `${item.model}: ${item.reason === "no-price" ? "no price" : "no usage"}`).join("; ");
  return `${plural(cost.unpricedCalls, "call")} unpriced${why ? ` (${why})` : ""}`;
}

/** The server reads a yes/no score as 1 or 0, and keeps the keys with the most scores per slice. */
function feedbackNote(scored: boolean, cut: boolean, keys = 0): string | undefined {
  const parts = [
    ...(scored ? ["A yes/no score counts as 1 or 0 in the mean."] : []),
    ...(keys > MONITOR_FEEDBACK_PANELS ? [`${formatCount(MONITOR_FEEDBACK_PANELS)} of ${formatCount(keys)} keys are drawn, those with the most scores; the table lists every key.`] : []),
    ...(cut ? [`Feedback shows the ${formatCount(STUDIO_RUN_ANALYTICS_MAX_FEEDBACK_KEYS)} keys with the most scores; some keys are not shown.`] : [])
  ];
  return parts.length === 0 ? undefined : parts.join(" ");
}

/**
 * One feedback key's value axis. The protocol gives no score range, so a key whose bucket means all fall from 0 to 1
 * sits on a fixed 0 to 1 axis, and any other key gets an axis fitted to its own means; the words say which, so a 1 to 5
 * rating and a 0 to 1 score do not share one scale.
 */
function feedbackAxis(key: string, values: readonly number[]): { readonly scale: ChartScale; readonly axis: string } {
  const unit: ChartScale = { low: 0, high: 1, ticks: [0, 0.25, 0.5, 0.75, 1] };
  if (values.length === 0) return { scale: unit, axis: `${key}: no scores from the lines drawn` };
  const low = Math.min(...values), high = Math.max(...values);
  const range = `${key}: mean per bucket from ${low.toFixed(2)} to ${high.toFixed(2)}`;
  if (low >= 0 && high <= 1) return { scale: unit, axis: `${range}, on a 0 to 1 axis` };
  return { scale: chartScale(values), axis: `${range}; axis fitted to this key's scores (the server sends no score range)` };
}

/** How many feedback keys get a plot of their own, and how many groups a split chart draws a line for. */
export const MONITOR_FEEDBACK_PANELS = 6;
export const MONITOR_SPLIT_LINES = 5;
export const MONITOR_ERROR_RANK_MIN_RUNS = 5;
const FIXED_COLOURS = { input: 0, output: 1, p50: 0, p95: 1, p99: 2 } as const;

type Slice = StudioRunAnalyticsSlice;
type Bucket = StudioRunAnalytics["buckets"][number];

/**
 * The six charts, in this order, one point per bucket; null is a gap (no data in that bucket). With `split`, each chart
 * draws one series per named group instead of the totals: a group missing from a bucket ran nothing there, unless the
 * server cut that bucket's groups, when nothing is known (a gap). Split latency shows the selected percentile.
 */
export function monitorCharts(data: StudioRunAnalytics, now: Date = new Date(), split?: MonitorSplit,
  latencyPercentile: MonitorLatencyPercentile = "p95"): readonly MonitorChart[] {
  const { buckets, total } = data;
  const { bucket: bucketSize, zone } = data.window;
  const span = windowWords(data.window), per = bucketWords[bucketSize];
  // A bucket holds only part of its time when the window starts after it starts, or it ends after the window or the clock.
  const since = Date.parse(data.window.since), until = Date.parse(data.window.until), clock = now.getTime();
  const partial = buckets.map((bucket) => Date.parse(bucket.start) < since || Date.parse(bucket.end) > Math.min(until, clock));
  const point = (bucket: Bucket, at: number, value: number | null): MonitorPoint => ({ start: bucket.start, end: bucket.end, value, partial: partial[at]! });
  const series = (id: string, label: string, value: (slice: Slice) => number | null): MonitorSeries =>
    ({ id, label, points: buckets.map((bucket, at) => point(bucket, at, value(bucket.total))) });
  const fixedSeries = (id: keyof typeof FIXED_COLOURS, label: string, value: (slice: Slice) => number | null): MonitorSeries =>
    ({ ...series(id, label, value), fixedColour: FIXED_COLOURS[id] });
  const withNote = (chart: Omit<MonitorChart, "note">, note: string | undefined): MonitorChart => note === undefined ? chart : { ...chart, note };
  // Each chart's read-out per bucket: its own lines, or "no runs" for a bucket with none.
  const readout = (title: string, lines: (bucket: Bucket) => MonitorReadout["lines"]): readonly MonitorReadout[] =>
    buckets.map((bucket, at) => {
      const empty = bucket.total.runs === 0;
      const why = partial[at]! ? { partialWords: `partial: counted ${countedWords(bucket, since, Math.min(until, clock), zone)}` } : {};
      return { start: bucket.start, end: bucket.end, partial: partial[at]!, empty, ...why, lines: empty ? [{ label: title, value: "no runs" }] : lines(bucket) };
    });
  const partialNote = partialWords(buckets.filter((_bucket, at) => partial[at]), since, Math.min(until, clock), zone, bucketSize, clock < until);
  const chartDetails = { split: split !== undefined, zone, bucket: bucketSize, ...(partialNote === undefined ? {} : { partialNote }) };
  const extras = (title: string, lines: (bucket: Bucket) => MonitorReadout["lines"]) => ({ ...chartDetails, readout: readout(title, lines) });
  const totals = (title: string, lines: (slice: Slice) => MonitorReadout["lines"]) => extras(title, (bucket) => lines(bucket.total));

  // Split: one line per group, read from each bucket's groups.
  const groups = split?.keys ?? [];
  const shown = groups.filter((key) => !split?.hidden?.has(key));
  const groupLabel = (key: string) => monitorGroupLabel(key, split?.by ?? "entry");
  const groupColours = split?.colours === undefined ? assignGroupColours(groups) : undefined;
  const colourOf = (key: string, at: number) => split?.colours?.[at] ?? groupColours?.get(key) ?? groupColour(key);
  /** A group's slice in a bucket; undefined when the server cut the bucket's groups and this one is not among them. */
  const sliceOf = (bucket: Bucket, key: string): Slice | undefined => bucket.groups.find((group) => group.key === key) ?? (bucket.groupsCut ? undefined : emptySlice(bucket.total));
  const groupSeries = (id: string, value: (slice: Slice) => number | null): readonly MonitorSeries[] => groups.map((key, at) => ({
    id: `${id}:${key}`, label: groupLabel(key), colour: colourOf(key, at),
    points: buckets.map((bucket, index) => { const slice = sliceOf(bucket, key); return point(bucket, index, slice === undefined ? null : value(slice)); })
  }));
  const shownSeries = (all: readonly MonitorSeries[]) => all.filter((_item, at) => !split?.hidden?.has(groups[at]!));
  const valuesOf = (all: readonly MonitorSeries[]) => all.flatMap((item) => item.points.map((entry) => entry.value))
    .filter((value): value is number => value !== null && Number.isFinite(value));
  const groupPlot = (id: string, value: (slice: Slice) => number | null) => {
    const all = groupSeries(id, value);
    return { series: shownSeries(all), scale: chartScale(valuesOf(all)) };
  };
  const groupLines = (bucket: Bucket, value: (slice: Slice) => string) => shown.map((key) => {
    const slice = sliceOf(bucket, key);
    return { label: groupLabel(key), value: slice === undefined ? "not among the groups the server kept" : value(slice) };
  });
  const rows = split === undefined ? [] : breakdownRows(data);
  const rowOf = (key: string) => rows.find((row) => row.key === key);
  const bySummary = (title: string, figure: (row: MonitorRow) => string) => shown.length === 0 ? `${title} ${span}: no group lines shown.` :
    `${title} by ${split?.by ?? "entry"} ${span}: ${shown.map((key) => { const row = rowOf(key); return `${groupLabel(key)} ${row === undefined ? "no runs" : figure(row)}`; }).join(", ")}.`;

  const runs = series("runs", "Runs", (slice) => slice.runs);
  const runsPeak = peak(runs.points.map((item) => item.value)) ?? 0;
  const errors = series("errors", "Error rate", (slice) => slice.errorRate === null ? null : slice.errorRate * 100);
  const errorsPeak = peak(errors.points.map((item) => item.value));
  const latencyValue = (slice: Slice) => slice.latency[`${latencyPercentile}Ms`];
  const latency = split === undefined ? MONITOR_LATENCY_PERCENTILES.map((id) => fixedSeries(id, id, (slice) => slice.latency[`${id}Ms`]))
    : groupSeries(latencyPercentile, latencyValue);
  const latencyScale = chartScale(valuesOf(latency));
  const latencyUnit = latencyScale.high < 1000 ? "ms" : "s";
  const latencyAxis = (value: number) => `${String(Number((latencyUnit === "s" ? value / 1000 : value).toFixed(3)))} ${latencyUnit}`;
  const tokensInAndOut = (slice: Slice) => slice.tokens.input + slice.tokens.output;
  const cost = series("cost", "Priced cost", (slice) => slice.cost.usd);
  const costPeak = peak(cost.points.map((item) => item.value));
  const unpriced = total.cost.unpricedCalls;
  const costLine = (slice: Slice) => {
    if (slice.cost.usd === null) return "no priced calls";
    const unpricedCalls = slice.cost.unpricedCalls > 0 ? `, ${plural(slice.cost.unpricedCalls, "unpriced call")}` : "";
    return `${chartUsd(slice.cost.usd)}${unpricedCalls}`;
  };
  const errorWords = (slice: Slice) => slice.errorRate === null ? "no finished runs"
    : `${formatRate(slice.errorRate)} (${formatCount(slice.errors)} of ${plural(slice.finished, "finished run")})`;
  const latencyWords = (slice: Slice) => slice.latency.timed === 0 ? "no timed runs" : formatMs(latencyValue(slice));
  const latencyReadout = readout("Latency", ({ total: slice }) => slice.latency.timed === 0 ? [{ label: "Latency", value: "no timed runs" }]
    : MONITOR_LATENCY_PERCENTILES.map((id) => ({ label: id, value: formatMs(slice.latency[`${id}Ms`]) }))).map((item, at) => {
      const { p95Ms, p99Ms } = buckets[at]!.total.latency;
      return !item.empty && p95Ms !== null && p95Ms === p99Ms ? { ...item, note: "p95 = p99" } : item;
    });

  // Feedback: every key in the read-out, the keys with the most scores (the server's order on a tie) a plot each.
  const keyed = total.feedback.map((item, at) => ({ item, at })).sort((a, b) => b.item.count - a.item.count || a.at - b.at).map(({ item }) => item);
  const meanWords = (item: { readonly mean: number; readonly count: number } | undefined) =>
    item === undefined ? "no scores" : `mean ${item.mean.toFixed(2)} over ${plural(item.count, "score")}`;
  const meanOf = (slice: Slice, key: string) => slice.feedback.find((entry) => entry.key === key)?.mean ?? null;
  const panels: readonly MonitorPanel[] = keyed.slice(0, MONITOR_FEEDBACK_PANELS).map((whole) => {
    const all: readonly MonitorSeries[] = split === undefined
      ? [{ ...series(whole.key, whole.key, (slice) => meanOf(slice, whole.key)), mean: whole.mean, detail: `window mean ${whole.mean.toFixed(2)} over ${plural(whole.count, "score")}` }]
      : groupSeries(`feedback:${whole.key}`, (slice) => meanOf(slice, whole.key));
    return { key: whole.key, series: split === undefined ? all : shownSeries(all), ...feedbackAxis(whole.key, valuesOf(all)), mean: whole.mean, count: whole.count };
  });
  const feedbackSeries = panels.flatMap((panel) => split === undefined ? panel.series : panel.series.map((item) => ({ ...item, id: `${panel.key}:${item.id}`, label: `${panel.key}: ${item.label}` })));
  const feedbackLines = (bucket: Bucket): MonitorReadout["lines"] => {
    if (keyed.length === 0) return [{ label: "Feedback", value: "no scores" }];
    if (split === undefined) return keyed.map((whole) => ({ label: whole.key, panelKey: whole.key, value: meanWords(bucket.total.feedback.find((entry) => entry.key === whole.key)) }));
    return panels.flatMap((panel) => groupLines(bucket, (slice) => meanWords(slice.feedback.find((entry) => entry.key === panel.key)))
      .map((line) => ({ ...line, panelKey: panel.key })));
  };
  const allRuns = split !== undefined && panels.length > 0;
  const feedbackSummary = keyed.length === 0 ? `No feedback scores ${span}.`
    : `${allRuns ? "All runs: " : ""}Feedback ${span}: ${keyed.map((item) => `${item.key} mean ${item.mean.toFixed(2)} over ${plural(item.count, "score")}`).join(", ")}.`;
  const feedback = withNote({
    id: "feedback", title: "Feedback", unit: "mean score", series: feedbackSeries, panels, format: (value) => value.toFixed(2),
    ...extras("Feedback", feedbackLines), summary: feedbackSummary,
    ...(allRuns ? { axis: "Window means and score counts cover all runs in this window." } : {})
  }, feedbackNote(keyed.length > 0, total.feedbackKeysCut || buckets.some((bucket) => bucket.total.feedbackKeysCut), keyed.length));

  if (split !== undefined) {
    const usdOf = (row: MonitorRow) => row.costUsd === null ? "no priced calls" : usdWords(row.costUsd);
    return [
      { id: "runs", title: "Runs", unit: "runs", ...groupPlot("runs", (slice) => slice.runs), format: formatCount,
        ...extras("Runs", (bucket) => groupLines(bucket, (slice) => plural(slice.runs, "run"))), summary: bySummary("Runs", (row) => formatCount(row.runs)) },
      { id: "errors", title: "Error rate", unit: "%", ...groupPlot("errors", (slice) => slice.errorRate === null ? null : slice.errorRate * 100), format: percent,
        ...extras("Error rate", (bucket) => groupLines(bucket, errorWords)), summary: bySummary("Error rate", (row) => formatRate(row.errorRate)) },
      { id: "latency", title: `Latency ${latencyPercentile}`, unit: latencyUnit, series: shownSeries(latency), format: formatMs,
        formatAxis: latencyAxis, scale: latencyScale, latencyPercentile,
        ...extras("Latency", (bucket) => groupLines(bucket, latencyWords)),
        summary: `Latency ${latencyPercentile} per ${per} by ${split.by}. ${bySummary("Slowest run", (row) => formatMs(row.maxMs))}` },
      { id: "tokens", title: "Tokens (input + output)", unit: "tokens", ...groupPlot("tokens", tokensInAndOut), format: formatCount,
        ...extras("Tokens", (bucket) => groupLines(bucket, (slice) => plural(tokensInAndOut(slice), "token"))),
        summary: bySummary("Input and output tokens", (row) => formatCount(row.tokensIn + row.tokensOut)) },
      withNote({ id: "cost", title: "Cost", unit: "USD", ...groupPlot("cost", (slice) => slice.cost.usd), format: chartUsd, exact: (value) => formatUsd(value).exact,
        ...extras("Cost", (bucket) => groupLines(bucket, costLine)), summary: bySummary("Estimated cost", usdOf) }, unpricedNote(total.cost)),
      feedback
    ];
  }

  return [
    {
      id: "runs", title: "Runs", unit: "runs", series: [runs], format: formatCount,
      ...totals("Runs", (slice) => [{ label: "Runs", value: plural(slice.runs, "run") }]),
      summary: total.runs === 0 ? `No runs ${span}.` : `${plural(total.runs, "run")} ${span}; peak ${formatCount(runsPeak)} per ${per}.`
    },
    {
      id: "errors", title: "Error rate", unit: "%", series: [errors], format: percent,
      ...totals("Error rate", (slice) => [{ label: "Error rate", value: errorWords(slice) }]),
      summary: total.errorRate === null ? `No finished runs ${span}, so there is no error rate.`
        : `Error rate ${formatRate(total.errorRate)} ${span}: ${formatCount(total.errors)} of ${plural(total.finished, "finished run")} failed or were interrupted` +
          `${errorsPeak === null ? "" : `; highest ${percent(errorsPeak)} in one ${per}`}.`
    },
    {
      id: "latency", title: "Latency", unit: latencyUnit, series: latency, format: formatMs,
      formatAxis: latencyAxis, scale: latencyScale, ...chartDetails, readout: latencyReadout,
      summary: total.latency.timed === 0 ? `No timed runs ${span}.`
        // One group drilled into has no window percentiles (they do not merge across buckets), only its slowest run.
        : total.latency.p50Ms === null ? `Latency ${span}: percentiles per bucket in the chart; slowest run ${formatMs(total.latency.maxMs)}.`
        : `Latency ${span}: p50 ${formatMs(total.latency.p50Ms)}, p95 ${formatMs(total.latency.p95Ms)}, p99 ${formatMs(total.latency.p99Ms)}, ` +
          `slowest run ${formatMs(total.latency.maxMs)}.`
    },
    {
      id: "tokens", title: "Tokens", unit: "tokens",
      series: [fixedSeries("input", "Input", (slice) => slice.tokens.input), fixedSeries("output", "Output", (slice) => slice.tokens.output)],
      format: formatCount,
      ...totals("Tokens", (slice) => [{ label: "Input", value: plural(slice.tokens.input, "token") }, { label: "Output", value: plural(slice.tokens.output, "token") }]),
      summary: `${formatCount(total.tokens.input)} input and ${formatCount(total.tokens.output)} output tokens ${span}.`
    },
    withNote({
      id: "cost", title: "Cost", unit: "USD", series: [cost], format: chartUsd, exact: (value) => formatUsd(value).exact,
      ...totals("Cost", (slice) => [{ label: "Priced cost", value: costLine(slice) }]),
      summary: (total.cost.usd === null ? `No priced calls ${span}` : `Estimated cost ${usdWords(total.cost.usd)} ${span}, priced calls only` +
          `${costPeak === null ? "" : `, highest ${usdWords(costPeak)} in one ${per}`}`) +
        `${unpriced ? `, not counting ${plural(unpriced, "unpriced call")}` : ""}.`
    }, unpricedNote(total.cost)),
    feedback
  ];
}

/** A slice with nothing in it, shaped like `like`: a group's figures in a bucket where it ran nothing. */
function emptySlice(like: Slice): Slice {
  return {
    runs: 0, statuses: Object.fromEntries(Object.keys(like.statuses).map((status) => [status, 0])) as Slice["statuses"], finished: 0, errors: 0, errorRate: null,
    latency: { timed: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null }, tokens: { input: 0, output: 0, reasoning: 0, total: 0 },
    cost: { usd: null, pricedCalls: 0, unpricedCalls: 0, unpriced: [] }, feedback: [], feedbackKeysCut: false
  };
}

export interface MonitorChosenGroup { readonly key: string; readonly colour: number }
export interface MonitorSplitGroup extends MonitorChosenGroup { readonly label: string; readonly runs: number; readonly errors: number }
export type MonitorLineMode = "runs" | "errors" | "chosen";

const GROUP_COLOUR_SLOTS = MONITOR_SPLIT_LINES * 2;

function groupColour(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
  return (hash >>> 0) % GROUP_COLOUR_SLOTS;
}

function freeGroupColour(preferred: number, used: ReadonlySet<number>): number {
  for (let offset = 0; offset < GROUP_COLOUR_SLOTS; offset++) {
    const slot = (preferred + offset) % GROUP_COLOUR_SLOTS;
    if (!used.has(slot)) return slot;
  }
  return preferred;
}

// The page's session remembers each group's first slot, so a group keeps its stroke when a group that shared its
// preferred slot leaves or joins the window. Two remembered groups that land on one slot share a view only past ten groups.
const remembered = new Map<string, number>();

/** Forgets the remembered slots (a new page session; tests). */
export function resetGroupColours(): void { remembered.clear(); }

function assignGroupColours(keys: readonly string[]): Map<string, number> {
  const colours = new Map<string, number>(), used = new Set<number>(), collisions: string[] = [], fresh: string[] = [];
  const assign = (key: string, slot: number) => { colours.set(key, slot); used.add(slot); };
  for (const key of [...new Set(keys)].sort()) {
    const slot = remembered.get(key);
    if (slot === undefined) fresh.push(key);
    else if (used.has(slot)) collisions.push(key);
    else assign(key, slot);
  }
  // A new key takes its own slot, or the next one no remembered group holds; it keeps that slot afterwards.
  const reserved = new Set([...remembered.values(), ...used]);
  for (const key of fresh) {
    const slot = reserved.size < GROUP_COLOUR_SLOTS ? freeGroupColour(groupColour(key), reserved) : freeGroupColour(groupColour(key), used);
    remembered.set(key, slot);
    reserved.add(slot);
    assign(key, slot);
  }
  for (const key of collisions) assign(key, freeGroupColour(remembered.get(key)!, used));
  return colours;
}

/** The presets share slots so toggling between them keeps the same strokes. Chosen lines carry their assigned slots. */
export function splitGroups(data: StudioRunAnalytics, by: MonitorBy, lines: "runs" | "errors" | readonly MonitorChosenGroup[] = "runs",
  limit = MONITOR_SPLIT_LINES): { readonly groups: readonly MonitorSplitGroup[]; readonly more: number; readonly colours: ReadonlyMap<string, number> } {
  const rows = breakdownRows(data);
  const byRuns = rows.slice(0, limit);
  const qualifies = (row: MonitorRow) => Number(row.runs >= MONITOR_ERROR_RANK_MIN_RUNS);
  const byErrors = [...rows].sort((a, b) => qualifies(b) - qualifies(a) || b.errors - a.errors || b.runs - a.runs
    || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)).slice(0, limit);
  const colours = assignGroupColours([...byRuns, ...byErrors].map(({ key }) => key));
  const rowByKey = new Map(rows.map((row) => [row.key, row]));
  const selected = typeof lines === "string" ? (lines === "errors" ? byErrors : byRuns) : lines.flatMap(({ key, colour }) => {
    const row = rowByKey.get(key);
    if (row === undefined) return [];
    colours.set(key, colour);
    return [row];
  });
  return {
    groups: selected.map((row) => ({ key: row.key, label: monitorGroupLabel(row.key, by),
      runs: row.runs, errors: row.errors, colour: colours.get(row.key)! })),
    more: rows.length - selected.length, colours
  };
}

/** Reuse a preset stroke or the key's own slot, probing without changing the chosen strokes. */
export function chosenGroupColour(key: string, selected: readonly MonitorChosenGroup[], colours: ReadonlyMap<string, number>): number {
  return freeGroupColour(colours.get(key) ?? remembered.get(key) ?? groupColour(key), new Set(selected.map((group) => group.colour)));
}

export type MonitorRowColumn = "name" | "runs" | "errors" | "errorRate" | "maxMs" | "tokensIn" | "tokensOut" | "cost" | "feedback";
export interface MonitorRowSort { readonly column: MonitorRowColumn; readonly descending: boolean }

/** Missing figures go last. Feedback sorts by score count, not by means of scores on different scales. */
export function sortRows(rows: readonly MonitorRow[], sort: MonitorRowSort): readonly MonitorRow[] {
  const figure = (row: MonitorRow): number | null => sort.column === "cost" ? row.costUsd : sort.column === "name" ? 0
    : sort.column === "feedback" ? (row.feedback.reduce((count, item) => count + item.count, 0) || null) : row[sort.column];
  const byKey = (a: MonitorRow, b: MonitorRow) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  return [...rows].sort((a, b) => {
    if (sort.column === "name") return sort.descending ? byKey(b, a) : byKey(a, b);
    const x = figure(a), y = figure(b);
    if (x === null || y === null) return x === y ? byKey(a, b) : x === null ? 1 : -1;
    return (sort.descending ? y - x : x - y) || byKey(a, b);
  });
}

/**
 * The answer as if only one group had run: each bucket's figures are that group's, and the window's are summed from
 * them as the breakdown rows sum them (latency percentiles do not merge across buckets, so the window keeps only its
 * slowest run). `missingBuckets` counts the buckets whose groups the server cut without this one, which count none of it.
 */
export function drillInto(data: StudioRunAnalytics, key: string): { readonly data: StudioRunAnalytics; readonly missingBuckets: number } {
  let missingBuckets = 0;
  const buckets = data.buckets.map((bucket): Bucket => {
    const group = bucket.groups.find((item) => item.key === key);
    if (group === undefined && bucket.groupsCut) missingBuckets++;
    const { key: _key, ...slice } = group ?? { key, ...emptySlice(bucket.total) };
    return { start: bucket.start, end: bucket.end, total: slice, groups: group === undefined ? [] : [group], groupsCut: false };
  });
  const slices = buckets.map((bucket) => bucket.total);
  const sum = (value: (slice: Slice) => number) => slices.reduce((all, slice) => all + value(slice), 0);
  const runs = sum((slice) => slice.runs), finished = sum((slice) => slice.finished), errors = sum((slice) => slice.errors);
  const priced = slices.filter((slice) => slice.cost.usd !== null);
  const unpriced = new Map<string, { model: string; calls: number; reason: "no-price" | "no-usage" }>();
  for (const slice of slices) for (const item of slice.cost.unpriced) {
    const before = unpriced.get(`${item.reason}\u0000${item.model}`);
    unpriced.set(`${item.reason}\u0000${item.model}`, { ...item, calls: (before?.calls ?? 0) + item.calls });
  }
  const feedback = new Map<string, { count: number; weighted: number }>();
  for (const slice of slices) for (const item of slice.feedback) {
    const before = feedback.get(item.key) ?? { count: 0, weighted: 0 };
    feedback.set(item.key, { count: before.count + item.count, weighted: before.weighted + item.mean * item.count });
  }
  const statuses = Object.fromEntries(Object.keys(data.total.statuses).map((status) => [status, sum((slice) => (slice.statuses as Record<string, number>)[status] ?? 0)]));
  const total: Slice = {
    runs, statuses: statuses as Slice["statuses"], finished, errors, errorRate: finished === 0 ? null : errors / finished,
    latency: { timed: sum((slice) => slice.latency.timed), p50Ms: null, p95Ms: null, p99Ms: null, maxMs: peak(slices.map((slice) => slice.latency.maxMs)) },
    tokens: { input: sum((slice) => slice.tokens.input), output: sum((slice) => slice.tokens.output), reasoning: sum((slice) => slice.tokens.reasoning), total: sum((slice) => slice.tokens.total) },
    cost: {
      usd: priced.length === 0 ? null : Number(priced.reduce((all, slice) => all + BigInt(studioCostPico(slice.cost.usd!)), 0n)) / STUDIO_PICO_PER_USD,
      pricedCalls: sum((slice) => slice.cost.pricedCalls), unpricedCalls: sum((slice) => slice.cost.unpricedCalls), unpriced: [...unpriced.values()]
    },
    feedback: [...feedback].map(([name, item]) => ({ key: name, count: item.count, mean: item.count === 0 ? 0 : item.weighted / item.count })),
    feedbackKeysCut: slices.some((slice) => slice.feedbackKeysCut)
  };
  return { data: { ...data, total, buckets }, missingBuckets };
}

export interface MonitorRow {
  readonly key: string; readonly runs: number; readonly errors: number; readonly finished: number; readonly errorRate: number | null;
  readonly maxMs: number | null; readonly tokensIn: number; readonly tokensOut: number;
  readonly costUsd: number | null; readonly unpricedCalls: number; readonly feedback: readonly { readonly key: string; readonly count: number; readonly mean: number }[];
}

/** Use the window totals, since groups can overlap or omit some runs. */
export function breakdownTotalRow(total: Slice): MonitorRow {
  const { runs, errors, finished, errorRate, latency, tokens, cost, feedback } = total;
  return { key: "Total", runs, errors, finished, errorRate, maxMs: latency.maxMs, tokensIn: tokens.input, tokensOut: tokens.output,
    costUsd: cost.usd, unpricedCalls: cost.unpricedCalls, feedback };
}

/**
 * One row per group key over the whole window. Groups are per bucket, so additive figures are summed across buckets,
 * feedback means are weighted by their counts, and latency keeps only the largest max (percentiles do not merge). Cost is
 * summed in whole picodollars, as the server sums it, and turned into dollars once, so a row's cost is as exact as a slice's.
 * Sorted by runs, most first, then by key.
 */
export function breakdownRows(data: StudioRunAnalytics): readonly MonitorRow[] {
  type Sum = { key: string; runs: number; errors: number; finished: number; maxMs: number | null; tokensIn: number; tokensOut: number;
    costPico: bigint | null; unpricedCalls: number; feedback: Map<string, { count: number; weighted: number }> };
  const sums = new Map<string, Sum>();
  for (const bucket of data.buckets) for (const group of bucket.groups) {
    let sum = sums.get(group.key);
    if (sum === undefined) {
      sum = { key: group.key, runs: 0, errors: 0, finished: 0, maxMs: null, tokensIn: 0, tokensOut: 0, costPico: null, unpricedCalls: 0, feedback: new Map() };
      sums.set(group.key, sum);
    }
    sum.runs += group.runs; sum.errors += group.errors; sum.finished += group.finished;
    if (group.latency.maxMs !== null) sum.maxMs = sum.maxMs === null ? group.latency.maxMs : Math.max(sum.maxMs, group.latency.maxMs);
    sum.tokensIn += group.tokens.input; sum.tokensOut += group.tokens.output;
    if (group.cost.usd !== null) sum.costPico = (sum.costPico ?? 0n) + BigInt(studioCostPico(group.cost.usd));
    sum.unpricedCalls += group.cost.unpricedCalls;
    for (const item of group.feedback) {
      const before = sum.feedback.get(item.key) ?? { count: 0, weighted: 0 };
      sum.feedback.set(item.key, { count: before.count + item.count, weighted: before.weighted + item.mean * item.count });
    }
  }
  return [...sums.values()].map(({ feedback, costPico, ...sum }): MonitorRow => ({
    ...sum, costUsd: costPico === null ? null : Number(costPico) / STUDIO_PICO_PER_USD, errorRate: sum.finished === 0 ? null : sum.errors / sum.finished,
    feedback: [...feedback].map(([key, item]) => ({ key, count: item.count, mean: item.count === 0 ? 0 : item.weighted / item.count }))
  })).sort((a, b) => b.runs - a.runs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export interface MonitorNotices {
  readonly empty: boolean;
  readonly unpricedCalls: number;
  readonly unpriced: readonly { readonly model: string; readonly calls: number; readonly reason: "no-price" | "no-usage" }[];
  readonly groupsCutBuckets: number;
  readonly truncated: { readonly read: number; readonly maxRuns: number } | null;
  readonly unreadable: number;
  readonly feedbackKeysCut: boolean;
}

/** What the figures leave out, so the sheet can say so next to them. */
export function monitorNotices(data: StudioRunAnalytics): MonitorNotices {
  return {
    empty: data.total.runs === 0,
    unpricedCalls: data.total.cost.unpricedCalls,
    unpriced: data.total.cost.unpriced,
    groupsCutBuckets: data.buckets.filter((bucket) => bucket.groupsCut).length,
    truncated: data.truncated ? { read: data.read, maxRuns: data.maxRuns } : null,
    unreadable: data.unreadable,
    feedbackKeysCut: data.total.feedbackKeysCut || data.buckets.some((bucket) => bucket.total.feedbackKeysCut)
  };
}
