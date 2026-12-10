// @vitest-environment jsdom
import { resolve } from "node:path";
import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import axe from "axe-core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tabStops } from "../app/useModalFocus.js";
import { LineChart, MonitorChartGrid } from "./LineChart.js";
import { monitorCharts, type MonitorChart } from "./monitor-model.js";

const fixture = JSON.parse(readFileSync(resolve("../studio-protocol/fixtures/run-analytics.json"), "utf8")) as StudioRunAnalytics;
const hour = 3_600_000;
const HOUR_START = Date.parse("2026-05-01T00:00:00Z");
const points = (values: readonly (number | null)[], start = HOUR_START, step = hour) => values.map((value, index) => ({
  start: new Date(start + index * step).toISOString(), end: new Date(start + (index + 1) * step).toISOString(), value
}));
const series = (id: string, values: readonly (number | null)[]) => ({ id, label: id, points: points(values) });
const chart = (id: MonitorChart["id"], drawn: MonitorChart["series"]): MonitorChart => ({ id, title: id, unit: "units", series: drawn, format: String, summary: id });
const html = (node: React.ReactElement) => new DOMParser().parseFromString(renderToStaticMarkup(node), "text/html");

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const plot = (id: string) => container.querySelector<HTMLDivElement>(`[data-testid="monitor-plot-${id}"]`)!;
const key = (node: HTMLElement, name: string) => act(() => { node.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });

