// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import type { StudioRunListPage, StudioRunListQuery } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RunsSheet } from "../runs/RunsSheet.js";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";
import type { MonitorLoad } from "./useRunAnalytics.js";

vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }) }));
vi.mock("./useRunAnalytics.js", () => ({ useRunAnalytics: () => ({
  load: pending ?? { kind: "ready", data: report, query: report.window }, retry: vi.fn()
}) }));
vi.mock("../runs/RunsSheet.js", { spy: true });

const fixture = JSON.parse(readFileSync("../studio-protocol/fixtures/run-analytics.json", "utf8")) as StudioRunAnalytics;
const edges = ["2026-10-31T04:00:00.000Z", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"];
const window = { ...fixture.window, since: "2026-10-31T10:30:00.000Z", until: "2026-11-02T01:45:00.000Z", zone: "America/New_York" } as const;
const buckets = fixture.buckets.map((bucket, index) => ({ ...bucket, start: edges[index]!, end: edges[index + 1]! }));
let report: StudioRunAnalytics;
let pending: MonitorLoad | undefined;
const listRuns = vi.fn<(query: StudioRunListQuery) => Promise<StudioRunListPage>>();
const connection = { call: <T,>(use: (api: { listRuns: typeof listRuns }) => Promise<T>) => use({ listRuns }) };
const close = vi.fn();
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  resetMonitorSession();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  report = { ...fixture, window, buckets };
  pending = undefined;
  listRuns.mockReset().mockResolvedValue({ runs: [], total: 0, nextOffset: null });
  vi.mocked(RunsSheet).mockClear();
  close.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const byId = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>(`[data-testid="${id}"]`);
const key = (target: HTMLElement, name: string) => act(() => {
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }));
});
const click = (button: HTMLElement) => act(async () => { button.click(); });
const show = (narrow = false) => act(async () => root.render(<MonitorSheet close={close} narrow={narrow} />));
const readout = () => container.querySelector('[role="tooltip"]')?.textContent;
const drill = () => vi.mocked(RunsSheet).mock.lastCall?.[0].drill;

it("opens the selected bucket clipped to the visible window and returns focus and selection when Runs closes", async () => {
  await show();
  expect(byId("monitor-bucket-runs")).toBeNull();
  const plot = byId("monitor-plot-runs")!;
  act(() => plot.focus());
  key(plot, "Home");
  const reading = readout();
  expect(reading).toContain("Oct 31");
  const opener = byId("monitor-bucket-runs")!;
  expect(opener.textContent).toBe("View all runs in this bucket");
  expect(byId("monitor-bucket-errors")).toBeNull();
  expect(opener.closest('[role="tooltip"]')).toBeNull();
  await click(opener);
  expect(listRuns).toHaveBeenLastCalledWith({ since: window.since, until: edges[1], limit: 50, offset: 0 });
  expect(document.activeElement?.id).toBe("runs-title");
  key(document.activeElement as HTMLElement, "Escape");
  expect(byId("runs-close")).toBeNull();
  expect(close).not.toHaveBeenCalled();
  expect(readout()).toBe(reading);
  expect(document.activeElement).toBe(opener);

  await click(opener);
  const back = byId("runs-close")!;
  expect(back.textContent).toBe("Back to Monitor");
  await click(back);
  expect(document.activeElement).toBe(opener);
  expect(readout()).toBe(reading);
  key(opener, "Escape");
  expect(document.activeElement).toBe(plot);
  expect(readout()).toBeUndefined();
  key(plot, "Escape");
  expect(close).toHaveBeenCalledOnce();
});

