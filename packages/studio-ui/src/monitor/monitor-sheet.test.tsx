// The Monitor dialog, report and load states, using a mocked read with the real charts, table and filters.
import { readFileSync } from "node:fs";
import type { StudioInfo, StudioRunAnalytics } from "@omega/studio-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { useModalFocus } from "../app/useModalFocus.js";
import type { MonitorQuery } from "./monitor-model.js";
import type { MonitorLoad } from "./useRunAnalytics.js";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useRunAnalytics.js", () => ({ useRunAnalytics: () => ({ load: state.load, retry: state.retry }) }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => ({ connection: { info: state.info } }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const query: MonitorQuery = { since: fixture.window.since, until: fixture.window.until, bucket: "day", by: "entry", zone: undefined };
const state: { load: MonitorLoad; retry: () => void; narrow: boolean; info?: Pick<StudioInfo, "server" | "deployment"> } = { load: { kind: "loading", query }, retry: vi.fn(), narrow: false };
type Mutable<T> = { -readonly [K in keyof T]: T[K] extends object ? Mutable<T[K]> : T[K] };
const variant = (change: (data: Mutable<StudioRunAnalytics>) => void): StudioRunAnalytics => {
  const data = structuredClone(fixture) as Mutable<StudioRunAnalytics>;
  change(data);
  return data as StudioRunAnalytics;
};
const ready = (data: StudioRunAnalytics): MonitorLoad => ({ kind: "ready", query, data });
const close = vi.fn();
const render = () => renderToStaticMarkup(<MonitorSheet close={close} narrow={state.narrow} />);
const words = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/\s+/g, " ");
const root = (html: string) => /<div[^>]*data-testid="monitor-sheet"[^>]*>/.exec(html)?.[0] ?? "";
const part = (html: string, id: string) => {
  const at = html.indexOf(`data-testid="${id}"`);
  if (at < 0) return "";
  const open = html.lastIndexOf("<", at);
  const tag = /^<([a-z0-9]+)/.exec(html.slice(open))![1]!;
  let depth = 0;
  for (const match of html.slice(open).matchAll(new RegExp(`<(/?)${tag}\\b[^>]*?(/?)>`, "g"))) {
    if (match[2] === "/") continue;
    depth += match[1] === "/" ? -1 : 1;
    if (depth === 0) return html.slice(open, open + match.index! + match[0].length);
  }
  return html.slice(open);
};

beforeEach(() => { resetMonitorSession(); state.load = { kind: "loading", query }; state.narrow = false; delete state.info; close.mockReset(); vi.mocked(state.retry).mockReset(); vi.mocked(useModalFocus).mockReset(); });