describe("Monitor chart reading", () => {
  it("names each figure by its chart title without appending the unit", () => {
    act(() => root.render(<MonitorChartGrid charts={monitorCharts(fixture)} />));
    axe.setup();
    try {
      const { getRole } = axe.commons.aria as typeof axe.commons.aria & { getRole: (node: Element) => string | null };
      const figures = [...container.querySelectorAll("*")].filter((node) => getRole(node) === "figure");
      expect(figures.map((figure) => axe.commons.text.accessibleText(figure)))
        .toEqual(["Runs", "Error rate", "Latency", "Tokens", "Cost", "Feedback"]);
    } finally {
      axe.teardown();
    }
  });

  it("places one live tooltip inside the active plot, with the bucket once and a dash on each series row", () => {
    const charts = [chart("runs", [series("Runs", [1, 2, 3])]), chart("tokens", [series("Input", [3, 4, 5]), series("Output", [1, 1, 2])])];
    act(() => root.render(<MonitorChartGrid charts={charts} />));
    act(() => plot("tokens").focus());
    const tooltip = plot("tokens").querySelector('[role="tooltip"]')!;
    expect(tooltip.getAttribute("style")).toContain("position: absolute");
    expect(tooltip.getAttribute("aria-live")).toBe("polite");
    expect(tooltip.querySelectorAll("[data-readout-bucket]")).toHaveLength(1);
    expect(tooltip.querySelectorAll("li svg line")).toHaveLength(2);
    expect(tooltip.querySelector("li:nth-child(2)")?.textContent).toContain("Output: 2");
    expect(container.querySelectorAll("[data-crosshair]")).toHaveLength(2);
    expect(container.querySelectorAll('[role="tooltip"]')).toHaveLength(1);
    expect(container.textContent?.match(/use the arrow keys/g)).toHaveLength(1);
  });

  it("draws dense Runs and sparse Tokens as bars and aligns the bucket centers with line charts", () => {
    const dense = chart("runs", [series("runs", Array.from({ length: 60 }, (_, index) => index + 1))]);
    const sparse = chart("tokens", [series("input", [4, 0, 0, 0, 0, 8])]);
    const other = chart("cost", [series("cost", [1, 2, 3, 4, 5, 6])]);
    expect(html(<LineChart chart={dense} />).querySelectorAll("[data-bar]")).toHaveLength(60);
    const marks = html(<><LineChart chart={sparse} at={2} /><LineChart chart={other} at={2} /></>);
    expect(marks.querySelectorAll("[data-bar]")).toHaveLength(2);
    const crosshairs = [...marks.querySelectorAll("[data-crosshair]")];
    expect(crosshairs[0]?.getAttribute("x1")).toBe(crosshairs[1]?.getAttribute("x1"));
  });

  it("keeps each fixed token and percentile swatch when the series order changes", () => {
    for (const subject of monitorCharts(fixture).filter(({ id }) => id === "tokens" || id === "latency")) {
      const swatches = (spec: MonitorChart) => new Map([...html(<LineChart chart={spec} />).querySelectorAll("[data-legend] li")]
        .map((item) => [item.textContent, item.querySelector("line")?.getAttribute("style")]));
      const initial = swatches(subject);
      expect(initial.size).toBe(subject.series.length);
      expect(new Set(initial.values()).size).toBe(subject.series.length);
      expect(swatches({ ...subject, series: [...subject.series].reverse() })).toEqual(initial);
    }
  });

  it("matches each short split bar to its legend and bucket read-out by colour, dash and group label", () => {
    const groups = ["Triage", "Review", "Routes", "Search", "Billing"].map((label, index) => ({ ...series(label, [index + 1]), colour: index + 5 }));
    const subject = { ...chart("runs", groups), split: true };
    const markup = html(<LineChart chart={subject} at={0} />);
    const bars = [...markup.querySelectorAll<SVGRectElement>("[data-bar]")];
    const legend = [...markup.querySelectorAll<SVGLineElement>("[data-legend] li svg line")];
    const readout = [...markup.querySelectorAll<SVGLineElement>('[role="tooltip"] li svg line')];
    const signature = (mark: SVGElement) => [mark.style.stroke, mark.style.strokeDasharray];
    expect(bars.map((bar) => bar.dataset.bar)).toEqual(groups.map(({ id }) => id));
    expect(new Set(bars.map((bar) => bar.style.fill)).size).toBe(groups.length);
    expect(new Set(bars.map((bar) => bar.style.strokeDasharray)).size).toBe(groups.length);
    expect(bars.map(signature)).toEqual(legend.map(signature));
    expect(bars.map(signature)).toEqual(readout.map(signature));
    expect(bars.map((bar) => bar.style.fill)).toEqual(bars.map((bar) => bar.style.stroke));
    expect([...markup.querySelectorAll("[data-bar-label]")].map((label) => label.textContent)).toEqual(groups.map(({ label }) => label));
    const filtered = html(<LineChart chart={{ ...subject, series: [groups[4]!, groups[0]!] }} />);
    const filteredBars = [...filtered.querySelectorAll<SVGRectElement>("[data-bar]")];
    expect(filteredBars.map(signature)).toEqual([signature(bars[4]!), signature(bars[0]!)]);
  });

  it("labels only round bucket starts in the chosen clock", () => {
    const start = Date.parse("2026-05-01T00:30:00Z");
    const subject = chart("runs", [{ id: "runs", label: "Runs", points: points(Array(120).fill(1), start) }]);
    const markup = html(<LineChart chart={subject} zone="Asia/Kolkata" />);
    const ticks = [...markup.querySelectorAll('[data-tick="x"]')].map((item) => item.textContent);
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks.every((tick) => /(?:May \d+)(?:, 00:00)?/.test(tick ?? "") && !/\d\d:(?!00)/.test(tick ?? ""))).toBe(true);
    expect(ticks.every((tick) => !/\b(?!00)\d\d:00\b/.test(tick ?? ""))).toBe(true);
  });

  it("focuses the newest populated bucket, roves through plots, clears the bucket on the first Escape and leaves the next for the sheet", () => {
    const charts = [chart("runs", [series("Runs", [1, 2, 0, 0])]), chart("latency", [series("p95", [5, 6, null, null])])];
    act(() => root.render(<MonitorChartGrid charts={charts} />));
    expect(container.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    act(() => plot("runs").focus());
    expect(plot("runs").querySelector('[role="tooltip"] li')?.textContent).toContain("Runs: 2");
    key(plot("runs"), "ArrowDown");
    expect(document.activeElement).toBe(plot("latency"));
    expect(container.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
    expect(plot("latency").querySelector('[role="tooltip"] li')?.textContent).toContain("p95: 6");
    key(plot("latency"), "Home");
    expect(plot("latency").querySelector('[role="tooltip"] li')?.textContent).toContain("p95: 5");
    key(plot("latency"), "ArrowRight");
    expect(plot("latency").querySelector('[role="tooltip"] li')?.textContent).toContain("p95: 6");
    key(plot("latency"), "End");
    expect(plot("latency").querySelector('[role="tooltip"] li')?.textContent).toContain("p95: no data");
    key(plot("latency"), "ArrowUp");
    expect(document.activeElement).toBe(plot("runs"));
    const escaped = vi.fn();
    container.addEventListener("keydown", escaped);
    key(plot("runs"), "Escape");
    expect(escaped.mock.calls[0]?.[0].defaultPrevented).toBe(true);
    key(plot("runs"), "Escape");
    expect(escaped.mock.calls[1]?.[0].defaultPrevented).toBe(false);
  });

  it("draws equal latency percentiles at their actual values and distinguishes their marks with rings", () => {
    const data = structuredClone(fixture);
    const latency = monitorCharts({ ...data, buckets: [...data.buckets, { ...data.buckets[0]!, start: "2026-05-03T00:00:00.000Z", end: "2026-05-04T00:00:00.000Z" }],
      window: { ...data.window, until: "2026-05-04T00:00:00.000Z" } }, new Date("2026-05-03T12:00:00Z"))[2]!;
    const markup = html(<LineChart chart={latency} at={0} />);
    for (const id of ["p50", "p95", "p99"]) {
      expect(markup.querySelector(`[data-series="${id}"]`)?.getAttribute("d")).toBe("M166.67 20L500 72");
      expect(markup.querySelector(`[data-series-partial="${id}"]`)?.getAttribute("d")).toBe("M833.33 20L500 72");
    }
    const dot = markup.querySelector<SVGPathElement>('path[data-point][d="M166.67 20h0"]');
    const rings = [...markup.querySelectorAll<SVGCircleElement>('circle[data-point][cy="20%"]')]
      .filter((ring) => Number.parseFloat(ring.getAttribute("cx") ?? "") < 20);
    expect(dot?.style.stroke).toBe(markup.querySelector<SVGPathElement>('[data-series="p99"]')?.style.stroke);
    expect(rings).toHaveLength(2);
    for (const ring of rings) {
      expect(Number.parseFloat(ring.getAttribute("cx")!)).toBeCloseTo(16.667, 3);
      expect(ring.style.fill).toBe("none");
    }
    expect(rings.map((ring) => Number(ring.getAttribute("r")))).toEqual([7.5, 10.5]);
    expect(rings.map((ring) => ring.style.stroke)).toEqual(["p95", "p50"].map((id) =>
      markup.querySelector<SVGPathElement>(`[data-series="${id}"]`)?.style.stroke));
    expect(markup.querySelector('[role="tooltip"]')?.textContent).toContain("p95 = p99");
    expect([...markup.querySelectorAll('[data-tick="y"]')].map((tick) => tick.textContent)).toEqual(["0 s", "0.5 s", "1 s", "1.5 s"]);
  });

  it("keeps coincident split lines centered and shows both series with a dot and ring", () => {
    const groups = [{ ...series("Second", [2, 0, 1]), colour: 1 }, { ...series("First", [1, 0, 2]), colour: 0 }];
    const markup = html(<LineChart chart={{ ...chart("errors", groups), split: true }} />);
    const dot = markup.querySelector<SVGPathElement>('path[data-point][d="M500 100h0"]');
    const ring = markup.querySelector<SVGCircleElement>('circle[data-point][cx="50%"][cy="100%"]');
    expect(ring).not.toBeNull();
    expect(dot?.style.stroke).toBe(markup.querySelector<SVGPathElement>('[data-series="Second"]')?.style.stroke);
    expect(ring?.style.stroke).toBe(markup.querySelector<SVGPathElement>('[data-series="First"]')?.style.stroke);
    expect([...markup.querySelectorAll("[data-legend] li")].map((item) => item.textContent)).toEqual(["Second", "First"]);
  });

  it("clips the accessible data table without widening the chart", () => {
    const longLabel = "A long split label with room for more words";
    const subject = chart("runs", [series(longLabel, [1, 2, 3])]);
    const markup = html(<LineChart chart={subject} />);
    expect(markup.querySelector("div.sr-only > table th:nth-child(2)")?.textContent).toBe(longLabel);
  });

  it("uses one fixed y-label width for different units", () => {
    const marks = html(<><LineChart chart={chart("runs", [series("runs", [1, 2, 3])])} /><LineChart chart={{ ...chart("cost", [series("cost", [1, 2, 3])]), format: (value) => `$${value}.00005` }} /></>);
    const widths = [...marks.querySelectorAll<HTMLElement>("[data-monitor-plot]")].map((node) => node.parentElement!.style.gridTemplateColumns);
    expect(widths[0]).toBeTruthy();
    expect(widths[0]).toBe(widths[1]);
  });

  it("keeps a local legend for a one-series split and exposes the latency percentile picker", () => {
    const group = fixture.buckets[0]!.groups[0]!;
    const split = { by: "entry", keys: [group.key] } as const;
    const charts = monitorCharts(fixture, undefined, split, "p50");
    const latency = charts[2]!;
    expect(latency.title).toBe("Latency p50");
    expect(latency.series[0]?.points[0]?.value).toBe(group.latency.p50Ms);
    expect(charts[3]?.title).toBe("Tokens (input + output)");
    expect(charts[3]?.series[0]?.points[0]?.value).toBe(group.tokens.input + group.tokens.output);
    expect(monitorCharts(fixture, undefined, split)[2]?.title).toBe("Latency p95");
    const select = vi.fn();
    const shown = vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue({ length: 1 } as DOMRectList);
    try {
      act(() => root.render(<MonitorChartGrid charts={charts} onLatencyPercentile={select} />));
      expect(container.querySelector('[data-testid="monitor-chart-latency"] [data-legend] li')?.textContent).toContain(group.key);
      expect(tabStops(container)).toEqual([plot("runs")]);
      act(() => plot("latency").focus());
      key(plot("latency"), "l");
      const picked = container.querySelector<HTMLElement>('[role="radio"][aria-checked="true"]')!;
      expect(document.activeElement).toBe(picked);
      expect(picked.textContent).toBe("p50");
      expect(tabStops(container)).toEqual([picked]);
      key(picked, "ArrowLeft");
      expect(select).toHaveBeenCalledWith("p99");
      expect(document.activeElement?.textContent).toBe("p99");
      key(document.activeElement as HTMLElement, "Enter");
      expect(document.activeElement).toBe(plot("latency"));
      expect(tabStops(container)).toEqual([plot("latency")]);
    } finally {
      shown.mockRestore();
    }
  });

  it("draws short split windows as grouped bars and suggests Hour", () => {
    const subject = chart("errors", [series("one", [50]), series("two", [50])]);
    const markup = html(<LineChart chart={subject} />);
    const bars = [...markup.querySelectorAll("[data-bar]")];
    expect(bars).toHaveLength(2);
    expect(bars[0]!.getAttribute("x")).not.toBe(bars[1]!.getAttribute("x"));
    expect(markup.querySelectorAll("[data-series]")).toHaveLength(0);
    expect(markup.body.textContent).toContain("Pick Hour to see a line");
  });

  it("uses three significant digits for small plotted cost, but keeps exact values in the data table", () => {
    const data = { ...fixture, buckets: fixture.buckets.map((bucket) => ({ ...bucket, total: { ...bucket.total, cost: { ...bucket.total.cost, usd: 0.0278482 } } })) };
    const cost = monitorCharts(data)[4]!;
    const markup = html(<LineChart chart={cost} at={0} />);
    expect(markup.querySelector('[role="tooltip"]')?.textContent).toContain("$0.0278");
    expect(markup.querySelector('[role="tooltip"]')?.textContent).not.toContain("$0.0278482");
    expect(markup.querySelector("table")?.textContent).toContain("$0.0278482");
    expect(cost.format(0.00012345)).toBe("$0.000123");
  });
});
