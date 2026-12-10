import { describe, expect, it, vi } from "vitest";
import * as temporal from "./relative-time.js";
import type { ResolvedQueryTimeInterval } from "./relative-time.js";

// Test-only absent-capability shim: on the pinned base, new positive assertions fail
// at assertion level rather than failing module collection. No product fallback.
const resolve = (temporal as { resolveQueryTimeInterval?: (
  question: string, now: string | undefined, options?: { readonly hemisphere?: "north" | "south" }
) => ResolvedQueryTimeInterval | undefined }).resolveQueryTimeInterval ?? (() => undefined);
const clock = "2024-03-01T12:00:00Z";

function interval(phrase: string, now: string, startDay: string, endDayExclusive: string, granularity: string) {
  const question = `Which museum did Ada visit ${phrase}?`;
  const actual = resolve(question, now);
  expect(actual).toMatchObject({ phrase, startDay, endDayExclusive, granularity });
  expect(question.slice(actual!.startOffset, actual!.endOffset)).toBe(phrase);
}

describe("request-anchored query intervals", () => {
  it("resolves UTC leap/year boundaries and verbatim UTF-16 offsets", () => {
    interval("yesterday", clock, "2024-02-29", "2024-03-01", "day");
    interval("yesterday", "2023-01-01", "2022-12-31", "2023-01-01", "day");
    const question = "\u{1D400} Which museum did Ada visit Yesterday?";
    const result = resolve(question, "2024-03-01T00:30:00+02:00");
    expect(result).toMatchObject({ anchorDay: "2024-02-29", startDay: "2024-02-28", endDayExclusive: "2024-02-29", phrase: "Yesterday" });
    expect(result!.startOffset).toBe(question.indexOf("Yesterday"));
    expect(question.slice(result!.startOffset, result!.endOffset)).toBe("Yesterday");
    expect(resolve("today", "2024-02-29T23:30:00-02:00")?.anchorDay).toBe("2024-03-01");
    expect(resolve("today", "2024-03-01T12:00:00.123Z")?.anchorDay).toBe("2024-03-01");
  });

  it.each([
    ["today", "2024-01-01", "2024-01-01", "2024-01-02", "day"],
    ["tomorrow", "2023-12-31", "2024-01-01", "2024-01-02", "day"],
    ["last week", "2024-01-01", "2023-12-25", "2024-01-01", "week"],
    ["this week", "2024-01-07", "2024-01-01", "2024-01-08", "week"],
    ["next week", "2023-12-31", "2024-01-01", "2024-01-08", "week"],
    ["last month", "2024-01-31", "2023-12-01", "2024-01-01", "month"],
    ["this month", "2024-02-29", "2024-02-01", "2024-03-01", "month"],
    ["next month", "2023-12-31", "2024-01-01", "2024-02-01", "month"],
    ["last year", "2024-01-01", "2023-01-01", "2024-01-01", "year"],
    ["this year", "2024-07-15", "2024-01-01", "2025-01-01", "year"],
    ["next year", "2024-12-31", "2025-01-01", "2026-01-01", "year"],
    ["two months ago", "2024-03-31", "2024-01-01", "2024-02-01", "month"],
    ["1 month ago", "2024-03-31", "2024-02-01", "2024-03-01", "month"],
    ["two weeks ago", "2024-01-07", "2023-12-18", "2023-12-25", "week"],
    ["2 years ago", "2024-03-31", "2022-01-01", "2023-01-01", "year"],
    ["an year ago", "2024-03-31", "2023-01-01", "2024-01-01", "year"],
    ["a day ago", "2024-03-01", "2024-02-29", "2024-03-01", "day"],
    ["twelve days ago", "2024-03-01", "2024-02-18", "2024-02-19", "day"],
    ["99 days ago", "2024-03-01", "2023-11-23", "2023-11-24", "day"]
  ])("keeps the whole interval for %s at %s", interval);

  it("requires explicit hemisphere and uses the most recently completed summer", () => {
    expect(resolve("last summer", clock)).toBeUndefined();
    for (const [hemisphere, now, startDay, endDayExclusive] of [
      ["north", "2024-10-04", "2024-06-01", "2024-09-01"],
      ["north", "2024-07-15", "2023-06-01", "2023-09-01"],
      ["north", "2024-09-01", "2024-06-01", "2024-09-01"],
      ["south", "2024-04-01", "2023-12-01", "2024-03-01"],
      ["south", "2024-01-15", "2022-12-01", "2023-03-01"]
    ] as const) {
      expect(resolve("last summer", now, { hemisphere })).toMatchObject({ startDay, endDayExclusive, granularity: "season" });
    }
  });

  it("requires a year cue for full named months", () => {
    for (const phrase of ["March", "in March", "this Mar", "in March 24"]) expect(resolve(phrase, clock)).toBeUndefined();
    interval("this March", "2024-10-04", "2024-03-01", "2024-04-01", "month");
    interval("in March 2022", clock, "2022-03-01", "2022-04-01", "month");
    interval("in December 2023", clock, "2023-12-01", "2024-01-01", "month");
  });

  it.each([
    "before yesterday", "after yesterday", "since last week", "until yesterday", "between yesterday", "from yesterday", "through yesterday",
    "about two months ago", "around yesterday", "roughly yesterday", "approximately yesterday", "at least two days ago", "at-most two days ago",
    "not yesterday", "except last week", "not on yesterday", "yesterday or last week", "yesterday yesterday", "yesterday or earlier", "yesterday through today",
    "yesterday, or earlier", "yesterday and earlier", "yesterday; or the day before", "yesterday but after the move",
    "last weekend", "a few weeks ago", "two months after the move", "that summer", "the following year", "recently", "in spring", "back then",
    "yesterday; recently", "yesterday and in March", "yesterday and two months after the move", "yesterday and 2024-02-29", "yesterday and 29 February 2024",
    "Christmas and yesterday", "yesterday and right now", "yesterday and this hour", "yesterday morning", "1,02 days ago",
    "0 days ago", "-2 days ago", "1.5 days ago", "1/2 days ago", "100 days ago", "a couple of weeks ago", "several weeks ago", "some days ago",
    "ayesterday", "yesterdayish", "éyesterday", "yesterdayé"
  ])("declines ambiguous or unsupported temporal wording: %s", (question) => {
    expect(resolve(question, clock, { hemisphere: "north" })).toBeUndefined();
  });

  it.each([
    "no later than yesterday", "no earlier than yesterday", "up to yesterday", "other than yesterday",
    "not only yesterday", "not just yesterday", "not just on yesterday", "not only on yesterday",
    "yesterday and last quarter", "yesterday and this quarter", "yesterday and next quarter",
    "yesterday and two quarters ago", "last quarter and yesterday"
  ])("does not narrow an open, complementary or multi-period request: %s", (phrase) => {
    expect(resolve(`Which museums did Ada visit ${phrase}?`, clock)).toBeUndefined();
  });

  it("keeps relation negation rather than treating every not as temporal", () => {
    expect(resolve("Which museums did Ada not visit yesterday?", clock)?.startDay).toBe("2024-02-29");
    expect(resolve("Did Ada visit not yesterday?", clock)).toBeUndefined();
    expect(resolve("Which museum did Ada visit yesterday? The author is Bora.", clock)?.startDay).toBe("2024-02-29");
    expect(resolve("Ada visited the museum. Yesterday?", clock)?.startDay).toBe("2024-02-29");
  });

  it.each([
    undefined, "", " ", "2024-03-01T12:00:00", "March 1 2024", "2024-3-1", "2023-02-29", "2024-04-31",
    "2024-03-01T24:00:00Z", "2024-03-01T12:60:00Z", "2024-03-01T12:00:60Z", "2024-03-01T12:00:00+14:01",
    "2024-03-01T12:00:00+15:00", "2024-03-01T12:00:00+01:60", "2024-03-01T12:00:00.1234Z", "x".repeat(65),
    "0999-12-31", "10000-01-01"
  ])("rejects invalid request clock %s", (now) => {
    expect(resolve("yesterday", now)).toBeUndefined();
  });

  it("bounds arithmetic and input without reading a process clock", () => {
    const spy = vi.spyOn(Date, "now").mockImplementation(() => { throw new Error("clock read"); });
    try {
      expect(resolve("x".repeat(4087) + " yesterday", clock)).toBeUndefined();
      expect(resolve("yesterday", "1000-01-01")).toBeUndefined();
      expect(resolve("today", "9999-12-31")).toBeUndefined();
      expect(resolve("next year", "9999-01-01")).toBeUndefined();
      expect(resolve("today", "1000-01-01T00:00:00+14:00")).toBeUndefined();
      expect(resolve("last month", clock)).toEqual(resolve("last month", clock));
      expect(spy).not.toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  it("does not change source-relative annotations or their precision", () => {
    expect(temporal.resolveEventTimes("I visited yesterday.", "2023-10-04")).toEqual([
      { phrase: "yesterday", resolved: "3 October 2023", granularity: "day" }
    ]);
    expect(temporal.resolveEventTimes("last week; two weeks ago; last month", "2023-10-04")).toEqual([
      { phrase: "last week", resolved: "the week before 4 October 2023", granularity: "week" },
      { phrase: "two weeks ago", resolved: "20 September 2023", granularity: "day" },
      { phrase: "last month", resolved: "September 2023", granularity: "month" }
    ]);
    expect(temporal.MAX_RESOLUTIONS_PER_MEMORY).toBe(3);
  });
});
