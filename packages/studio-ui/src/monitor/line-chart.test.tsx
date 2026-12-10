// The Monitor's line chart, rendered to static markup: a captioned figure whose axes are labelled with the chart's own
// formatter, one line per series that breaks at empty buckets, a floating read-out, a legend told apart by dash
// pattern as well as colour, and a screen-reader summary plus a full data table. Charts are built by hand here so the
// chart is tested on its own, without the analytics model that normally feeds it.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { LineChart } from "./LineChart.js";
import type { MonitorChart } from "./monitor-model.js";

// Pin the zone so date words in static rendering are consistent.
vi.hoisted(() => {
  process.env.TZ = "UTC";
});

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const base = Date.parse("2026-05-01T00:00:00Z");

const points = (values: readonly (number | null)[], step = HOUR) =>
  values.map((value, index) => ({
    start: new Date(base + index * step).toISOString(),
    end: new Date(base + (index + 1) * step).toISOString(),
    value
  }));

const chart = (over: Partial<MonitorChart> = {}): MonitorChart => ({
  id: "latency",
  title: "Latency",
  unit: "ms",
  series: [
    { id: "p50", label: "p50", points: points([100, 200, null, 400, 500, 600]) },
    { id: "p95", label: "p95", points: points([120, 250, null, 900, 1000, 800]) }
  ],
  format: (value) => `${value} ms`,
  summary: "Latency over 6 hours; p95 peaked at 1000 ms.",
  ...over
});

const html = (subject: MonitorChart, narrow?: boolean) =>
  renderToStaticMarkup(narrow === undefined ? <LineChart chart={subject} /> : <LineChart chart={subject} narrow={narrow} />);

const textOf = (markup: string) => markup.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const tags = (markup: string, pattern: RegExp) => [...markup.matchAll(pattern)].map((match) => match[0]);
const attr = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
const ticks = (markup: string, axis: "x" | "y") =>
  [...markup.matchAll(new RegExp(`<[a-z]+[^>]*data-tick="${axis}"[^>]*>([^<]*)<`, "g"))].map((match) => match[1]);
const seriesPaths = (markup: string) => tags(markup, /<path[^>]*data-series="[^"]*"[^>]*>/g);
const pointMarks = (markup: string) => tags(markup, /<path[^>]*data-point="visible"[^>]*>/g);
const readoutText = (markup: string) => textOf(/<div[^>]*role="tooltip"[^>]*>(.*?)<[/]ul>/.exec(markup)?.[1] ?? "");