describe("the Monitor sheet's frame", () => {
  it("is a modal dialog named by its title, with the window in words, and traps focus with Escape closing it", () => {
    state.load = ready(fixture);
    const html = render();
    expect(root(html)).toMatch(/role="dialog"/);
    expect(root(html)).toMatch(/aria-modal="true"/);
    expect(root(html)).toMatch(/aria-labelledby="monitor-title"/);
    expect(html).toMatch(/<h2[^>]*id="monitor-title"[^>]*>Monitor<\/h2>/);
    expect(words(part(html, "monitor-subtitle")).trim()).toBe("May 1 – May 3 · UTC");
    expect(vi.mocked(useModalFocus)).toHaveBeenCalledTimes(1);
    vi.mocked(useModalFocus).mock.calls[0]![1]!();
    expect(close).toHaveBeenCalledOnce();
  });

  it("shows the window's stat tiles, the six charts in order, the table, the controls and Close", () => {
    state.load = ready(fixture);
    const html = render();
    expect(root(html)).toMatch(/data-state="ready"/);
    expect(words(part(html, "monitor-stat-runs"))).toMatch(/Runs\s*2/);
    expect(words(part(html, "monitor-stat-error-rate"))).toMatch(/Error rate\s*50%/);
    expect(words(part(html, "monitor-stat-latency"))).toMatch(/Latency p50 420\.0 ms p95 1\.2 s p99 1\.2 s/);
    // Three figures take two tile widths, so they read on one line rather than breaking.
    expect(/<div[^>]*data-testid="monitor-stat-latency"[^>]*>/.exec(html)![0]).toMatch(/grid-column:span 2/);
    expect(words(part(html, "monitor-stat-tokens"))).toMatch(/Tokens\s*267/);
    expect(words(part(html, "monitor-stat-cost"))).toMatch(/Cost i <\$0\.01/);
    expect(words(part(html, "monitor-stat-cost-detail")).trim()).toBe("1 unpriced call");
    const charts = [...html.matchAll(/<figure[^>]*data-testid="monitor-chart-([a-z]+)"/g)].map((match) => match[1]);
    expect(charts).toEqual(["runs", "errors", "latency", "tokens", "cost", "feedback"]);
    expect(html).toContain('data-testid="monitor-table"');
    expect(html).toContain('data-testid="monitor-range-24h"');
    expect(html).toContain('data-testid="monitor-by"');
    expect(html).not.toContain('data-testid="monitor-precision"');
    expect(html).toMatch(/<button[^>]*data-testid="monitor-close"[^>]*>Close<\/button>/);
    expect(html).not.toContain('data-testid="monitor-error"');
    expect(html).not.toContain('data-testid="monitor-empty"');
  });

  it("shows the count for many unpriced calls and skips it when all calls are priced", () => {
    state.load = ready(variant((data) => { data.total.cost.unpricedCalls = 3; }));
    expect(words(part(render(), "monitor-stat-cost-detail")).trim()).toBe("3 unpriced calls");
    state.load = ready(variant((data) => { data.total.cost.unpricedCalls = 0; data.total.cost.unpriced = []; }));
    expect(render()).not.toContain('data-testid="monitor-stat-cost-detail"');
    expect(words(part(render(), "monitor-stat-cost"))).toContain("Exact sum of priced calls: $0.0006.");
  });

  it("says what it shows in one status line for screen readers once the answer is read", () => {
    state.load = ready(fixture);
    const html = render();
    expect(html.match(/role="status"/g)).toHaveLength(1);
    const status = part(html, "monitor-status");
    expect(status).toMatch(/role="status"/);
    expect(status).toMatch(/class="sr-only"/);
    expect(words(status).trim()).toBe("Showing 2 runs created May 1 – May 3 UTC, per day, no split.");
    expect(html).not.toContain('data-testid="monitor-loading"');
    state.load = { kind: "error", query, message: "Monitor could not read run analytics. Try again." };
    expect(words(part(render(), "monitor-status")).trim()).toBe("");
  });

  it.each([false, true])("pins an opaque header with the range, zone and Close in the scrolling sheet (phone: %s)", (narrow) => {
    state.narrow = narrow;
    state.load = ready(variant((data) => { data.window.zone = "Europe/London"; }));
    const html = render();
    const head = part(html, "monitor-head");
    expect(root(html)).toMatch(/overflow-y:auto/);
    expect(head).toMatch(/position:sticky/);
    expect(head).toMatch(/background:var\(--surface\)/);
    expect(words(part(head, "monitor-subtitle")).trim()).toBe("May 1, 01:00 – May 3, 01:00 · your time, Europe/London");
    expect(head).toContain('data-testid="monitor-close"');
    expect(head).not.toContain('data-testid="monitor-controls"');
  });

  it("names the deployment in the dialog title if the server reports it", () => {
    state.info = { server: { name: "omega serve", version: "0.0.1" }, deployment: { name: "review-prod", revision: 9 } };
    expect(render()).toMatch(/<h2[^>]*id="monitor-title"[^>]*>Monitor · review-prod<\/h2>/);
    state.info = { ...state.info, deployment: null };
    expect(render()).toMatch(/<h2[^>]*id="monitor-title"[^>]*>Monitor<\/h2>/);
  });

  it("is a wide sheet with two columns of charts on a wide screen", () => {
    state.load = ready(fixture);
    const html = render();
    expect(root(html)).toMatch(/data-layout="wide"/);
    expect(root(html)).toMatch(/width:min\(1200px, calc\(100vw - 32px\)\)/);
    expect(part(html, "monitor-charts")).toMatch(/grid-template-columns:repeat\(auto-fill, minmax\(min\(100%, max\(380px, calc\(50% - 8px\)\)\), 1fr\)\)/);
  });

  it("fills a phone's screen with one column of charts and 44 px controls", () => {
    state.narrow = true;
    state.load = ready(fixture);
    const html = render();
    const sheet = root(html);
    expect(sheet).toMatch(/data-layout="phone"/);
    expect(sheet).toMatch(/inset:0/);
    expect(sheet).toMatch(/border-radius:0/);
    expect(part(html, "monitor-charts")).toMatch(/grid-template-columns:minmax\(0, 1fr\)/);
    expect(html).toMatch(/<button[^>]*data-testid="monitor-close"[^>]*style="[^"]*min-height:44px/);
    for (const button of html.match(/<button[^>]*>/g) ?? []) expect(button).toMatch(/min-height:44px/);
    for (const field of html.match(/<(select|input)[^>]*>/g) ?? []) expect(field).toMatch(/min-height:44px/);
  });
});