it.each([["entry", "review", { entry: "review", status: "failed,interrupted" }], ["status", "interrupted", { status: "interrupted" }],
  ["model", "vendor:model", undefined]] as const)("uses the focused %s and the selected Error rate interval", async (by, group, filters) => {
  report = { ...report, window: { ...window, by }, buckets: [buckets[0]!, { ...buckets[1]!, groups: [{ ...buckets[1]!.groups[0]!, key: group }] }] };
  await show();
  await click(container.querySelector<HTMLElement>(`[data-testid="monitor-row-pick"][data-key="${group}"]`)!);
  const plot = byId("monitor-plot-errors")!;
  act(() => plot.focus());
  key(plot, "End");
  const opener = byId("monitor-bucket-errors")!;
  expect(opener.textContent).toBe("View errors in this bucket");
  expect(opener.getAttribute("aria-describedby")).toBeNull();
  await click(opener);
  expect(drill()).toEqual({ by, key: group, errorsOnly: true, since: edges[1], until: window.until, zone: window.zone });
  if (filters !== undefined) expect(listRuns).toHaveBeenLastCalledWith({ since: edges[1], until: window.until, ...filters, limit: 50, offset: 0 });
  await click(byId("runs-close")!);
  expect(document.activeElement).toBe(opener);
  expect(readout()).toContain("Nov 1");
});

it("does not offer to list errors from a status that the Error rate chart does not count as errors", async () => {
  report = { ...report, window: { ...window, by: "status" }, buckets: [{ ...buckets[0]!, groups: [{ ...buckets[0]!.groups[0]!, key: "succeeded" }] }, buckets[1]!] };
  await show();
  await click(container.querySelector<HTMLElement>('[data-testid="monitor-row-pick"][data-key="succeeded"]')!);
  const plot = byId("monitor-plot-errors")!;
  act(() => plot.focus());
  key(plot, "Home");
  expect(byId("monitor-bucket-runs")).not.toBeNull();
  expect(byId<HTMLButtonElement>("monitor-bucket-errors")?.disabled).toBe(true);
});

it.each([true, false])("shows held controls and scrolls only for a narrow plot click (phone: %s)", async (narrow) => {
  const scroll = vi.fn(function (this: HTMLElement, _options: ScrollIntoViewOptions) {
    expect(this.querySelector('[data-testid="monitor-bucket-runs"]')).not.toBeNull();
  });
  const originalScroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Object.defineProperty(Element.prototype, "scrollIntoView", { configurable: true, value: scroll });
  try {
    await show(narrow);
    const plot = byId("monitor-plot-runs")!;
    vi.spyOn(plot, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 160));
    const pointer = (type: string, clientX: number) => act(() => {
      plot.dispatchEvent(new MouseEvent(type, { clientX, bubbles: true }));
    });
    pointer("pointermove", 150);
    expect(readout()).toContain("Nov 1");
    expect(scroll).not.toHaveBeenCalled();
    expect(container.querySelector("[data-held-band]")).toBeNull();
    act(() => plot.focus());
    key(plot, "Home");
    expect(readout()).toContain("Oct 31");
    expect(scroll).not.toHaveBeenCalled();
    expect(readout()).not.toContain("Held:");
    pointer("pointermove", 150);
    pointer("click", 150);
    expect(readout()).toMatch(/^Held: Nov 1/);
    expect(plot.querySelector("[data-held-band]")).not.toBeNull();
    expect(plot.querySelector('[role="tooltip"]')).toBeNull();
    expect(scroll).toHaveBeenCalledTimes(narrow ? 1 : 0);
    if (narrow) expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });

    const clear = container.querySelector<HTMLButtonElement>('button[aria-label="Clear held bucket"]')!;
    act(() => clear.focus());
    expect(document.activeElement).toBe(clear);
    await click(clear);
    expect(document.activeElement).toBe(plot);
    expect(readout()).toBeUndefined();
    expect(container.querySelector("[data-crosshair], [data-held-band]")).toBeNull();
    expect(byId("monitor-bucket-runs")).toBeNull();
    expect(close).not.toHaveBeenCalled();
  } finally {
    if (originalScroll === undefined) Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    else Object.defineProperty(Element.prototype, "scrollIntoView", originalScroll);
  }
});

