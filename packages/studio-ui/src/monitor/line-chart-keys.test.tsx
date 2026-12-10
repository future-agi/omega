// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorChartGrid } from "./LineChart.js";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";
import type { MonitorChart, MonitorQuery } from "./monitor-model.js";

const fixture = JSON.parse(readFileSync(resolve("../studio-protocol/fixtures/run-analytics.json"), "utf8")) as StudioRunAnalytics;
vi.mock("./useRunAnalytics.js", () => ({
  useRunAnalytics: (query: MonitorQuery) => ({ load: { kind: "ready", data: fixture, query }, retry: vi.fn() })
}));

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  resetMonitorSession();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const find = <T extends HTMLElement = HTMLElement>(selector: string) => container.querySelector<T>(selector)!;
const byId = <T extends HTMLElement = HTMLElement>(id: string) => find<T>(`[data-testid="${id}"]`);
const key = (target: HTMLElement, name: string) => act(() => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
});

function SheetHost() {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" data-testid="open-monitor" onClick={() => setOpen(true)}>Monitor</button>
    {open && <MonitorSheet close={() => setOpen(false)} />}
  </>;
}

function openSheet() {
  act(() => root.render(<SheetHost />));
  const opener = byId("open-monitor");
  act(() => { opener.focus(); opener.click(); });
  return opener;
}

