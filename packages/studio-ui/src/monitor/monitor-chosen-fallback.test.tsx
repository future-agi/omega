import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { ActionHost, click, controls } from "../presets/actions.test-helpers.js";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";
import type { MonitorLoad } from "./useRunAnalytics.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("./useRunAnalytics.js", () => ({ useRunAnalytics: () => ({ load, retry: vi.fn() }) }));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: vi.fn() }));

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const answer = (data: StudioRunAnalytics): MonitorLoad => ({ kind: "ready", query: { ...data.window, by: "entry", zone: undefined }, data });
let load: MonitorLoad;
beforeEach(() => { resetMonitorSession(); load = answer(fixture); });

const mount = (narrow = false) => new ActionHost(() => <MonitorSheet close={() => {}} narrow={narrow} />);
const html = (host: ActionHost) => renderToStaticMarkup(<>{host.tree}</>);
const legendKeys = (host: ActionHost) => [...html(host).matchAll(/data-split-group="([^"]*)"/g)].map((match) => match[1]);
const plot = (host: ActionHost, key: string) => {
  const index = controls(host.tree, "monitor-row-plot").findIndex(({ props }) => (props as { "data-key"?: string })["data-key"] === key);
  click(host, "monitor-row-plot", index);
};

function laterWindow(firstGroup: string, secondGroup: string): StudioRunAnalytics {
  const since = "2026-05-03T00:00:00.000Z", middle = "2026-05-04T00:00:00.000Z", until = "2026-05-05T00:00:00.000Z";
  return { ...fixture, window: { ...fixture.window, since, until }, buckets: fixture.buckets.map((bucket, index) => ({
    ...bucket, start: index === 0 ? since : middle, end: index === 0 ? middle : until,
    groups: bucket.groups.map((group) => ({ ...group, key: index === 0 ? firstGroup : secondGroup }))
  })) };
}

it("draws top groups in a short window without chosen groups and restores the comparison on return", () => {
  const host = mount(true);
  plot(host, "triage");
  expect(legendKeys(host)).toEqual(["triage"]);
  load = answer(laterWindow("extract", "summarize"));
  host.render();
  const fallback = html(host);
  expect(legendKeys(host)).toEqual(["summarize", "extract"]);
  expect(fallback.match(/data-testid="monitor-chosen-fallback"/g)).toHaveLength(1);
  expect(fallback).toContain("None of your chosen groups have runs in this range. Showing the top 5 by runs.");
  expect(fallback).not.toContain("No group lines shown");
  expect(fallback).not.toContain("Pick Hour to see a line");
  expect([...fallback.matchAll(/data-bar="runs:(\w+)"/g)].map((match) => match[1])).toEqual(["summarize", "extract"]);
  load = answer(fixture);
  host.render();
  expect(legendKeys(host)).toEqual(["triage"]);
  expect(html(host)).not.toContain('data-testid="monitor-chosen-fallback"');
  host.unmount();
});

it("draws the chosen groups still in the window instead of filling their missing slots", () => {
  const host = mount();
  plot(host, "triage");
  plot(host, "review");
  load = answer(laterWindow("triage", "summarize"));
  host.render();
  expect(legendKeys(host)).toEqual(["triage"]);
  expect(html(host)).not.toContain('data-testid="monitor-chosen-fallback"');
  load = answer(fixture);
  host.render();
  expect(legendKeys(host)).toEqual(["review", "triage"]);
  host.unmount();
});
