import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as protocol from "./index.js";
import * as browser from "./client/index.js";

const since = "2026-03-07T05:00:00.000Z", until = "2026-03-10T04:00:00.000Z";
const ny = "America/New_York";
const hour = 3_600_000;
const query = (params: Record<string, string>) => protocol.parseStudioRunAnalyticsQuery(new URLSearchParams(params), until);
const day = (since: string, until: string, zone = ny) => query({ since, until, bucket: "day", zone });
const fixture: protocol.StudioRunAnalytics = JSON.parse(readFileSync(new URL("../fixtures/run-analytics.json", import.meta.url), "utf8"));
const zoneError = { status: 400, code: "invalid_request", details: { field: "zone" } };

function row(createdAt: string): protocol.StudioRunAnalyticsRow {
  return { run: { id: createdAt, status: "succeeded", createdAt, updatedAt: createdAt, workflowId: "w", traceId: createdAt,
    threadId: null, project: null, lastCheckpointId: null, entryId: null }, totals: null, feedback: [] };
}

const starts = (answer: protocol.StudioRunAnalytics) => answer.buckets.map(({ start }) => start);
const hours = (answer: protocol.StudioRunAnalytics) => answer.buckets.map(({ start, end }) => (Date.parse(end) - Date.parse(start)) / hour);
const zonedStarts = (since: string, until: string, bucket: protocol.StudioRunAnalyticsQuery["bucket"], zone: string) =>
  protocol.studioRunAnalyticsBucketStarts(Date.parse(since), Date.parse(until), bucket, zone).map(ms => new Date(ms).toISOString());

