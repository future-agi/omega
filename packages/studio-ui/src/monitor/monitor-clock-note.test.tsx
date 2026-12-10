// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MonitorSheet, resetMonitorSession } from "./MonitorSheet.js";

const api = vi.hoisted(() => {
  const pending: ((data: StudioRunAnalytics) => void)[] = [];
  return { pending, getRunAnalytics: vi.fn((_window: StudioRunAnalytics["window"]) => new Promise<StudioRunAnalytics>((resolve) => pending.push(resolve))) };
});
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = { epoch: 1, call: (request: (client: typeof api) => unknown) => request(api) };
  return { useConnection: () => ({ connection, epoch: 1 }), useOptionalConnection: () => undefined };
});

const fixture = JSON.parse(readFileSync("../studio-protocol/fixtures/run-analytics.json", "utf8")) as StudioRunAnalytics;
let root: Root | undefined;
let container: HTMLDivElement | undefined;
beforeEach(() => { resetMonitorSession(); });
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  api.getRunAnalytics.mockClear();
  api.pending.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount(narrow = false) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-01T18:20:00.000Z"));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolved.call(this), timeZone: "America/New_York" };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<MonitorSheet close={() => {}} narrow={narrow} />));
}

const element = <T extends HTMLElement = HTMLElement>(id: string) => container!.querySelector<T>(`[data-testid="${id}"]`);
const click = (id: string) => act(() => element<HTMLButtonElement>(id)!.click());
const delta = () => element("monitor-clock-note")?.textContent ?? "";
const finish = (runs: number) => act(async () => {
  const window = api.getRunAnalytics.mock.lastCall![0];
  api.pending.shift()!({ ...fixture, window, total: { ...fixture.total, runs } });
});

it("explains the clock's run difference in both directions and shows the UTC range in local time", async () => {
  mount(true);
  await finish(38);
  expect(delta()).toBe("");
  click("monitor-controls-summary");
  click("monitor-clock-utc");
  expect(delta()).toBe("");
  await finish(40);
  expect(delta()).toBe("Days start at midnight in UTC, so this range holds 2 more runs than in your time.");
  const status = element("monitor-clock-note")?.closest('[role="status"]');
  expect(status?.previousElementSibling).toBe(element("monitor-controls"));
  expect(element("monitor-local-days")?.textContent).toBe("Window in your time: Oct 25, 20:00 – Nov 1, 19:00.");
  click("monitor-clock-local");
  expect(delta()).toBe("");
  await finish(38);
  expect(delta()).toBe("Days start at midnight in your time, so this range holds 2 fewer runs than in UTC.");
  expect(element("monitor-local-days")).toBeNull();
  expect(api.getRunAnalytics).toHaveBeenCalledTimes(3);
});

it.each(["range", "per", "split"])("clears the clock comparison when %s changes", async (filter) => {
  mount();
  await finish(1);
  click("monitor-clock-utc");
  await finish(2);
  expect(delta()).toContain("1 more run than in your time");
  if (filter === "split") {
    const split = element<HTMLSelectElement>("monitor-by")!;
    act(() => { split.value = "entry"; split.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
  } else {
    click(filter === "range" ? "monitor-range-30d" : "monitor-bucket-hour");
    expect(delta()).toBe("");
    await finish(3);
  }
  expect(delta()).toBe("");
});

it("omits the comparison if the clock switch leaves the run count the same", async () => {
  mount();
  await finish(2);
  click("monitor-clock-utc");
  await finish(2);
  expect(delta()).toBe("");
  expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
});