it("holds a clicked bucket through pointer movement and a run list round trip", async () => {
  await show(true);
  const plot = byId("monitor-plot-runs")!;
  vi.spyOn(plot, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 160));
  const pointer = (type: string, clientX: number) => act(() => {
    plot.dispatchEvent(new MouseEvent(type, { clientX, bubbles: true }));
  });
  pointer("pointerdown", 150);
  expect(readout()).toBeUndefined();
  pointer("click", 150);
  expect(readout()).toMatch(/^Held: Nov 1/);
  pointer("pointermove", 50);
  expect(readout()).toMatch(/^Held: Nov 1/);
  const opener = byId("monitor-bucket-runs")!;
  await click(opener);
  expect(listRuns).toHaveBeenLastCalledWith({ since: edges[1], until: window.until, limit: 50, offset: 0 });
  await click(byId("runs-close")!);
  expect(document.activeElement).toBe(opener);
  expect(readout()).toMatch(/^Held: Nov 1/);
  key(opener, "Escape");
  expect(document.activeElement).toBe(plot);
  expect(readout()).toBeUndefined();
  expect(close).not.toHaveBeenCalled();
});

it.each([
  ["entry", "review", "ship", "triage", "build", "review"],
  ["status", "interrupted", "succeeded", "running", "failed", "interrupted"],
  ["model", "(unnamed)", "vendor:model", "vendor:other", "(none)", "Unnamed model"],
] as const)("drills into drawn %s groups in a comparison bucket or views all", async (by, first, second, absent, hidden, firstLabel) => {
  const success = buckets[0]!.groups[0]!, error = buckets[1]!.groups[0]!;
  report = { ...report, window: { ...window, by }, buckets: [
    { ...buckets[0]!, groups: [{ ...success, key: absent }] },
    { ...buckets[1]!, groups: [{ ...error, key: first }, { ...success, key: second }, { ...error, key: hidden }] },
  ] };
  await show(true);
  for (const button of container.querySelectorAll<HTMLButtonElement>('[data-testid="monitor-row-plot"]')) await click(button);
  const hide = container.querySelector<HTMLInputElement>(`[data-split-group="${hidden}"] input`)!;
  await click(hide);
  const chart = byId("monitor-chart-errors")!, plot = byId("monitor-plot-errors")!;
  act(() => plot.focus());
  key(plot, "End");
  const reading = readout();
  const groupActions = (kind: string) => [...chart.querySelectorAll<HTMLButtonElement>(`[data-testid="monitor-bucket-group-${kind}"]`)];
  const groupRuns = groupActions("runs"), groupErrors = groupActions("errors");
  expect(groupRuns.map((action) => action.textContent).sort()).toEqual([`View runs for ${firstLabel}`, `View runs for ${second}`].sort());
  expect(groupErrors.map((action) => action.textContent).sort()).toEqual([`View errors for ${firstLabel}`, `View errors for ${second}`].sort());
  for (const action of [...groupRuns, ...groupErrors]) {
    expect(action.closest('[role="tooltip"]')).toBeNull();
    expect(action.style.minHeight).toBe("44px");
  }
  const secondError = groupErrors.find((action) => action.textContent === `View errors for ${second}`)!;
  expect(secondError.disabled).toBe(by === "status");

  const range = { since: edges[1], until: window.until, zone: window.zone };
  for (const [opener, errorsOnly, key] of [
    [groupRuns.find((action) => action.textContent === `View runs for ${second}`)!, false, second],
    [groupErrors.find((action) => action.textContent === `View errors for ${firstLabel}`)!, true, first],
    [byId("monitor-bucket-runs")!, false, null],
    [byId("monitor-bucket-errors")!, true, null],
  ] as const) {
    if (key === null) expect(opener.textContent).toBe(`View all ${errorsOnly ? "errors" : "runs"} in this bucket`);
    await click(opener);
    expect(drill()).toEqual({ ...range, errorsOnly, ...(key === null ? {} : { by, key }) });
    await click(byId("runs-close")!);
    expect(document.activeElement).toBe(opener);
    expect(readout()).toBe(reading);
  }
});