describe("LineChart", () => {
  it("is a figure named by the chart id, captioned with the title and the unit", () => {
    const markup = html(chart());
    expect(markup).toMatch(/^<figure[^>]*data-testid="monitor-chart-latency"/);
    const caption = /<figcaption[^>]*>(.*?)<\/figcaption>/.exec(markup)?.[1] ?? "";
    expect(textOf(caption)).toContain("Latency");
    expect(textOf(caption)).toContain("ms");
  });

  it("labels the y axis with 3 to 5 ticks written by the chart's formatter, from zero to at least the peak", () => {
    const labels = ticks(html(chart()), "y");
    expect(labels.length).toBeGreaterThanOrEqual(3);
    expect(labels.length).toBeLessThanOrEqual(5);
    for (const label of labels) expect(label).toMatch(/^\d+ ms$/);
    const values = labels.map((label) => Number.parseFloat(label!));
    expect(Math.min(...values)).toBe(0);
    expect(Math.max(...values)).toBeGreaterThanOrEqual(1000);
  });

  it("labels a run of whole hours with up to three ticks, or two when narrow", () => {
    const wide = ticks(html(chart()), "x");
    expect(wide).toHaveLength(3);
    expect(wide[0]).toBe("May 1, 00:00 UTC");
    expect(wide[2]).toBe("May 1, 05:00 UTC");
    expect(ticks(html(chart(), true), "x")).toEqual(["May 1, 00:00 UTC", "May 1, 05:00 UTC"]);
  });

  it("names day buckets by date alone", () => {
    const daily = chart({ series: [{ id: "runs", label: "runs", points: points([1, 2, 3], DAY) }] });
    const labels = ticks(html(daily), "x");
    expect(labels[0]).toBe("May 1 UTC");
    expect(labels.at(-1)).toBe("May 3 UTC");
  });

  it("draws one line per series and breaks it where a bucket has no data", () => {
    const paths = seriesPaths(html(chart()));
    expect(paths.map((path) => attr(path, "data-series")).sort()).toEqual(["p50", "p95"]);
    for (const path of paths) {
      const d = attr(path, "d") ?? "";
      expect(d.match(/M/g)).toHaveLength(2);
      expect(d).not.toMatch(/NaN|Infinity/);
    }
  });

  it("puts the chosen bucket and every series value in the tooltip", () => {
    const text = readoutText(renderToStaticMarkup(<LineChart chart={chart()} at={0} />));
    expect(text).toContain("May 1, 00:00 – May 1, 01:00 (UTC)");
    expect(text).toContain("p50: 100 ms");
    expect(text).toContain("p95: 120 ms");
  });

  it("keeps exact cost figures in the table", () => {
    const cost = chart({
      id: "cost", title: "Cost", unit: "USD",
      series: [{ id: "usd", label: "priced USD", points: points([0.0006, 0.25]) }],
      format: (value) => `$${value.toFixed(2)}`,
      exact: (value) => `$${value}`
    });
    expect(html(cost)).toContain("<td>$0.0006</td>");
  });

  it("has a legend that tells series apart by dash pattern as well as colour", () => {
    const markup = html(chart({
      id: "tokens",
      series: ["a", "b", "c", "d"].map((id, index) => ({ id, label: `series ${id}`, points: points([index, index + 1, index + 2]) }))
    }));
    const legend = /<ul[^>]*data-legend[^>]*>(.*?)<\/ul>/.exec(markup)?.[1] ?? "";
    for (const id of ["a", "b", "c", "d"]) expect(textOf(legend)).toContain(`series ${id}`);
    const dash = (tag: string) => /stroke-dasharray:\s*([^;"]+)/.exec(tag)?.[1]?.trim();
    const lineDashes = seriesPaths(markup).map(dash);
    expect(new Set(lineDashes).size).toBe(4);
    const swatchDashes = tags(legend, /<line[^>]*>/g).map(dash);
    expect(swatchDashes).toEqual(lineDashes);
    const colours = seriesPaths(markup).map((tag) => /stroke:\s*([^;"]+)/.exec(tag)?.[1]);
    expect(new Set(colours).size).toBe(4);
    for (const colour of colours) expect(colour).toMatch(/^var\(--/);
  });

  it("is an image labelled by a visually hidden summary", () => {
    const markup = html(chart());
    const svg = tags(markup, /<svg[^>]*role="img"[^>]*>/g);
    expect(svg).toHaveLength(1);
    const id = attr(svg[0]!, "aria-labelledby");
    expect(id).toBeTruthy();
    const summary = new RegExp(`<p[^>]*class="sr-only"[^>]*id="${id!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*>([^<]*)</p>|<p[^>]*id="${id!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*class="sr-only"[^>]*>([^<]*)</p>`).exec(markup);
    expect(summary?.[1] ?? summary?.[2]).toBe("Latency over 6 hours; p95 peaked at 1000 ms.");
  });

  it("gives two charts on one page different summary ids", () => {
    const markup = renderToStaticMarkup(<><LineChart chart={chart()} /><LineChart chart={chart({ id: "runs" })} /></>);
    const ids = tags(markup, /<svg[^>]*role="img"[^>]*>/g).map((tag) => attr(tag, "aria-labelledby"));
    expect(new Set(ids).size).toBe(2);
  });

  it("carries every point in a visually hidden data table", () => {
    const markup = html(chart());
    const table = /<div class="sr-only"><table>(.*?)<\/table>/.exec(markup)?.[1] ?? "";
    expect(table).not.toBe("");
    const rows = tags(table, /<tr>.*?<\/tr>/g).filter((row) => row.includes("<td"));
    expect(rows).toHaveLength(6);
    expect(textOf(table)).toContain("p50");
    expect(textOf(table)).toContain("p95");
    for (const value of ["100 ms", "200 ms", "400 ms", "500 ms", "600 ms", "120 ms", "250 ms", "900 ms", "1000 ms", "800 ms"]) {
      expect(textOf(table)).toContain(value);
    }
    expect(textOf(rows[2]!)).toContain("No data");
  });

  it("says there is no data when every bucket is empty, and still draws the axis", () => {
    const markup = html(chart({ series: [{ id: "p50", label: "p50", points: points([null, null, null]) }] }));
    expect(textOf(markup)).toContain("No data in this range");
    expect(pointMarks(markup)).toHaveLength(0);
    expect(tags(markup, /<line[^>]*data-axis="x"[^>]*>/g)).toHaveLength(1);
    expect(markup).not.toMatch(/NaN|Infinity/);
  });

  it("says there is no data when the chart has no series at all", () => {
    const markup = html(chart({ series: [] }));
    expect(textOf(markup)).toContain("No data in this range");
    expect(markup).not.toMatch(/NaN|Infinity/);
  });

  it("draws an isolated point as a visible dot in a long series", () => {
    const isolated = html(chart({ series: [{ id: "runs", label: "runs", points: points([...Array(60).fill(1), null, 5, null, ...Array(60).fill(1)]) }] }));
    const visible = tags(isolated, /<path[^>]*data-point="visible"[^>]*>/g);
    expect(visible).toHaveLength(1);
  });

  it("keeps every attribute a finite number for huge, zero and negative values", () => {
    for (const values of [[0, 0, 0], [0, 1e308, Number.MAX_VALUE], [-Number.MAX_VALUE, Number.MAX_VALUE], [Number.POSITIVE_INFINITY, Number.NaN, 2], [1e-300, 2e-300]]) {
      const markup = html(chart({ series: [{ id: "x", label: "x", points: points(values) }], format: (value) => `${value}` }));
      const attributes = [...markup.matchAll(/\s(?:d|x1|x2|y1|y2|viewBox|style)="([^"]*)"/g)].map((match) => match[1]);
      for (const value of attributes) expect(value).not.toMatch(/NaN|Infinity/);
    }
  });

  it("names its live read-out before a bucket is chosen", () => {
    const markup = html(chart());
    const plot = tags(markup, /<div[^>]*data-testid="monitor-plot-latency"[^>]*>/g)[0] ?? "";
    expect(attr(plot, "tabindex")).toBe("0");
    const readout = /<div[^>]*data-testid="monitor-readout-latency"[^>]*>(.*?)<\/div>/.exec(markup);
    expect(readout).not.toBeNull();
    expect(attr(plot, "aria-describedby")).toBe(attr(readout![0], "id"));
    expect(attr(readout![0], "aria-live")).toBe("polite");
    expect(readout![1]).toBe("");
    expect(markup).not.toContain("data-crosshair");
  });

  it("draws one crosshair at the chosen bucket and reads out every series there in text, with no data for a gap", () => {
    const markup = renderToStaticMarkup(<LineChart chart={chart()} at={3} onAt={() => undefined} />);
    const lines = tags(markup, /<line[^>]*data-crosshair[^>]*>/g);
    expect(lines).toHaveLength(1);
    expect(attr(lines[0]!, "x1")).toBe("583.33");
    expect(attr(lines[0]!, "x2")).toBe("583.33");
    const readout = readoutText(markup);
    expect(readout).toContain("May 1, 03:00 – May 1, 04:00 (UTC)");
    expect(readout).toContain("p50: 400 ms");
    expect(readout).toContain("p95: 900 ms");
    const gap = readoutText(renderToStaticMarkup(<LineChart chart={chart()} at={2} />));
    expect(gap).toContain("p50: no data");
  });

  it("reads out the model's own lines when the chart has them, and says when the bucket is partial", () => {
    const subject = chart({ readout: points([1, 2, 3, 4, 5, 6]).map((point, index) => ({
      start: point.start, end: point.end, partial: index === 5, empty: index === 1,
      lines: index === 1 ? [{ label: "Latency", value: "no runs" }] : [{ label: "p50", value: "1 s" }]
    })) });
    const text = (at: number) => readoutText(renderToStaticMarkup(<LineChart chart={subject} at={at} />));
    expect(text(1)).toContain("Latency: no runs");
    expect(text(5)).toContain("partial");
    expect(text(0)).not.toContain("partial");
  });

  it("draws a partial bucket apart from the line, shaded, so it does not read as a drop, and says why", () => {
    const series = points([5, 6, 1]).map((point, index) => ({ ...point, partial: index === 2 }));
    const subject = chart({ id: "runs", series: [{ id: "runs", label: "Runs", points: series }], partialNote: "May 1, 02:00–03:00 UTC is partial." });
    const markup = html(subject);
    const main = attr(seriesPaths(markup)[0]!, "d") ?? "";
    expect(main).not.toContain("833.33 ");
    const partial = tags(markup, /<path[^>]*data-series-partial="runs"[^>]*>/g);
    expect(partial).toHaveLength(1);
    expect(attr(partial[0]!, "d")).toMatch(/^M833[.]33 [0-9.]+L500 [0-9.]+$/);
    expect(tags(markup, /<rect[^>]*data-partial-band[^>]*>/g)).toHaveLength(1);
    expect(textOf(markup)).toContain("May 1, 02:00–03:00 UTC is partial.");
  });

  it("uses the chart's own scale and states it, with each series' window mean as a reference line", () => {
    const subject = chart({
      id: "feedback", title: "Feedback", unit: "mean score", format: (value) => value.toFixed(2),
      scale: { low: 0, high: 1, ticks: [0, 0.25, 0.5, 0.75, 1] }, axis: "Mean score per bucket, on a 0 to 1 axis",
      series: [
        { id: "helpful", label: "helpful", points: points([0.5, 1, 0.75]), mean: 0.8, detail: "window mean 0.80 over 5 scores" },
        { id: "tone", label: "tone", points: points([0.25, null, 0.5]), mean: 0.4, detail: "window mean 0.40 over 2 scores" }
      ]
    });
    const markup = html(subject);
    expect(ticks(markup, "y")).toEqual(["0.00", "0.25", "0.50", "0.75", "1.00"]);
    expect(textOf(/<[a-z]+[^>]*data-testid="monitor-axis-feedback"[^>]*>(.*?)<\/[a-z]+>/.exec(markup)?.[1] ?? "")).toBe("Mean score per bucket, on a 0 to 1 axis");
    const means = tags(markup, /<line[^>]*data-mean="[^"]*"[^>]*>/g);
    expect(means.map((line) => [attr(line, "data-mean"), attr(line, "y1")])).toEqual([["helpful", "20"], ["tone", "60"]]);
    expect(textOf(markup)).toContain("window mean 0.80 over 5 scores");
  });
});

describe("LineChart read-out on a narrow column", () => {
  it("lets a long read-out and axis words wrap between items instead of running past the chart", () => {
    const markup = renderToStaticMarkup(<LineChart chart={chart({ axis: "A long sentence about the axis" })} at={0} />);
    const readout = /<div[^>]*data-testid="monitor-readout-latency"[^>]*>/.exec(markup)![0];
    expect(readout).toMatch(/overflow-wrap:anywhere/);
    expect(readout).toMatch(/min-width:0/);
    expect(readout).toMatch(/max-width:min[(]264px, 100%[)]/);
    expect(readoutText(markup)).toContain("p50: 100 ms");
    expect(readoutText(markup)).toContain("p95: 120 ms");
    expect(/<p[^>]*data-testid="monitor-axis-latency"[^>]*>/.exec(markup)![0]).toMatch(/overflow-wrap:anywhere/);
  });
});
