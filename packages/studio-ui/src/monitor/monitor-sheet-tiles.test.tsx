import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { MonitorQuery } from "./monitor-model.js";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";
import type { MonitorLoad } from "./useRunAnalytics.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useRunAnalytics.js", () => ({ useRunAnalytics: (query: MonitorQuery) => { state.asked = query; return { load: state.load, retry: vi.fn() }; } }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const query = { ...fixture.window, by: "entry" as const, zone: undefined };
const state: { load: MonitorLoad; asked?: MonitorQuery } = { load: { kind: "ready", query, data: fixture } };
const mount = () => new ActionHost(() => <MonitorSheet close={() => {}} />);
const control = (host: ActionHost, id: string) => controls(host.tree, id)[0];
const markup = (host: ActionHost, id: string) => renderToStaticMarkup(<>{control(host, id)}</>);
const words = (host: ActionHost, id: string) => markup(host, id).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

beforeEach(() => { resetMonitorSession(); state.load = { kind: "ready", query, data: fixture }; });

it("keeps the cost caveat and precision within the Cost tile", () => {
  const host = mount();
  expect(control(host, "monitor-notices")).toBeUndefined();
  expect(control(host, "monitor-precision")).toBeUndefined();
  expect(markup(host, "monitor-cost-info")).toContain('aria-expanded="false"');
  click(host, "monitor-cost-info");
  expect(markup(host, "monitor-cost-info")).toContain('aria-expanded="true"');
  expect(words(host, "monitor-stat-cost")).toContain("Cost shows priced calls only: 1 call unpriced (local-example: no price).");
  expect(words(host, "monitor-stat-cost")).toContain("$0.0006");
  host.unmount();
});

it("says what the tokens are made of when a model reported thinking tokens, and not otherwise", () => {
  const tokens = { ...fixture.total.tokens, input: 11092, output: 653, reasoning: 277, total: 12022 };
  state.load = { kind: "ready", query, data: { ...fixture, total: { ...fixture.total, tokens } } };
  let host = mount();
  expect(words(host, "monitor-stat-tokens")).toBe("Tokens 12,022 11,092 input, 653 output, 277 thinking");
  host.unmount();
  state.load = { kind: "ready", query, data: { ...fixture, total: { ...fixture.total, tokens: { ...tokens, reasoning: 0, total: 11745 } } } };
  host = mount();
  expect(words(host, "monitor-stat-tokens")).toBe("Tokens 11,745");
  host.unmount();
});

it("pins one clock and announces the chart split rather than the table grouping", () => {
  const host = mount();
  expect(words(host, "monitor-subtitle")).toBe("May 1 – May 3 · UTC");
  expect(words(host, "monitor-subtitle")).not.toContain("your time");
  change(host, "monitor-by", "entry");
  expect(words(host, "monitor-status")).toMatch(/, split by entry\.$/);
  host.unmount();
});

it("labels the latency percentiles and uses matching decimals", () => {
  state.load = { kind: "ready", query, data: { ...fixture, total: { ...fixture.total,
    latency: { timed: 50, p50Ms: 3000, p95Ms: 6400, p99Ms: 8100, maxMs: 9000 } } } };
  const host = mount();
  expect(words(host, "monitor-stat-latency")).toBe("Latency p50 3.0 s p95 6.4 s p99 8.1 s");
  host.unmount();
});

it("keeps the drilled group stroke and latency label, shows a chip, and returns focus to the legend", () => {
  const host = mount();
  change(host, "monitor-by", "entry");
  const barFill = (series: string) => new RegExp(`data-bar="${series}"[^>]*style="fill:([^;]+);`).exec(markup(host, "monitor-plot-runs"))?.[1];
  const plotted = barFill("runs:triage");
  expect(plotted).toBeDefined();
  const legendFocus = vi.fn(), rowFocus = vi.fn();
  const target = (focus: () => void) => ({ dataset: { key: "triage" }, focus });
  const root = (control(host, "monitor-sheet")! as unknown as { ref: { current: unknown } }).ref;
  root.current = { querySelector: () => null, querySelectorAll: (selector: string) => [target(selector.includes("monitor-split-only") ? legendFocus : rowFocus)] };
  click(host, "monitor-split-only", 1);
  expect(words(host, "monitor-stat-latency")).toMatch(/^Latency Slowest run 1\.2 s /);
  expect(barFill("runs")).toBe(plotted);
  expect(words(host, "monitor-controls")).toContain("Entry: triage ×");
  click(host, "monitor-focus-back");
  expect(legendFocus).toHaveBeenCalledOnce();
  expect(rowFocus).not.toHaveBeenCalled();
  expect(control(host, "monitor-focus-chip")).toBeUndefined();
  click(host, "monitor-row-pick", 1);
  click(host, "monitor-focus-chip");
  expect(rowFocus).toHaveBeenCalledOnce();
  expect(control(host, "monitor-focus-chip")).toBeUndefined();
  host.unmount();
});

it("offers the 7-day and 30-day presets from the empty state", () => {
  state.load = { kind: "ready", query, data: { ...fixture, total: { ...fixture.total, runs: 0 } } };
  const host = mount();
  const ask = (id: string) => {
    click(host, id);
    return (Date.parse(state.asked!.until) - Date.parse(state.asked!.since)) / 86_400_000;
  };
  expect(words(host, "monitor-empty")).toContain("No runs in this range.");
  expect(words(host, "monitor-empty")).toContain("Show last 7 days");
  expect(words(host, "monitor-empty")).toContain("Show last 30 days");
  expect(ask("monitor-empty-7d")).toBeCloseTo(7, 0);
  expect(ask("monitor-empty-30d")).toBeCloseTo(30, 0);
  host.unmount();
});

it("puts error detail behind a disclosure and makes a 403 Retry secondary", () => {
  const refused = { kind: "error" as const, query, message: "Ask its owner for access.", detail: "Owner-only configuration detail.", status: 403 };
  state.load = refused;
  const host = mount();
  expect(words(host, "monitor-error")).toContain(refused.message);
  expect(markup(host, "monitor-error")).toMatch(/<details\b[^>]*>\s*<summary[^>]*>Details for the owner<\/summary>.*Owner-only configuration detail\.<\/.*<\/details>/);
  expect(markup(host, "monitor-retry")).toContain('data-variant="secondary"');
  state.load = { ...refused, status: 500, detail: "Server answered 500." } as MonitorLoad;
  host.render();
  expect(words(host, "monitor-error")).toContain("Server answered 500.");
  expect(markup(host, "monitor-retry")).not.toContain('data-variant="secondary"');
  host.unmount();
});

it("renders noninteractive tile and chart frames while the first answer loads", () => {
  state.load = { kind: "loading", query };
  const host = mount();
  expect(markup(host, "monitor-placeholder")).toContain('aria-hidden="true"');
  for (const id of ["runs", "error-rate", "latency", "tokens", "cost"]) expect(control(host, `monitor-stat-${id}`)).toBeDefined();
  for (const id of ["runs", "errors", "latency", "tokens", "cost", "feedback"]) expect(control(host, `monitor-placeholder-${id}`)).toBeDefined();
  expect(control(host, "monitor-plot-runs")).toBeUndefined();
  host.unmount();
});