describe("the Monitor sheet's states", () => {
  it("says it is reading, with no notices or data plots, before the first answer", () => {
    const html = render();
    expect(root(html)).toMatch(/data-state="loading"/);
    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(part(html, "monitor-status")).not.toMatch(/sr-only/);
    expect(part(html, "monitor-status")).toMatch(/role="status"[^>]*><span data-testid="monitor-loading">Reading run analytics…<\/span>/);
    expect(html).not.toContain('data-testid="monitor-notices"');
    expect(html).not.toContain('data-testid="monitor-chart-runs"');
    expect(html).toContain('data-testid="monitor-range-24h"');
  });

  it("keeps the last answer, dimmed and busy, while the next one is read", () => {
    state.load = { kind: "loading", query, previous: fixture };
    const html = render();
    expect(root(html)).toMatch(/data-state="loading"/);
    expect(words(part(html, "monitor-loading"))).toContain("Figures shown: May 1 – May 3 · UTC");
    // For screen readers alone: a line that is there only while it loads would push the charts down and up again.
    expect(part(html, "monitor-status")).toMatch(/class="sr-only"/);
    expect(words(part(html, "monitor-subtitle")).trim()).toBe("Figures shown: May 1 – May 3 · UTC");
    expect(part(html, "monitor-body")).toMatch(/aria-busy="true"/);
    expect(part(html, "monitor-body")).toMatch(/opacity:0\.5/);
    expect(part(html, "monitor-body")).toContain('data-testid="monitor-chart-runs"');
    // The last answer's caveats stay up with its figures, dimmed the same.
    expect(words(part(html, "monitor-unpriced"))).toContain("Cost shows priced calls only");
    expect(part(html, "monitor-stat-cost")).toContain('data-testid="monitor-unpriced"');
  });

  it("says a window with no runs is empty and how to find some, with the range buttons still there", () => {
    state.load = ready(variant((data) => { data.total.runs = 0; data.read = 0; }));
    const html = render();
    expect(root(html)).toMatch(/data-state="empty"/);
    const empty = words(part(html, "monitor-empty"));
    expect(empty).toContain("No runs in this range.");
    expect(empty).toContain("Choose a longer range, or run an agent and come back.");
    expect(words(part(html, "monitor-status")).trim()).toBe("No runs in this range.");
    expect(html.match(/role="status"/g)).toHaveLength(1);
    expect(html).toContain('data-testid="monitor-range-7d"');
    expect(html).not.toContain('data-testid="monitor-chart-runs"');
  });

  it("shows a failed read as an alert with its message and a Retry that reads again", async () => {
    state.load = { kind: "error", query, message: "Monitor could not read run analytics. Try again." };
    const html = render();
    expect(root(html)).toMatch(/data-state="error"/);
    expect(part(html, "monitor-error")).toMatch(/role="alert"/);
    expect(words(part(html, "monitor-error"))).toContain("Monitor could not read run analytics. Try again.");
    expect(part(html, "monitor-error")).toMatch(/<button[^>]*data-testid="monitor-retry"[^>]*>Retry<\/button>/);
    // Retry goes away once pressed, so focus moves to the status line (focusable by script only) rather than the page.
    expect(html).toMatch(/<p[^>]*role="status"[^>]*tabindex="-1"|<p[^>]*tabindex="-1"[^>]*role="status"/);
    const host = new ActionHost(() => <MonitorSheet close={close} narrow={state.narrow} />);
    await host.settle();
    click(host, "monitor-retry");
    expect(state.retry).toHaveBeenCalledTimes(1);
    click(host, "monitor-close");
    expect(close).toHaveBeenCalledTimes(1);
    host.unmount();
  });

  it("says cost counts priced calls only when some calls are unpriced, naming the model and why", () => {
    state.load = ready(fixture);
    const html = render();
    expect(words(part(html, "monitor-unpriced"))).toContain("Cost shows priced calls only: 1 call unpriced (local-example: no price).");
    expect(part(html, "monitor-stat-cost")).toContain('data-testid="monitor-unpriced"');
    expect(html).not.toContain('data-testid="monitor-notices"');
  });

  it("says when the server cut groups, read only the newest runs, or could not read some runs", () => {
    state.load = ready(variant((data) => {
      data.buckets[0]!.groupsCut = true;
      data.truncated = true; data.read = 5000; data.maxRuns = 5000;
      data.unreadable = 3;
    }));
    const html = render();
    expect(root(html)).toMatch(/data-state="ready"/);
    expect(words(part(html, "monitor-groups-cut")).trim()).toBe(
      "The breakdown is incomplete. The server keeps the 100 groups with the most runs per bucket, so smaller groups were left out of 1 bucket.");
    // The note it points to is under the table.
    expect(words(part(html, "monitor-table-groups-cut"))).toContain("1 bucket had more, so these rows leave some groups out.");
    expect(html.indexOf('data-testid="monitor-table-groups-cut"')).toBeGreaterThan(html.indexOf("</table>"));
    expect(words(part(html, "monitor-truncated"))).toContain(
      "Only the newest 5,000 runs in this window were read, so the earliest buckets are undercounted; narrow the range to see all of them.");
    // The listing still counts them, so they are in Runs and Error rate; only their totals are missing.
    expect(words(part(html, "monitor-unreadable"))).toContain(
      "3 runs' totals could not be read, so they count in Runs and Error rate but not in Latency, Tokens or Cost.");
    const box = part(html, "monitor-notices");
    expect(box).toMatch(/role="note"/);
    expect(box).toMatch(/background:var\(--warning-soft\)/);
    for (const id of ["monitor-groups-cut", "monitor-truncated", "monitor-unreadable"]) expect(box).toContain(`data-testid="${id}"`);
  });

  it("jumps from the warning to the breakdown note and focuses it without adding a tab stop", () => {
    state.narrow = true;
    state.load = ready(variant((data) => { data.buckets[0]!.groupsCut = true; }));
    const button = part(render(), "monitor-go-to-breakdown");
    expect(button).toMatch(/<button[^>]*type="button"[^>]*>Go to breakdown<\/button>/);
    expect(button).toContain("min-height:44px");
    const host = new ActionHost(() => <MonitorSheet close={close} narrow={state.narrow} />);
    const note = { tabIndex: 0, focus: vi.fn(), scrollIntoView: vi.fn() };
    const querySelector = vi.fn(() => note);
    Object.assign(vi.mocked(useModalFocus).mock.lastCall![0], { current: { querySelector } });
    click(host, "monitor-go-to-breakdown");
    expect(querySelector).toHaveBeenCalledWith('[data-testid="monitor-table-groups-cut"]');
    expect(note.tabIndex).toBe(-1);
    expect(note.focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(note.scrollIntoView).toHaveBeenCalledWith({ block: "center" });
    host.unmount();
  });

  it("counts the runs the server read, which is fewer than its cap when it ran out of time", () => {
    state.load = ready(variant((data) => { data.truncated = true; data.read = 1234; data.maxRuns = 5000; }));
    expect(words(part(render(), "monitor-truncated"))).toContain("Only the newest 1,234 runs in this window were read");
    state.load = ready(variant((data) => { data.unreadable = 1; }));
    expect(words(part(render(), "monitor-unreadable"))).toContain(
      "1 run's totals could not be read, so it counts in Runs and Error rate but not in Latency, Tokens or Cost.");
  });

  it("shows none of those notices for an answer that needs none", () => {
    state.load = ready(variant((data) => {
      data.total.cost.unpricedCalls = 0; data.total.cost.unpriced = [];
      for (const bucket of data.buckets) { bucket.total.cost.unpricedCalls = 0; bucket.total.cost.unpriced = []; }
    }));
    const html = render();
    for (const id of ["monitor-notices", "monitor-unpriced", "monitor-groups-cut", "monitor-truncated", "monitor-unreadable", "monitor-table-groups-cut", "monitor-empty", "monitor-error"])
      expect(html).not.toContain(`data-testid="${id}"`);
  });
});

describe("the Monitor sheet's crosshair", () => {
  beforeEach(() => { vi.stubGlobal("Element", class {}); vi.stubGlobal("Node", class {}); });
  afterEach(() => vi.unstubAllGlobals());

  const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
  const expectBucket = (host: ActionHost, plot: string, day: 1 | 2, held = false) => {
    const markup = html(host);
    const readout = words(part(markup, `monitor-readout-${plot}`));
    expect(readout).toContain(`May ${day}, 00:00 – May ${day + 1}, 00:00 (UTC)`);
    if (held) {
      expect(readout).toContain("Held");
      expect(markup).toContain('aria-label="Clear held bucket"');
      const bands = [...markup.matchAll(/data-held-band="" x="([^" ]+)"/g)].map((match) => match[1]);
      expect(bands).toEqual(Array(7).fill(day === 1 ? "0" : "500"));
    } else {
      expect(markup.match(/role="tooltip"/g)).toHaveLength(1);
      const crosshairs = [...markup.matchAll(/data-crosshair="" x1="([^" ]+)"/g)].map((match) => match[1]);
      expect(crosshairs).toEqual(Array(7).fill(day === 1 ? "250" : "750"));
    }
  };
  const props = (host: ActionHost, id: string) => {
    const found = controls(host.tree, id)[0] as unknown as { props: Record<string, (event: unknown) => void> } | undefined;
    if (found === undefined) throw new Error(`Missing ${id}`);
    return found.props;
  };
  const plot = (host: ActionHost, id: string) => props(host, `monitor-plot-${id}`);
  const key = (name: string) => ({ key: name, preventDefault: vi.fn() });

  it("moves one crosshair across every chart from one chart's keys, and lets go when focus leaves the charts", () => {
    state.load = ready(fixture);
    const host = new ActionHost(() => <MonitorSheet close={close} narrow={state.narrow} />);
    expect(html(host)).not.toContain('role="tooltip"');
    expect(html(host).match(/id="monitor-chart-hint"/g)).toHaveLength(1);
    plot(host, "runs").onFocus!({}); host.render();
    expectBucket(host, "runs", 2);
    plot(host, "runs").onKeyDown!(key("Home")); host.render();
    expectBucket(host, "runs", 1);
    expect(words(part(html(host), "monitor-readout-runs"))).toContain("Runs: 1 run");
    plot(host, "latency").onKeyDown!(key("ArrowRight")); host.render();
    expectBucket(host, "latency", 2);
    plot(host, "latency").onKeyDown!(key("ArrowRight")); host.render();
    expectBucket(host, "latency", 2);
    props(host, "monitor-charts").onBlur!({ relatedTarget: null }); host.render();
    expect(html(host)).not.toContain('role="tooltip"');
    expect(html(host)).not.toContain('data-crosshair=""');
    host.unmount();
  });

  it("follows the pointer across a chart to the nearest bucket, and lets go when it leaves", () => {
    state.load = ready(fixture);
    const host = new ActionHost(() => <MonitorSheet close={close} narrow={state.narrow} />);
    const box = { getBoundingClientRect: () => ({ left: 100, width: 400 }) };
    plot(host, "cost").onPointerMove!({ clientX: 120, currentTarget: box }); host.render();
    expectBucket(host, "cost", 1);
    plot(host, "cost").onPointerMove!({ clientX: 480, currentTarget: box }); host.render();
    expectBucket(host, "cost", 2);
    plot(host, "cost").onPointerLeave!({}); host.render();
    expect(html(host)).not.toContain('role="tooltip"');
    host.unmount();
  });

  it("picks the tapped bucket on a touch screen and keeps it when the finger lifts", () => {
    state.load = ready(fixture);
    const host = new ActionHost(() => <MonitorSheet close={close} narrow={state.narrow} />);
    const box = { getBoundingClientRect: () => ({ left: 100, width: 400 }), focus: () => plot(host, "runs").onFocus!({}) };
    const tap = (clientX: number) => {
      plot(host, "runs").onPointerDown!({ clientX, pointerType: "touch", currentTarget: box }); host.render();
      plot(host, "runs").onClick!({ clientX, currentTarget: box }); host.render();
      plot(host, "runs").onPointerLeave!({ pointerType: "touch" }); host.render();
    };
    tap(120);
    expectBucket(host, "runs", 1, true);
    tap(480);
    expectBucket(host, "runs", 2, true);
    host.unmount();
  });
});

describe("the Monitor sheet's partial buckets", () => {
  it("says once, under the totals, which bucket is partial, and shades it in every chart", () => {
    state.load = ready(variant((data) => { data.window.since = "2026-05-01T12:00:00.000Z"; }));
    const html = render();
    expect(words(part(html, "monitor-partial"))).toBe(" May 1 (UTC day) is partial: counted from May 1, 12:00 UTC. ");
    expect(html.match(/is partial:/g)).toHaveLength(1);
    // Five charts and one panel per feedback key (the fixture has two).
    expect(html.match(/data-partial-band=""/g)).toHaveLength(7);
  });
});

