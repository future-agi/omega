import { readFileSync } from "node:fs";
import type { StudioRunAnalytics } from "@omega/studio-protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LineChart } from "./LineChart.js";
import { bucketLocalWords, bucketReaderWords, bucketTickWords, bucketUtcWords, monitorCharts, utcDayNote, windowSpanWords, type MonitorChart } from "./monitor-model.js";
import { partialWords } from "./monitor-time.js";

const fixture = JSON.parse(readFileSync(new URL("../../../studio-protocol/fixtures/run-analytics.json", import.meta.url), "utf8")) as StudioRunAnalytics;
const HOUR = 3_600_000;
const at = (iso: string, plus = 0) => new Date(Date.parse(iso) + plus).toISOString();
const textOf = (markup: string) => markup.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");
const zone = "Asia/Kolkata";

describe("Monitor time words", () => {
  it("labels an hour tick and a day tick in UTC", () => {
    expect(bucketTickWords("2026-05-01T14:00:00.000Z", "2026-05-01T15:00:00.000Z")).toBe("May 1, 14:00 UTC");
    expect(bucketTickWords("2026-05-01T00:00:00.000Z", "2026-05-02T00:00:00.000Z")).toBe("May 1 UTC");
  });

  it("words a bucket's range in UTC or in a specified zone", () => {
    expect(bucketUtcWords("2026-05-01T14:00:00.000Z", "2026-05-01T15:00:00.000Z")).toBe("May 1, 14:00–15:00 UTC");
    expect(bucketUtcWords("2026-05-01T00:00:00.000Z", "2026-05-02T00:00:00.000Z")).toBe("May 1 (UTC day)");
    expect(bucketUtcWords("2026-05-01T23:00:00.000Z", "2026-05-02T00:00:00.000Z")).toBe("May 1, 23:00–24:00 UTC");
    expect(bucketLocalWords("2026-05-01T14:00:00.000Z", "2026-05-01T15:00:00.000Z", zone)).toBe("your time May 1, 19:30–20:30");
    expect(bucketLocalWords("2026-05-01T00:00:00.000Z", "2026-05-02T00:00:00.000Z", zone)).toBe("your time May 1, 05:30 – May 2, 05:30");
  });

  it("names the window in one clock, with dates alone for whole days", () => {
    expect(windowSpanWords(fixture.window.since, fixture.window.until)).toBe("May 1, 00:00 – May 3, 00:00 UTC");
    expect(windowSpanWords(fixture.window.since, fixture.window.until, undefined, "day")).toBe("May 1 – May 3 UTC");
    expect(windowSpanWords(fixture.window.since, fixture.window.until, zone, "day")).toBe("May 1, 05:30 – May 3, 05:30 your time");
  });

  it("uses the selected clock in chart summaries and partial bucket words", () => {
    for (const chart of monitorCharts(fixture)) expect(chart.summary).toMatch(/from May 1 to May 3 UTC/);
    const spring = { start: "2026-03-08T05:00:00Z", end: "2026-03-09T04:00:00Z" };
    const charts = monitorCharts({ ...fixture,
      window: { ...fixture.window, zone: "America/New_York", since: spring.start, until: spring.end },
      buckets: [{ ...fixture.buckets[0]!, ...spring }]
    }, new Date("2026-03-08T16:30:00Z"));
    for (const chart of charts) {
      expect(chart.summary).toMatch(/from Mar 8 to Mar 9 your time/);
      expect(chart.readout?.[0]?.partialWords).toBe("partial: counted up to Mar 8, 12:30");
    }
    expect(charts[0]?.partialNote).toBe("Data runs to Mar 8, 12:30; the current day is partial.");
  });

  it("summarizes an in-progress local hour and all later hours in one cutoff line", () => {
    const start = "2026-11-27T18:00:00Z";
    const buckets = Array.from({ length: 14 }, (_, index) => ({ ...fixture.buckets[0]!,
      start: at(start, index * HOUR), end: at(start, (index + 1) * HOUR) }));
    const [chart] = monitorCharts({ ...fixture, buckets,
      window: { ...fixture.window, bucket: "hour", zone: "America/Los_Angeles", since: start, until: buckets.at(-1)!.end }
    }, new Date("2026-11-27T18:47:00Z"));
    expect(chart?.partialNote).toBe("Data runs to Nov 27, 10:47; the current hour is partial and later hours have not started.");
  });

  it("does not call a complete hour partial when the cutoff is on its boundary", () => {
    const start = "2026-05-01T14:00:00Z";
    const partial = [{ start, end: at(start, HOUR) }];
    expect(partialWords(partial, Date.parse(start) - HOUR, Date.parse(start), undefined, "hour"))
      .toBe("Data runs to May 1, 14:00 UTC; later hours have not started.");
  });

  it("calls the cut bucket current when the clock cuts the window, and last when the window's own end does", () => {
    const start = "2026-05-01T14:00:00Z";
    const partial = [{ start, end: at(start, HOUR) }];
    const cut = Date.parse(start) + HOUR / 2;
    expect(partialWords(partial, Date.parse(start) - HOUR, cut, undefined, "hour", true)).toBe("Data runs to May 1, 14:30 UTC; the current hour is partial.");
    expect(partialWords(partial, Date.parse(start) - HOUR, cut, undefined, "hour")).toBe("Data runs to May 1, 14:30 UTC; the last hour is partial.");
  });

  it("summarizes both cut edges of a historical window", () => {
    const start = "2026-05-01T14:00:00Z";
    const partial = [{ start, end: at(start, HOUR) }, { start: at(start, HOUR), end: at(start, 2 * HOUR) }];
    expect(partialWords(partial, Date.parse(start) + HOUR / 2, Date.parse(start) + 1.5 * HOUR, undefined, "hour"))
      .toBe("Data runs from May 1, 14:30 UTC to May 1, 15:30 UTC; the first and last hours are partial.");
  });

  it("draws short UTC ticks but names both UTC boundaries for a selected bucket", () => {
    const start = "2026-05-01T14:00:00.000Z";
    const points = [0, 1, 2].map((index) => ({ start: at(start, index * HOUR), end: at(start, (index + 1) * HOUR), value: index + 1 }));
    const chart: MonitorChart = { id: "runs", title: "Runs", unit: "runs", series: [{ id: "runs", label: "Runs", points }], format: String, summary: "Runs." };
    const markup = renderToStaticMarkup(<LineChart chart={chart} at={0} />);
    const ticks = [...markup.matchAll(/data-tick="x"[^>]*>([^<]*)</g)].map((match) => match[1]);
    expect(ticks).toEqual(["May 1, 14:00 UTC", "May 1, 15:00 UTC", "May 1, 16:00 UTC"]);
    expect(textOf(markup)).toContain("May 1, 14:00 – May 1, 15:00 (UTC)");
    expect(textOf(markup)).not.toContain("your time");
  });

  it("distinguishes UTC day labels from the local clock", () => {
    const start = "2026-05-01T00:00:00.000Z", end = "2026-05-02T00:00:00.000Z";
    expect(bucketReaderWords(start, end)).toBe("May 1 (UTC day)");
    expect(utcDayNote(start, end, undefined, "America/New_York")).toBe("The first UTC day covers Apr 30, 20:00 – May 1, 20:00 your time.");
    expect(utcDayNote(start, end, undefined, "UTC")).toBeUndefined();
    expect(utcDayNote(start, end, zone, "America/New_York")).toBeUndefined();
  });
});