describe("run analytics zone", () => {
  it.each(["Mars/Base", "+05:00", "", "A".repeat(65)])("refuses invalid zone %j", zone => {
    expect(() => query({ zone })).toThrowError(expect.objectContaining({ ...zoneError,
      message: "Expected an IANA time zone name, such as Europe/Paris." }));
  });

  it("refuses a repeated zone", () => {
    expect(() => protocol.parseStudioRunAnalyticsQuery(new URLSearchParams([["zone", "UTC"], ["zone", ny]]), until))
      .toThrowError(expect.objectContaining({ ...zoneError, message: "Repeated run analytics parameter." }));
  });

  it.each(["UTC", ny, "america/new_york", "Etc/GMT+5"])("accepts and echoes %s as sent", zone => {
    expect(protocol.isStudioTimeZone(zone)).toBe(true);
    expect(query({ zone })).toEqual({ since: "2026-03-09T04:00:00.000Z", until, bucket: "hour", by: null, zone });
  });

  it("preserves the exact answer when zone is omitted", () => {
    const legacy = protocol.aggregateStudioRunAnalytics([], query({ since, until, bucket: "day" }));
    const explicit = protocol.aggregateStudioRunAnalytics([], day(since, until, "UTC"));
    const { zone, ...window } = explicit.window;
    expect(zone).toBe("UTC");
    expect(JSON.stringify(legacy)).toBe(JSON.stringify({ ...explicit, window }));
    expect(JSON.stringify(legacy)).not.toContain('"zone"');
    expect(starts(legacy)).toEqual(["2026-03-07T00:00:00.000Z", "2026-03-08T00:00:00.000Z", "2026-03-09T00:00:00.000Z", "2026-03-10T00:00:00.000Z"]);
  });

  it("does not read an inherited zone during aggregation", () => {
    const window = query({ since, until, bucket: "day" });
    const inherited = Object.assign(Object.create({ zone: ny }), window) as typeof window;
    expect(protocol.aggregateStudioRunAnalytics([], inherited)).toEqual(protocol.aggregateStudioRunAnalytics([], window));
  });

  it("parses a strict window with or without a string zone", () => {
    expect(protocol.parseStudioRunAnalytics(fixture)).toEqual(fixture);
    const answer = { ...fixture, window: { ...fixture.window, zone: ny } };
    expect(protocol.parseStudioRunAnalytics(answer)).toEqual(answer);
    expect(() => protocol.parseStudioRunAnalytics({ ...answer, window: { ...answer.window, zone: 0 } }))
      .toThrowError(expect.objectContaining({ status: 502, details: { field: "$.window.zone" } }));
    expect(() => protocol.parseStudioRunAnalytics({ ...answer, window: { ...answer.window, extra: true } })).toThrow(protocol.StudioProtocolError);
    const { by: _by, ...missing } = answer.window;
    expect(() => protocol.parseStudioRunAnalytics({ ...answer, window: missing })).toThrow(protocol.StudioProtocolError);
  });

  it("puts runs on their local dates across the 23-hour spring day", () => {
    const answer = protocol.aggregateStudioRunAnalytics([row("2026-03-08T04:30:00Z"), row("2026-03-08T05:30:00Z")], day(since, until));
    expect(starts(answer)).toEqual([since, "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z"]);
    expect(hours(answer)).toEqual([24, 23, 24]);
    expect(answer.buckets.map(({ total }) => total.runs)).toEqual([1, 1, 0]);
    expect(answer.buckets.at(-1)?.end).toBe(until);
  });

  it("includes a 25-hour fall day and both instants of a repeated hour", () => {
    const answer = protocol.aggregateStudioRunAnalytics([], day("2026-10-31T04:00:00Z", "2026-11-03T05:00:00Z"));
    expect(starts(answer)).toEqual(["2026-10-31T04:00:00.000Z", "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z"]);
    expect(hours(answer)).toEqual([24, 25, 24]);
    expect(zonedStarts("2026-11-01T05:30:00Z", "2026-11-01T07:00:00Z", "hour", ny))
      .toEqual(["2026-11-01T05:00:00.000Z", "2026-11-01T06:00:00.000Z", "2026-11-01T07:00:00.000Z"]);
  });

  it("aligns to the local whole hour and reports local calendar parts", () => {
    const params = { since: "2026-03-07T05:15:00Z", until: "2026-03-07T07:00:00Z", zone: "Asia/Kolkata" };
    const answer = protocol.aggregateStudioRunAnalytics([], query(params));
    expect(starts(answer)).toEqual(["2026-03-07T04:30:00.000Z", "2026-03-07T05:30:00.000Z", "2026-03-07T06:30:00.000Z"]);
    expect(answer.buckets.at(-1)?.end).toBe("2026-03-07T07:30:00.000Z");
    expect(protocol.studioZoneParts(Date.parse(answer.buckets[0]!.start), params.zone)).toEqual({ year: 2026, month: 3, day: 7, hour: 10, minute: 0, second: 0 });
  });

  it("aligns 5-minute marks even with a historical sub-minute offset", () => {
    expect(zonedStarts("1900-01-01T00:00:00Z", "1900-01-01T00:04:00Z", "5m", "Asia/Kolkata"))
      .toEqual(["1899-12-31T23:58:50.000Z", "1900-01-01T00:03:50.000Z", "1900-01-01T00:08:50.000Z"]);
  });

  it("starts a day at its first instant when midnight is skipped", () => {
    expect(zonedStarts("2026-09-06T04:40:00Z", "2026-09-07T05:00:00Z", "day", "America/Santiago"))
      .toEqual(["2026-09-06T04:00:00.000Z", "2026-09-07T03:00:00.000Z", "2026-09-08T03:00:00.000Z"]);
  });

  it("does not invent a bucket for a skipped calendar date", () => {
    expect(zonedStarts("2011-12-29T10:00:00Z", "2011-12-31T10:00:00Z", "day", "Pacific/Apia"))
      .toEqual(["2011-12-29T10:00:00.000Z", "2011-12-30T10:00:00.000Z", "2011-12-31T10:00:00.000Z"]);
  });

  it("counts the zoned buckets for the 1000-bucket cap", () => {
    const since = "2024-04-01T04:00:00.000Z", until = new Date(Date.parse(since) + (1000 * 24 + 1) * hour).toISOString();
    expect(protocol.aggregateStudioRunAnalytics([], day(since, until)).buckets).toHaveLength(1000);
    const plusOne = new Date(Date.parse(until) + 1).toISOString();
    expect(() => day(since, plusOne)).toThrowError(expect.objectContaining({ status: 400, details: { field: "bucket" } }));
    expect(() => query({ since, until, bucket: "day" })).toThrowError(expect.objectContaining({ status: 400, details: { field: "bucket" } }));
  });

  it("keeps the zone clock out of the browser entry, which only sends the zone, and serves it from its own entry", async () => {
    const zone = await import("./run-analytics-zone.js");
    expect(protocol.studioZoneParts).toBe(zone.studioZoneParts);
    expect(protocol.studioRunAnalyticsBucketStarts).toBe(zone.studioRunAnalyticsBucketStarts);
    expect(Object.hasOwn(browser, "studioZoneParts")).toBe(false);
    expect(Object.hasOwn(browser, "parseStudioRunAnalyticsQuery")).toBe(false);
    const exported = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).exports["./zone"];
    expect(exported).toEqual({ types: "./dist/run-analytics-zone.d.ts", import: "./dist/run-analytics-zone.js" });
  });

  it("sends the named zone through the browser client", async () => {
    const answer = { ...fixture, window: { ...fixture.window, zone: "Etc/GMT+5" } }, sent: string[] = [];
    const send = async <T>(_method: string, path: string): Promise<T> => { sent.push(path); return answer as T; };
    expect(await browser.getRunAnalytics({ send }, { zone: answer.window.zone })).toEqual(answer);
    expect(sent).toEqual(["/studio/v1/runs/analytics?zone=Etc%2FGMT%2B5"]);
  });
});
