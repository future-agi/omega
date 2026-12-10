// Split lines, group drill, table order and clock notes with a mocked analytics response.
import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { STUDIO_RUN_ANALYTICS_MAX_GROUPS } from "@omega/studio-protocol/client";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import type { MonitorQuery } from "./monitor-model.js";
import type { MonitorLoad } from "./useRunAnalytics.js";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useRunAnalytics.js", () => ({ useRunAnalytics: () => ({ load: state.load, retry: vi.fn() }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const query: MonitorQuery = { since: fixture.window.since, until: fixture.window.until, bucket: "day", by: "entry", zone: undefined };
const state: { load: MonitorLoad } = { load: { kind: "ready", query, data: fixture } };
const close = vi.fn();
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const words = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/&quot;/g, "\"").replace(/\s+/g, " ").trim();
const part = (markup: string, id: string) => {
  const at = markup.indexOf(`data-testid="${id}"`);
  if (at < 0) return "";
  const open = markup.lastIndexOf("<", at);
  const tag = /^<([a-z0-9]+)/.exec(markup.slice(open))![1]!;
  let depth = 0;
  for (const match of markup.slice(open).matchAll(new RegExp(`<(/?)${tag}\\b[^>]*?(/?)>`, "g"))) {
    if (match[2] === "/") continue;
    depth += match[1] === "/" ? -1 : 1;
    if (depth === 0) return markup.slice(open, open + match.index! + match[0].length);
  }
  return markup.slice(open);
};
type Props = { children?: ReactNode; "data-testid"?: string; "data-key"?: string; "aria-disabled"?: boolean; "aria-label"?: string;
  "aria-pressed"?: boolean; checked?: boolean; onChange?: (event: unknown) => void; onClick?: () => void };
