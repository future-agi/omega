// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MonitorControls } from "./MonitorControls.js";
import { bucketReaderWords, bucketTickWords, defaultMonitorQuery, windowSpanWords } from "./monitor-model.js";
import { useRunAnalytics } from "./useRunAnalytics.js";

const api = vi.hoisted(() => ({ getRunAnalytics: vi.fn((_query: object) => new Promise(() => {})) }));
vi.mock("../connection/ConnectionProvider.js", () => {
  const connection = { epoch: 1, call: (request: (client: typeof api) => unknown) => request(api) };
  return { useConnection: () => ({ connection, epoch: 1 }) };
});

const zone = "America/New_York";
const clock = () => new Date("2026-11-01T18:20:00.000Z");
let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  api.getRunAnalytics.mockClear();
});

function MonitorProbe() {
  const [query, setQuery] = useState(() => defaultMonitorQuery(clock()));
  useRunAnalytics(query);
  return <MonitorControls query={query} onChange={setQuery} now={clock} busy={false} />;
}

function mount(browserZone = zone) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const resolved = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...resolved.call(this), timeZone: browserZone };
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => root!.render(<MonitorProbe />));
}

const button = (label: string) => [...container!.querySelectorAll("button")].find((item) => item.textContent === label)!;
const dateInput = (field: string) => container!.querySelector<HTMLInputElement>(`[data-testid="monitor-${field}"]`)!;

describe("Monitor clock", () => {
  it("requests the browser zone by default and omits zone under UTC", () => {
    mount();
    expect(api.getRunAnalytics).toHaveBeenLastCalledWith({ since: "2026-10-26T04:00:00.000Z", until: "2026-11-02T05:00:00.000Z", bucket: "day", by: "entry", zone });
    expect(button(`Your time (${zone})`).getAttribute("aria-checked")).toBe("true");
    expect(dateInput("until").value).toBe("2026-11-02T00:00");
    act(() => button("UTC").click());
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
    const request = api.getRunAnalytics.mock.lastCall?.[0];
    expect(request).toEqual({ since: "2026-10-26T00:00:00.000Z", until: "2026-11-02T00:00:00.000Z", bucket: "day", by: "entry" });
    expect(request).not.toHaveProperty("zone");
    expect(button(`Your time (${zone})`).getAttribute("aria-checked")).toBe("false");
    expect(dateInput("until").value).toBe("2026-11-02T00:00");
    act(() => button(`Your time (${zone})`).click());
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(3);
    expect(api.getRunAnalytics).toHaveBeenLastCalledWith(expect.objectContaining({ zone }));
  });

  it("reads again when only the zone in the request changes", () => {
    mount("UTC");
    const first = api.getRunAnalytics.mock.lastCall?.[0];
    expect(first).toHaveProperty("zone", "UTC");
    act(() => button("UTC").click());
    expect(api.getRunAnalytics).toHaveBeenCalledTimes(2);
    const second = api.getRunAnalytics.mock.lastCall?.[0];
    expect(second).not.toHaveProperty("zone");
    expect({ ...second, zone: "UTC" }).toEqual(first);
  });

  it("offers a 30-day preset aligned to local midnights across the clock change", () => {
    mount();
    act(() => button("30 days").click());
    expect(api.getRunAnalytics).toHaveBeenLastCalledWith({ since: "2026-10-03T04:00:00.000Z", until: "2026-11-02T05:00:00.000Z", bucket: "day", by: "entry", zone });
  });

  it("labels a local DST day once, names its length and zone when read, and labels shorter buckets with the chosen clock", () => {
    const start = "2026-11-01T04:00:00.000Z", end = "2026-11-02T05:00:00.000Z";
    expect(bucketTickWords(start, end, zone, "day")).toBe("Nov 1");
    expect(bucketReaderWords(start, end, zone, "day")).toBe("Nov 1 (25 hours, America/New_York)");
    expect(windowSpanWords(start, end, zone)).toBe("Nov 1, 00:00 – Nov 2, 00:00 your time");
    expect(bucketTickWords("2026-11-20T08:30:00Z", "2026-11-20T09:30:00Z", "Asia/Kolkata", "hour")).toBe("Nov 20, 14:00");
    expect(bucketReaderWords("2026-11-20T08:30:00Z", "2026-11-20T09:30:00Z", "Asia/Kolkata", "hour")).toBe("Nov 20, 14:00–15:00");
  });
});