it.each([false, true])("opens the selected model from the table and focus banner (phone: %s)", async (narrow) => {
  const model = "vendor:model";
  report = { ...report, window: { ...window, by: "model" },
    buckets: [buckets[0]!, { ...buckets[1]!, groups: [{ ...buckets[1]!.groups[0]!, key: model }] }] };
  await show(narrow);
  const pick = container.querySelector<HTMLElement>(`[data-testid="monitor-row-pick"][data-key="${model}"]`)!;
  const row = pick.closest("[data-monitor-breakdown-row]")!;
  row.querySelector("details")?.setAttribute("open", "");
  const runs = row.querySelector<HTMLButtonElement>('[data-testid="monitor-row-runs"]')!;
  const errors = row.querySelector<HTMLButtonElement>('[data-testid="monitor-row-errors"]')!;
  expect(runs.textContent).toBe("View runs");
  expect(runs.getAttribute("aria-label")).toBe(`View runs for ${model}`);
  expect(errors.getAttribute("aria-label")).toBe(`View 1 error for ${model}`);
  await click(pick);
  const focus = byId("monitor-focus-runs")!;
  expect(focus.textContent).toBe("View 1 run");
  expect(container.textContent).not.toMatch(/Browse runs|Not filtered by model/);
  for (const [opener, errorsOnly] of [[runs, false], [errors, true], [focus, false]] as const) {
    await click(opener);
    expect(drill()).toEqual({ by: "model", key: model, errorsOnly, since: window.since, until: window.until, zone: window.zone });
    expect(container.querySelector("#runs-scope")?.textContent).toContain(`Model: ${model}.`);
    await click(byId("runs-close")!);
    expect(document.activeElement).toBe(opener);
  }
});

it.each([false, true])("suspends Run list actions for figures from the previous range (phone: %s)", async (narrow) => {
  await import("../runs/RunsSheet.js");
  const render = () => act(async () => root.render(<MonitorSheet close={close} narrow={narrow} />));
  await render();
  await click(container.querySelector<HTMLButtonElement>('[data-testid="monitor-row-pick"][data-key="review"]')!);
  const plot = byId("monitor-plot-errors")!;
  act(() => plot.focus());
  key(plot, "End");
  const readyActions = ["monitor-focus-runs", "monitor-bucket-runs", "monitor-bucket-errors", "monitor-row-runs", "monitor-row-errors"];
  for (const id of readyActions) expect(byId<HTMLButtonElement>(id)?.disabled, id).toBe(false);

  pending = { kind: "loading", previous: report,
    query: { by: "entry", bucket: "day", since: fixture.window.since, until: fixture.window.until, zone: undefined } };
  await render();
  expect(byId("monitor-body")?.getAttribute("aria-busy")).toBe("true");
  for (const id of readyActions) {
    const buttons = container.querySelectorAll<HTMLButtonElement>(`[data-testid="${id}"]`);
    expect(buttons.length, id).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.disabled, id).toBe(true);
      await click(button);
    }
  }
  expect(listRuns).not.toHaveBeenCalled();
  expect(byId("runs-close")).toBeNull();
  const status = byId("monitor-loading")?.textContent;
  expect(status).toContain("Loading May 1 – May 3 · UTC");
  expect(status).toContain("Figures shown: Oct 31, 06:30 – Nov 1, 20:45 · your time, America/New_York");
  expect(status).toContain("Run lists are unavailable while loading.");

  pending = undefined;
  report = fixture;
  await render();
  act(() => plot.focus());
  key(plot, "End");
  const errors = byId<HTMLButtonElement>("monitor-bucket-errors")!;
  expect(errors.disabled).toBe(false);
  await click(errors);
  expect(listRuns).toHaveBeenLastCalledWith({ since: fixture.buckets[1]!.start, until: fixture.window.until,
    entry: "review", status: "failed,interrupted", limit: 50, offset: 0 });
});