const all = (host: ActionHost, id: string) => controls(host.tree, id) as unknown as ReactElement<Props>[];
const mount = () => new ActionHost(() => <MonitorSheet close={close} />);
const legendNames = (host: ActionHost) => [...html(host).matchAll(/data-split-group="([^"]*)"/g)].map((match) => match[1]);
const plotted = (markup: string, id: string) => new Set([...part(markup, `monitor-plot-${id}`).matchAll(/data-(?:series|bar)="([^"]*)"/g)].map((match) => match[1])).size;

beforeEach(() => { resetMonitorSession(); state.load = { kind: "ready", query, data: fixture }; });

describe("the Monitor sheet split by group", () => {
  it("draws totals with no legend while Split by is None, then one line per group on every chart once it names a grouping", () => {
    const host = mount();
    expect(html(host)).not.toContain('data-testid="monitor-split-legend"');
    expect(plotted(html(host), "runs")).toBe(1);
    change(host, "monitor-by", "entry");
    const markup = html(host);
    expect(markup).toContain('data-testid="monitor-split-legend"');
    for (const id of ["runs", "errors", "latency", "tokens"]) expect(plotted(markup, id), id).toBe(2);
    // One group has no priced calls, so Cost lists both groups but only draws the one with data.
    expect(words(part(part(markup, "monitor-chart-cost"), "monitor-plot-cost"))).not.toContain("No data in this range");
    expect(plotted(markup, "cost")).toBe(1);
    expect(words(part(markup, "monitor-chart-cost"))).toMatch(/review triage/);
    expect(words(part(markup, "monitor-split-legend"))).toMatch(/Lines by entry/);
    // The groups with the most runs come first, each with its runs and errors.
    expect(legendNames(host)).toEqual(["review", "triage"]);
    expect(words(part(markup, "monitor-split-legend"))).toMatch(/review 1 run · 1 error/);
    change(host, "monitor-by", "none");
    expect(html(host)).not.toContain('data-testid="monitor-split-legend"');
    host.unmount();
  });

  it("orders the legend by runs, errors or name, and hides and shows a line", () => {
    const host = mount();
    change(host, "monitor-by", "entry");
    click(host, "monitor-split-sort-name");
    expect(all(host, "monitor-split-sort-name")[0]!.props["aria-pressed"]).toBe(true);
    expect(legendNames(host)).toEqual(["review", "triage"]);
    click(host, "monitor-split-sort-errors");
    expect(legendNames(host)).toEqual(["review", "triage"]);
    // Hiding a line takes it off every chart; its legend entry stays, unchecked, to show it again.
    const toggle = all(host, "monitor-split-toggle")[1]!;
    expect(toggle.props.checked).toBe(true);
    toggle.props.onChange!({ target: { checked: false } }); host.render();
    expect(all(host, "monitor-split-toggle")[1]!.props.checked).toBe(false);
    expect(plotted(html(host), "runs")).toBe(1);
    all(host, "monitor-split-toggle")[1]!.props.onChange!({ target: { checked: true } }); host.render();
    expect(plotted(html(host), "runs")).toBe(2);
    host.unmount();
  });

  it("shows one group alone from the legend, says so, and goes back to every group", () => {
    const host = mount();
    change(host, "monitor-by", "entry");
    click(host, "monitor-split-only", 1);
    let markup = html(host);
    expect(words(part(markup, "monitor-focus"))).toBe("Showing only entry triage: 1 of 2 runs. Show every entry View 1 run");
    expect(words(part(markup, "monitor-stat-runs"))).toMatch(/Runs\s*1/);
    // Percentiles do not merge across buckets, so the tile says the slowest run instead.
    expect(words(part(markup, "monitor-stat-latency"))).toMatch(/Latency Slowest run 1\.2 s/);
    expect(markup).not.toContain('data-testid="monitor-split-legend"');
    expect(plotted(markup, "runs")).toBe(1);
    click(host, "monitor-focus-back");
    markup = html(host);
    expect(markup).not.toContain('data-testid="monitor-focus"');
    expect(words(part(markup, "monitor-stat-runs"))).toMatch(/Runs\s*2/);
    expect(markup).toContain('data-testid="monitor-split-legend"');
    host.unmount();
  });

  it("keeps group ink on the Runs chart and fixed Input and Output colours when filtering to a group", () => {
    const host = mount();
    const mark = (chart: string, id: string) => new RegExp(`data-bar="${id}"[^>]*style="([^"]+)"`).exec(part(html(host), `monitor-plot-${chart}`))?.[1];
    const fill = (chart: string, id: string) => /\bfill:([^;]+)/.exec(mark(chart, id) ?? "")?.[1];
    const input = fill("tokens", "input"), output = fill("tokens", "output");
    expect(input).toBeDefined();
    expect(output).toBeDefined();
    expect(input).not.toBe(output);
    change(host, "monitor-by", "entry");
    const triage = fill("runs", "runs:triage");
    expect(triage).toBeDefined();
    click(host, "monitor-split-only", 1);
    expect(fill("runs", "runs")).toBe(triage);
    expect(fill("tokens", "input")).toBe(input);
    expect(fill("tokens", "output")).toBe(output);
    host.unmount();
  });

  it("shows one group alone from its table row, with no split, and marks the row", () => {
    const host = mount();
    const picks = all(host, "monitor-row-pick");
    expect(picks.map((pick) => words(renderToStaticMarkup(<>{pick.props.children}</>)))).toEqual(["review", "triage"]);
    click(host, "monitor-row-pick", 0);
    const markup = html(host);
    expect(words(part(markup, "monitor-focus"))).toBe("Showing only entry review: 1 of 2 runs. Show every entry View 1 run");
    expect(part(markup, "monitor-table")).toMatch(/<tr[^>]*aria-current="true"/);
    host.unmount();
  });

  it("says when the server cut the groups in buckets where the chosen group was not kept", () => {
    state.load = { kind: "ready", query, data: { ...fixture, buckets: fixture.buckets.map((bucket, at) => at === 1 ? { ...bucket, groupsCut: true } : bucket) } };
    const host = mount();
    click(host, "monitor-row-pick", 1);
    expect(words(part(html(host), "monitor-focus-missing"))).toBe(
      "In 1 bucket the server kept only the groups with the most runs and triage was not among them, so that bucket counts none of its runs.");
    host.unmount();
  });

  it("names every group control for a keyboard and screen reader", () => {
    const host = mount();
    change(host, "monitor-by", "entry");
    const markup = html(host);
    expect(part(markup, "monitor-split-legend")).toMatch(/<button[^>]*aria-label="Filter to this: triage across Monitor"/);
    expect(markup).toMatch(/<input[^>]*type="checkbox"[^>]*aria-label="Draw triage"|<input[^>]*aria-label="Draw triage"[^>]*type="checkbox"/);
    expect(part(markup, "monitor-table")).toMatch(/<button[^>]*aria-label="Show only review"/);
    host.unmount();
  });
});

describe("the Monitor's comparison set", () => {
  const many = () => {
    const first = fixture.buckets[0]!;
    state.load = { kind: "ready", query, data: { ...fixture, buckets: [{ ...first, groupsCut: true,
      groups: Array.from({ length: 7 }, (_, at) => ({ ...first.groups[0]!, key: `agent-${at}`, runs: 15 - at, errors: at === 6 ? 5 : 0 })) }] } };
    const host = mount();
    change(host, "monitor-by", "entry");
    return host;
  };
  const rowPlot = (host: ActionHost, key: string) => all(host, "monitor-row-plot").find((row) => row.props["data-key"] === key);
  const toggleRow = (host: ActionHost, key: string) => { rowPlot(host, key)!.props.onClick!(); host.render(); };
  const tickTitles = (markup: string, id: string) => [...part(markup, `monitor-chart-${id}`).matchAll(/data-tick="y" title="([^"]+)"/g)].map((match) => match[1]);
  const gridLines = (markup: string) => [...part(markup, "monitor-plot-runs").matchAll(/<line x1="0" x2="1000" y1="([^"]+)" y2="\1"/g)].map((match) => match[1]);
  const strokeFor = (markup: string, key: string) => new RegExp(`<li data-split-group="${key}"[^>]*>.*?<line[^>]*style="([^"]+)"`).exec(markup)?.[1];
  const chosenLabel = "All runs in this window";
  const chartKey = (markup: string) => [...(/<ul data-legend="".*?<\/ul>/.exec(markup)?.[0] ?? "").matchAll(/<span[^>]*>([^<]+)/g)].map((match) => match[1]);
  const paths = (markup: string) => [...markup.matchAll(/<path [^>]*d="([^"]+)"[^>]*>/g)].map((match) => match[0]).sort();

  it("changes membership with Lines, and only order with Order by", () => {
    const host = many();
    expect(all(host, "monitor-split-lines-errors")[0]?.props["aria-pressed"]).toBe(true);
    expect(legendNames(host)).toEqual(["agent-6", "agent-0", "agent-1", "agent-2", "agent-3"]);
    const before = part(html(host), "monitor-chart-runs");
    click(host, "monitor-split-sort-name");
    expect(legendNames(host)).toEqual(["agent-0", "agent-1", "agent-2", "agent-3", "agent-6"]);
    const after = part(html(host), "monitor-chart-runs");
    // The chart key follows Order by; the drawn lines and each group's ink stay as they were.
    expect(chartKey(after)).toEqual(["agent-0", "agent-1", "agent-2", "agent-3", "agent-6"]);
    expect(chartKey(before)).toEqual(["agent-6", "agent-0", "agent-1", "agent-2", "agent-3"]);
    expect(paths(after)).toEqual(paths(before));
    click(host, "monitor-split-lines-runs");
    expect(all(host, "monitor-split-lines-runs")[0]?.props["aria-pressed"]).toBe(true);
    expect(legendNames(host)).toEqual(["agent-0", "agent-1", "agent-2", "agent-3", "agent-4"]);
    expect(words(part(html(host), "monitor-split-cut"))).toContain("the server kept only");
    host.unmount();
  });

  it("qualifies both ranked presets and puts the server's limit beside the Lines choices when groups were cut", () => {
    const host = many();
    const legend = part(html(host), "monitor-split-legend");
    expect(words(part(legend, "monitor-split-lines-errors"))).toBe("Top 5 by errors among returned groups");
    expect(words(part(legend, "monitor-split-lines-runs"))).toBe("Top 5 by runs among returned groups");
    expect(words(part(legend, "monitor-split-lines-chosen"))).toBe("Chosen groups");
    const note = part(legend, "monitor-split-cut");
    expect(words(note)).toContain(`the server kept only the ${STUDIO_RUN_ANALYTICS_MAX_GROUPS} groups with the most runs`);
    const noteId = /\sid="([^"]+)"/.exec(note)?.[1];
    expect(noteId).toBeTruthy();
    expect(legend).toMatch(new RegExp(`role="group" aria-label="Lines" aria-describedby="monitor-split-help ${noteId}"`));
    expect(legend.indexOf(note)).toBeLessThan(legend.indexOf("data-split-group"));
    expect(words(part(legend, "monitor-split-more"))).toContain("among returned groups");
    host.unmount();

    state.load = { kind: "ready", query, data: fixture };
    const full = mount();
    change(full, "monitor-by", "entry");
    const fullLegend = part(html(full), "monitor-split-legend");
    expect(words(part(fullLegend, "monitor-split-lines-errors"))).toBe("Top 5 by errors");
    expect(words(part(fullLegend, "monitor-split-lines-runs"))).toBe("Top 5 by runs");
    expect(part(fullLegend, "monitor-split-cut")).toBe("");
    full.unmount();
  });

  it("chooses groups from table rows, seeds from visible lines, and explains the five-line limit", () => {
    const host = many();
    expect(rowPlot(host, "agent-5")?.props).toMatchObject({ "aria-label": "Plot agent-5", "aria-pressed": false, "aria-disabled": true });
    expect(words(part(html(host), "monitor-table-plot-limit"))).toContain("5 groups");
    const leaderStroke = strokeFor(html(host), "agent-0");
    expect(leaderStroke).toContain("stroke-dasharray");
    const first = all(host, "monitor-split-toggle")[0]!;
    first.props.onChange!({ target: { checked: false } }); host.render();
    toggleRow(host, "agent-5");
    expect(all(host, "monitor-split-lines-chosen")[0]?.props["aria-pressed"]).toBe(true);
    expect(legendNames(host)).toEqual(["agent-0", "agent-1", "agent-2", "agent-3", "agent-5"]);
    const chosenStroke = strokeFor(html(host), "agent-5");
    expect(chosenStroke).toContain("stroke-dasharray");
    expect(chosenStroke).not.toBe(leaderStroke);
    expect(strokeFor(html(host), "agent-0")).toBe(leaderStroke);
    expect(rowPlot(host, "agent-5")?.props["aria-pressed"]).toBe(true);
    expect(words(part(html(host), "monitor-stats-scope"))).toBe(chosenLabel);
    toggleRow(host, "agent-1");
    expect(legendNames(host)).toEqual(["agent-0", "agent-2", "agent-3", "agent-5"]);
    expect(rowPlot(host, "agent-1")?.props["aria-pressed"]).toBe(false);
    click(host, "monitor-split-lines-runs");
    click(host, "monitor-split-lines-chosen");
    expect(legendNames(host)).toEqual(["agent-0", "agent-2", "agent-3", "agent-5"]);
    expect(strokeFor(html(host), "agent-5")).toBe(chosenStroke);
    expect(strokeFor(html(host), "agent-0")).toBe(leaderStroke);
    host.unmount();
  });

  it("can start a one-group comparison from an unsplit breakdown", () => {
    const host = mount();
    toggleRow(host, "triage");
    expect(legendNames(host)).toEqual(["triage"]);
    expect(rowPlot(host, "triage")?.props["aria-pressed"]).toBe(true);
    expect(words(part(html(host), "monitor-stats-scope"))).toBe(chosenLabel);
    expect(words(part(html(host), "monitor-stat-runs"))).toBe("Runs 2");
    toggleRow(host, "triage");
    expect(legendNames(host)).toEqual([]);
    expect(words(part(html(host), "monitor-split-legend"))).toContain("Plot groups from the breakdown");
    host.unmount();
  });

  it("labels the tiles as all runs in the window and holds the scales even with every line hidden", () => {
    const host = mount();
    change(host, "monitor-by", "entry");
    const before = html(host);
    expect(before).not.toContain(chosenLabel);
    all(host, "monitor-split-toggle")[0]!.props.onChange!({ target: { checked: false } }); host.render();
    const one = html(host);
    expect(words(part(one, "monitor-stats-scope"))).toBe(chosenLabel);
    expect(words(part(one, "monitor-stat-runs"))).toBe("Runs 2");
    expect(plotted(one, "errors")).toBe(1);
    all(host, "monitor-split-toggle")[1]!.props.onChange!({ target: { checked: false } }); host.render();
    const none = html(host);
    expect(plotted(none, "runs")).toBe(0);
    expect(gridLines(before).length).toBeGreaterThan(1);
    expect(gridLines(none)).toEqual(gridLines(before));
    for (const id of ["runs", "errors", "latency", "tokens", "cost", "feedback"]) {
      const ticks = tickTitles(before, id);
      expect(ticks.length, id).toBeGreaterThan(1);
      expect(tickTitles(one, id), id).toEqual(ticks);
      expect(tickTitles(none, id), id).toEqual(ticks);
    }
    host.unmount();
  });
});