it("releases the held bucket on Escape, then closes the Monitor on the second Escape", () => {
  const opener = openSheet();
  const runs = byId("monitor-plot-runs");
  act(() => runs.focus());
  key(runs, "Enter");
  expect(find("#monitor-chart-hint").textContent).toContain("Escape on a chart without a hold closes Monitor.");
  expect(container.querySelectorAll("[data-held-band]").length).toBeGreaterThan(1);
  expect(find('[role="tooltip"]')).not.toBeNull();

  key(runs, "Escape");
  expect(byId("monitor-sheet")).not.toBeNull();
  expect(document.activeElement).toBe(runs);
  expect(container.querySelectorAll("[data-crosshair]")).toHaveLength(0);
  expect(find('[role="tooltip"]')).toBeNull();

  key(runs, "Escape");
  expect(byId("monitor-sheet")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("returns focus from the latency picker to the chart on Escape without closing the Monitor", () => {
  openSheet();
  const split = byId<HTMLSelectElement>("monitor-by");
  act(() => { split.value = "entry"; split.dispatchEvent(new Event("change", { bubbles: true })); });
  const latency = byId("monitor-plot-latency");
  act(() => latency.focus());
  key(latency, "l");
  const radio = find('[aria-label="Latency percentile"] [aria-checked="true"]');
  expect(document.activeElement).toBe(radio);

  key(radio, "Escape");
  expect(byId("monitor-sheet")).not.toBeNull();
  expect(document.activeElement).toBe(latency);
  expect(radio.tabIndex).toBe(-1);
  expect(radio.getAttribute("aria-checked")).toBe("true");
  expect(find('[role="tooltip"]')).toBeNull();

  key(latency, "Escape");
  expect(byId("monitor-sheet")).toBeNull();
});

it.each([
  ["Mar 7", "Mar 8", "Mar 9", "2026-03-07T05:00:00Z", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z", 23, "-05:00", "-04:00"],
  ["Oct 31", "Nov 1", "Nov 2", "2026-10-31T04:00:00Z", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z", 25, "-04:00", "-05:00"]
])("keeps %s short and reads %s with its clock-change duration and zone", (ordinary, change, next, start, middle, end, hours, fromOffset, toOffset) => {
  const zone = "America/New_York";
  const chart: MonitorChart = {
    id: "runs", title: "Runs", unit: "runs", zone, bucket: "day", format: String, summary: "Runs by day",
    series: [{ id: "runs", label: "Runs", points: [{ start, end: middle, value: 1 }, { start: middle, end, value: 2 }] }]
  };
  act(() => root.render(<MonitorChartGrid charts={[chart]} />));
  const runs = byId("monitor-plot-runs");
  act(() => runs.focus());
  const longLabel = `${change} (${hours} hours, ${zone})`;
  expect(find('[role="tooltip"] [data-readout-bucket]').textContent).toBe(`${change}, 00:00 UTC${fromOffset} – ${next}, 00:00 UTC${toOffset} (${hours} hours, ${zone})`);
  key(runs, "Home");
  expect(find('[role="tooltip"] [data-readout-bucket]').textContent).toBe(`${ordinary}, 00:00 – ${change}, 00:00 (${zone})`);
  expect([...container.querySelectorAll('tbody th[scope="row"]')].map((row) => row.textContent)).toEqual([ordinary, longLabel]);
  expect([...container.querySelectorAll('[data-tick="x"]')].map((tick) => tick.textContent)).toEqual([ordinary, change]);
});

it("distinguishes two five-minute buckets whose start and end clocks repeat", () => {
  const chart: MonitorChart = {
    id: "runs", title: "Runs", unit: "runs", zone: "America/New_York", bucket: "5m", format: String, summary: "Runs by 5 minutes",
    series: [{ id: "runs", label: "Runs", points: [
      { start: "2026-11-01T05:05:00Z", end: "2026-11-01T05:10:00Z", value: 1 },
      { start: "2026-11-01T06:05:00Z", end: "2026-11-01T06:10:00Z", value: 2 }
    ] }]
  };
  act(() => root.render(<MonitorChartGrid charts={[chart]} />));
  const runs = byId("monitor-plot-runs");
  act(() => runs.focus());
  const readout = () => find('[role="tooltip"] [data-readout-bucket]').textContent;
  expect(readout()).toBe("Nov 1, 01:05 UTC-05:00 – Nov 1, 01:10 UTC-05:00 (America/New_York)");
  key(runs, "Home");
  expect(readout()).toBe("Nov 1, 01:05 UTC-04:00 – Nov 1, 01:10 UTC-04:00 (America/New_York)");
});

it.each([["runs", "Enter"], ["runs", " "], ["latency", "Enter"], ["latency", " "]])("holds and releases the focused %s bucket with %j", (chart, activation) => {
  openSheet();
  const plot = byId(`monitor-plot-${chart}`);
  act(() => plot.focus());
  key(plot, "Home");
  const interval = find('[role="tooltip"] [data-readout-bucket]').textContent;

  key(plot, activation);
  expect(document.activeElement).toBe(plot);
  expect(find("[data-held-band]")).not.toBeNull();
  expect(find("[data-held-actions]").textContent).toContain("Held:");
  expect(find('[role="tooltip"] [data-readout-bucket]').textContent).toBe(interval);
  expect(find('[aria-label="Clear held bucket"]')).not.toBeNull();

  key(plot, activation);
  expect(find("[data-held-band]")).toBeNull();
  expect(find('[aria-label="Clear held bucket"]')).toBeNull();
});

it("uses Escape off the charts to return to the first plot and then to the last focused plot", () => {
  const opener = openSheet();
  const close = byId("monitor-close");
  const runs = byId("monitor-plot-runs");
  const errors = byId("monitor-plot-errors");
  const filter = byId("monitor-by");
  expect(document.activeElement).toBe(close);
  key(close, "Escape");
  expect(document.activeElement).toBe(runs);
  key(runs, "ArrowDown");
  expect(document.activeElement).toBe(errors);
  act(() => filter.focus());
  key(filter, "Escape");
  expect(document.activeElement).toBe(errors);
  expect(byId("monitor-sheet")).not.toBeNull();
  key(errors, "Escape");
  expect(byId("monitor-sheet")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("dismisses open cost details before a hold, then returns to the chart before closing", () => {
  const opener = openSheet();
  const runs = byId("monitor-plot-runs");
  const cost = byId("monitor-cost-info");
  const filter = byId("monitor-by");
  act(() => runs.click());
  expect(find("[data-held-band]")).not.toBeNull();
  act(() => { cost.focus(); cost.click(); filter.focus(); });

  key(filter, "Escape");
  expect(cost.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(cost);
  expect(find("[data-held-band]")).not.toBeNull();
  key(cost, "Escape");
  expect(find("[data-held-band]")).toBeNull();
  expect(document.activeElement).toBe(cost);
  key(cost, "Escape");
  expect(document.activeElement).toBe(runs);
  key(runs, "Escape");
  expect(byId("monitor-sheet")).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it("still closes on a backdrop click", () => {
  const opener = openSheet();
  act(() => byId("monitor-sheet").parentElement!.click());
  expect(byId("monitor-sheet")).toBeNull();
  expect(document.activeElement).toBe(opener);
});