describe("the Monitor sheet's feedback panels and days", () => {
  it("draws one feedback panel per key, each with its own axis and read-out", () => {
    const host = mount();
    const markup = html(host);
    const feedback = part(markup, "monitor-chart-feedback");
    expect(feedback.match(/data-monitor-plot=""/g)).toHaveLength(2);
    expect(words(part(feedback, "monitor-axis-feedback-1"))).toBe("helpfulness: mean per bucket from 0.00 to 1.00, on a 0 to 1 axis");
    expect(words(part(feedback, "monitor-axis-feedback-2"))).toMatch(/^sentiment: mean per bucket from -1\.00 to 0\.00; axis fitted/);
    expect(feedback.match(/data-testid="monitor-readout-feedback-[12]"/g)).toHaveLength(2);
    host.unmount();
  });

  it("labels the feedback window means and counts as all runs when charts are split", () => {
    const host = mount();
    const scope = "Window means and score counts cover all runs in this window.";
    expect(words(part(html(host), "monitor-chart-feedback"))).not.toContain(scope);
    change(host, "monitor-by", "entry");
    const feedback = part(html(host), "monitor-chart-feedback");
    const scopeCaption = part(feedback, "monitor-axis-feedback");
    expect(words(scopeCaption)).toBe(scope);
    expect(feedback.indexOf(scopeCaption)).toBeLessThan(feedback.indexOf('data-testid="monitor-panel-feedback-1"'));
    expect(feedback).toMatch(/class="sr-only"[^>]*>All runs: Feedback/);
    host.unmount();
  });

  it("shows the UTC window in the filters when the viewer's clock differs", () => {
    const host = mount();
    const off = [fixture.window.since, fixture.window.until].some((edge) => new Date(edge).getTimezoneOffset() !== 0);
    expect(html(host).includes('data-testid="monitor-local-days"')).toBe(off);
    if (off) expect(words(part(html(host), "monitor-local-days"))).toMatch(/^Window in your time: .+\.$/);
    const zone = "America/New_York";
    state.load = { kind: "ready", query: { ...query, zone }, data: { ...fixture, window: { ...fixture.window, zone } } };
    host.render();
    expect(words(part(html(host), "monitor-subtitle"))).toBe("Apr 30, 20:00 – May 2, 20:00 · your time, America/New_York");
    expect(html(host)).not.toContain('data-testid="monitor-local-days"');
    host.unmount();
    state.load = { kind: "ready", query: { ...query, bucket: "hour" }, data: { ...fixture, window: { ...fixture.window, bucket: "hour" } } };
    const hourly = mount();
    expect(html(hourly).includes('data-testid="monitor-local-days"')).toBe(off);
    hourly.unmount();
  });
});

describe("the Monitor sheet's ordering and words", () => {
  it("orders the legend by errors to start, so a failing group is drawn and listed first", () => {
    const host = mount();
    change(host, "monitor-by", "entry");
    expect(all(host, "monitor-split-sort-errors")[0]!.props["aria-pressed"]).toBe(true);
    host.unmount();
  });

  it("sorts the table by a column from its header, and says which way in aria-sort", () => {
    const host = mount();
    const names = () => all(host, "monitor-row-pick").map((pick) => words(renderToStaticMarkup(<>{pick.props.children}</>)));
    expect(names()).toEqual(["review", "triage"]);
    click(host, "monitor-table-sort-errors");
    expect(names()).toEqual(["review", "triage"]);
    expect(part(html(host), "monitor-table")).toMatch(/<th[^>]*aria-sort="descending"[^>]*>(?:(?!<\/th>).)*Errors/s);
    click(host, "monitor-table-sort-errors");
    expect(names()).toEqual(["triage", "review"]);
    expect(part(html(host), "monitor-table")).toMatch(/aria-sort="ascending"/);
    host.unmount();
  });

  it("gives the error rate's count of finished runs under its tile", () => {
    const host = mount();
    expect(words(part(html(host), "monitor-stat-error-rate-detail"))).toBe("1 of 2 finished runs");
    host.unmount();
  });

  it("says whether the charts are split and leaves the table to name its grouping", () => {
    const host = mount();
    expect(words(part(html(host), "monitor-status"))).toMatch(/per day, no split\.$/);
    change(host, "monitor-by", "entry");
    expect(words(part(html(host), "monitor-status"))).toMatch(/per day, split by entry\.$/);
    host.unmount();
  });

  it("names the groups left to the table in plain plurals", () => {
    state.load = { kind: "ready", query, data: { ...fixture, buckets: fixture.buckets.map((bucket, at) => at === 0
      ? { ...bucket, groups: Array.from({ length: 7 }, (_, index) => ({ ...bucket.groups[0]!, key: `agent-${String(index)}` })) } : bucket) } };
    const host = mount();
    change(host, "monitor-by", "entry");
    expect(words(part(html(host), "monitor-split-more"))).toBe("5 entries drawn by error rank; 3 more are in the table below.");
    host.unmount();
  });
});
