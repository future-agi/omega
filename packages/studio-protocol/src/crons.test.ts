// Crons: the schedule parser's table (five fields, the four aliases, ranges, steps, names, time zones), every refusal
// with its sentence, the next time a schedule fires (month ends, leap days, the day-of-month and day-of-week rule, and
// daylight saving changes in both directions), the last time it fired within a span (with a bounded number of
// searches near a change), and the cron create and update requests.
import { describe, expect, it } from "vitest";
import {
  lastStudioCronTimeWithin, nextStudioCronTime, parseStudioCronCreate, parseStudioCronSchedule, parseStudioCronUpdate, studioCronCreatedBy,
  StudioCronError, StudioProtocolError, STUDIO_CRON_ALIASES, STUDIO_CRON_LIMIT
} from "./index.js";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());
const next = (schedule: string, after: string, timezone?: string) => iso(nextStudioCronTime(parseStudioCronSchedule(schedule, timezone), at(after)));

function refusal(parse: () => unknown): StudioCronError {
  try { parse(); } catch (error) {
    if (error instanceof StudioCronError) return error;
    throw error;
  }
  throw new Error("expected the schedule to be refused");
}

const SCHEDULE = "schedule must be a cron expression of five fields: minute, hour, day of month, month and day of week.";
const SIX = "schedule has six fields; a cron takes five (minute, hour, day of month, month and day of week) and no seconds field.";
const SUB_MINUTE = "schedule fires more than once a minute; the shortest interval a cron takes is one minute (* * * * *).";
const ALIAS = "schedule names an alias a cron does not take; use @hourly, @daily, @weekly or @monthly, or five fields.";
const NEVER = "schedule never fires: no date has that day of month in that month.";
const ZONE = "timezone must be an IANA time zone name, such as Europe/Berlin.";
const field = (name: string, rule: string) => `schedule's ${name} field takes ${rule}: a number, a range a-b, *, a step /n, or a list of these separated by commas.`;

describe("the schedule parser's table", () => {
  it.each([
    ["* * * * *", { minutes: 60, hours: 24, days: 31, months: 12, weekdays: 7 }],
    ["*/15 * * * *", { minutes: [0, 15, 30, 45] }],
    ["5/20 * * * *", { minutes: [5, 25, 45] }],
    ["10-30/10 * * * *", { minutes: [10, 20, 30] }],
    ["0,30 9-11 * * *", { minutes: [0, 30], hours: [9, 10, 11] }],
    ["0 0 1,15 * *", { days: [1, 15] }],
    ["0 0 * JAN,jul *", { months: [1, 7] }],
    ["0 0 * * MON-FRI", { weekdays: [1, 2, 3, 4, 5] }],
    ["0 0 * * 5-7", { weekdays: [0, 5, 6] }],
    ["0 0 * * 7", { weekdays: [0] }],
    ["0 0 * * sun", { weekdays: [0] }]
  ])("%s", (expression, expected) => {
    const parsed = parseStudioCronSchedule(expression);
    for (const [key, value] of Object.entries(expected)) {
      const values = parsed[key as "minutes"];
      if (typeof value === "number") expect(values, key).toHaveLength(value);
      else expect(values, key).toEqual(value);
    }
    expect(parsed.timezone).toBe("UTC");
    expect(parsed.expression).toBe(expression);
  });

  it("takes the four aliases, in any case, and nothing else that starts with @", () => {
    expect(Object.keys(STUDIO_CRON_ALIASES)).toEqual(["@hourly", "@daily", "@weekly", "@monthly"]);
    expect(parseStudioCronSchedule("@hourly").fields).toBe("0 * * * *");
    expect(parseStudioCronSchedule("@daily").fields).toBe("0 0 * * *");
    expect(parseStudioCronSchedule("@weekly").fields).toBe("0 0 * * 0");
    expect(parseStudioCronSchedule("@MONTHLY").fields).toBe("0 0 1 * *");
    expect(parseStudioCronSchedule("@MONTHLY").expression).toBe("@MONTHLY");
    for (const alias of ["@yearly", "@annually", "@reboot", "@midnight", "@every 5m"]) {
      expect(refusal(() => parseStudioCronSchedule(alias)).message, alias).toBe(ALIAS);
    }
  });

  it("refuses a six-field expression, and one under a minute with the one-minute floor", () => {
    expect(refusal(() => parseStudioCronSchedule("0 * * * * *")).message).toBe(SIX);
    expect(refusal(() => parseStudioCronSchedule("0 0 0 * * 2026")).message).toBe(SIX);
    for (const expression of ["* * * * * *", "*/10 * * * * *", "0,30 * * * * *", "0-1 * * * * *"]) {
      const error = refusal(() => parseStudioCronSchedule(expression));
      expect(error.message, expression).toBe(SUB_MINUTE);
      expect(error.code).toBe("invalid_cron");
      expect(error.status).toBe(400);
      expect(error.details).toEqual({ field: "schedule" });
    }
  });

  it("refuses another number of fields, an empty or non-text schedule", () => {
    for (const value of ["* * * *", "0 0 0 0 * * *", "", "   ", 42, null, "* ".repeat(101)]) {
      expect(refusal(() => parseStudioCronSchedule(value)).message, String(value)).toBe(SCHEDULE);
    }
  });

  it.each([
    ["60 * * * *", field("minute", "0 to 59")],
    ["*/0 * * * *", field("minute", "0 to 59")],
    ["30-10 * * * *", field("minute", "0 to 59")],
    ["* 24 * * *", field("hour", "0 to 23")],
    ["* * 0 * *", field("day of month", "1 to 31")],
    ["* * L * *", field("day of month", "1 to 31")],
    ["* * ? * *", field("day of month", "1 to 31")],
    ["* * 15W * *", field("day of month", "1 to 31")],
    ["* * * 13 *", field("month", "1 to 12 or JAN to DEC")],
    ["* * * * 8", field("day of week", "0 to 7 (0 and 7 are Sunday) or SUN to SAT")],
    ["* * * * 5#3", field("day of week", "0 to 7 (0 and 7 are Sunday) or SUN to SAT")],
    ["* * * * FRIDAY", field("day of week", "0 to 7 (0 and 7 are Sunday) or SUN to SAT")]
  ])("refuses %s with the field's own sentence", (expression, sentence) => {
    expect(refusal(() => parseStudioCronSchedule(expression)).message).toBe(sentence);
  });

  it("refuses a schedule that never fires", () => {
    expect(refusal(() => parseStudioCronSchedule("0 0 30 2 *")).message).toBe(NEVER);
    expect(refusal(() => parseStudioCronSchedule("0 0 31 4,6,9,11 *")).message).toBe(NEVER);
    // 29 February fires every four years: kept.
    expect(parseStudioCronSchedule("0 12 29 2 *").days).toEqual([29]);
  });

  it("reads a time zone by its IANA name, default UTC, and refuses any other", () => {
    expect(parseStudioCronSchedule("0 9 * * *", "Europe/Berlin").timezone).toBe("Europe/Berlin");
    expect(parseStudioCronSchedule("0 9 * * *", undefined).timezone).toBe("UTC");
    expect(parseStudioCronSchedule("0 9 * * *", null).timezone).toBe("UTC");
    for (const zone of ["Mars/Olympus_Mons", "", "../etc/passwd", "Europe Berlin", 5, "x".repeat(65)]) {
      const error = refusal(() => parseStudioCronSchedule("0 9 * * *", zone));
      expect(error.message, String(zone)).toBe(ZONE);
      expect(error.details).toEqual({ field: "timezone" });
    }
  });

  it("caps a deployment at 50 crons", () => {
    expect(STUDIO_CRON_LIMIT).toBe(50);
  });
});

describe("the next time a schedule fires (UTC)", () => {
  it.each([
    ["*/15 * * * *", "2026-11-12T10:07:30.000Z", "2026-11-12T10:15:00.000Z"],
    ["* * * * *", "2026-11-12T10:07:00.000Z", "2026-11-12T10:08:00.000Z"],
    ["0 0 1 * *", "2026-01-31T12:00:00.000Z", "2026-02-01T00:00:00.000Z"],
    ["0 0 1 * *", "2026-02-01T00:00:00.000Z", "2026-03-01T00:00:00.000Z"],
    ["0 0 31 * *", "2026-04-01T00:00:00.000Z", "2026-05-31T00:00:00.000Z"],
    ["0 12 29 2 *", "2026-03-01T00:00:00.000Z", "2028-02-29T12:00:00.000Z"],
    ["59 23 31 12 *", "2026-12-31T23:59:00.000Z", "2027-12-31T23:59:00.000Z"],
    ["@hourly", "2026-11-12T10:00:00.000Z", "2026-11-12T11:00:00.000Z"],
    ["@weekly", "2026-11-12T10:00:00.000Z", "2026-11-15T00:00:00.000Z"]
  ])("%s after %s is %s", (schedule, after, expected) => {
    expect(next(schedule, after)).toBe(expected);
  });

  it("matches either day when both day of month and day of week are given, both when one is *", () => {
    // 2026-11-01 is a Sunday: the first Friday (the 6th) comes before the 13th.
    expect(next("0 0 13 * 5", "2026-11-01T00:00:00.000Z")).toBe("2026-11-06T00:00:00.000Z");
    // Saturday the 14th: the next weekday is Monday the 16th.
    expect(next("0 9 * * MON-FRI", "2026-11-14T10:00:00.000Z")).toBe("2026-11-16T09:00:00.000Z");
    // A field that starts with * counts as *: odd days AND Mondays (the 9th is the first).
    expect(next("0 0 */2 * MON", "2026-11-01T00:00:00.000Z")).toBe("2026-11-09T00:00:00.000Z");
  });

  it("reads the fields on the zone's wall clock", () => {
    expect(next("0 9 * * *", "2026-11-12T00:00:00.000Z", "Asia/Kolkata")).toBe("2026-11-12T03:30:00.000Z");
    expect(next("0 9 * * *", "2026-11-12T00:00:00.000Z", "America/New_York")).toBe("2026-11-12T14:00:00.000Z");
  });
});

describe("daylight saving changes", () => {
  it("a fixed local time the clock skips fires at the first minute after the change (Berlin, 29 March 2026)", () => {
    expect(next("30 2 * * *", "2026-03-28T12:00:00.000Z", "Europe/Berlin")).toBe("2026-03-29T01:00:00.000Z");
    expect(next("30 2 * * *", "2026-03-29T01:00:00.000Z", "Europe/Berlin")).toBe("2026-03-30T00:30:00.000Z");
    expect(next("0 2 * * *", "2026-03-07T12:00:00.000Z", "America/New_York")).toBe("2026-03-08T07:00:00.000Z");
  });

  it("a cron that follows the clock skips the minutes the change removes", () => {
    // 01:30 CET, then 02:00 and 02:30 do not exist: 03:00 CEST is the next half hour.
    expect(next("*/30 * * * *", "2026-03-29T00:30:00.000Z", "Europe/Berlin")).toBe("2026-03-29T01:00:00.000Z");
  });

  it("a fixed local time the clock repeats fires on its first pass only (Berlin, 25 October 2026)", () => {
    expect(next("30 2 * * *", "2026-10-24T12:00:00.000Z", "Europe/Berlin")).toBe("2026-10-25T00:30:00.000Z");
    expect(next("30 2 * * *", "2026-10-25T00:30:00.000Z", "Europe/Berlin")).toBe("2026-10-26T01:30:00.000Z");
    expect(next("30 1 * * *", "2026-10-31T12:00:00.000Z", "America/New_York")).toBe("2026-11-01T05:30:00.000Z");
    expect(next("30 1 * * *", "2026-11-01T05:30:00.000Z", "America/New_York")).toBe("2026-11-02T06:30:00.000Z");
  });

  it("a cron that follows the clock fires in both passes of the repeated hour", () => {
    const schedule = parseStudioCronSchedule("*/30 * * * *", "Europe/Berlin");
    const times: Array<string | null> = [];
    let cursor = at("2026-10-25T00:00:00.000Z");
    for (let index = 0; index < 4; index += 1) {
      const found = nextStudioCronTime(schedule, cursor);
      times.push(iso(found));
      cursor = found!;
    }
    expect(times).toEqual(["2026-10-25T00:30:00.000Z", "2026-10-25T01:00:00.000Z", "2026-10-25T01:30:00.000Z", "2026-10-25T02:00:00.000Z"]);
  });
});

describe("the last time a schedule fired within a span (what a skipped firing shows)", () => {
  it("is the latest firing in the span, or null", () => {
    const everyMinute = parseStudioCronSchedule("* * * * *");
    expect(iso(lastStudioCronTimeWithin(everyMinute, at("2026-11-12T10:00:00.000Z"), at("2026-11-12T10:05:30.000Z")))).toBe("2026-11-12T10:05:00.000Z");
    const monthly = parseStudioCronSchedule("@monthly");
    expect(iso(lastStudioCronTimeWithin(monthly, at("2026-01-15T00:00:00.000Z"), at("2026-04-10T00:00:00.000Z")))).toBe("2026-04-01T00:00:00.000Z");
    expect(lastStudioCronTimeWithin(monthly, at("2026-01-02T00:00:00.000Z"), at("2026-01-20T00:00:00.000Z"))).toBeNull();
    expect(lastStudioCronTimeWithin(monthly, at("2026-02-01T00:00:00.000Z"), at("2026-02-01T00:00:00.000Z"))).toBe(at("2026-02-01T00:00:00.000Z"));
  });

  it("is found near a daylight saving change with a few searches for the next time, not one per firing in the span", () => {
    const formatToParts = Intl.DateTimeFormat.prototype.formatToParts;
    let reads = 0;
    Intl.DateTimeFormat.prototype.formatToParts = function (this: Intl.DateTimeFormat, date?: Date | number) {
      reads += 1;
      return formatToParts.call(this, date);
    };
    try {
      // A minutely cron fires at every minute in these zones. Stopped three days before a change, back after it.
      const minutely: ReadonlyArray<readonly [string, string, string, string]> = [
        ["America/New_York", "2026-03-05T07:00:00.000Z", "2026-03-08T19:00:30.000Z", "2026-03-08T19:00:00.000Z"],
        ["America/New_York", "2026-10-29T06:00:00.000Z", "2026-11-01T18:00:30.000Z", "2026-11-01T18:00:00.000Z"],
        ["Europe/Berlin", "2026-03-26T01:00:00.000Z", "2026-03-29T13:00:30.000Z", "2026-03-29T13:00:00.000Z"],
        // In the second pass of the repeated hour (02:30 CET).
        ["Europe/Berlin", "2026-10-22T01:00:00.000Z", "2026-10-25T01:30:30.000Z", "2026-10-25T01:30:00.000Z"]
      ];
      for (const [zone, from, to, last] of minutely) {
        reads = 0;
        expect(iso(lastStudioCronTimeWithin(parseStudioCronSchedule("* * * * *", zone), at(from), at(to))), `${zone} ${to}`).toBe(last);
        expect(reads, `${zone} ${to}`).toBeLessThan(20_000);
      }
    } finally {
      Intl.DateTimeFormat.prototype.formatToParts = formatToParts;
    }
    // Sparser schedules keep the daylight saving rule: both passes of a repeated hour, and a skipped local time at the
    // first minute after the change.
    expect(iso(lastStudioCronTimeWithin(parseStudioCronSchedule("0 * * * *", "America/New_York"), at("2026-11-01T00:00:00.000Z"), at("2026-11-01T06:30:00.000Z"))))
      .toBe("2026-11-01T06:00:00.000Z");
    expect(iso(lastStudioCronTimeWithin(parseStudioCronSchedule("30 2 * * *", "Europe/Berlin"), at("2026-03-28T12:00:00.000Z"), at("2026-03-29T12:00:00.000Z"))))
      .toBe("2026-03-29T01:00:00.000Z");
  });
});

describe("the cron create and update requests", () => {
  it("splits the schedule from the run each firing starts, checked by the run request's parser", () => {
    const parsed = parseStudioCronCreate({ schedule: "*/5 * * * *", timezone: "Europe/Berlin", entry: "greet", input: { name: "Ada" }, metadata: { team: "ops" } });
    expect(parsed.schedule.fields).toBe("*/5 * * * *");
    expect(parsed.schedule.timezone).toBe("Europe/Berlin");
    expect(parsed.run).toMatchObject({ entry: "greet", input: { name: "Ada" }, metadata: { team: "ops" } });
    expect(parsed.runBody).toEqual({ entry: "greet", input: { name: "Ada" }, metadata: { team: "ops" } });
  });

  it("accepts newThread as a boolean mode and strips it from the validated run body", () => {
    const body = { schedule: "* * * * *", entry: "greet", input: { name: "Ada" } };
    expect(() => parseStudioCronCreate({ ...body, newThread: true })).not.toThrow();
    expect(parseStudioCronCreate({ ...body, newThread: true })).toMatchObject({ newThread: true });
    for (const mode of [{}, { newThread: false }]) {
      expect(parseStudioCronCreate({ ...body, ...mode })).toMatchObject({ newThread: false });
    }
    for (const newThread of [true, false]) {
      const parsed = parseStudioCronCreate({ ...body, newThread });
      expect(parsed.runBody).toEqual({ entry: "greet", input: { name: "Ada" } });
      expect(parsed.run).not.toHaveProperty("newThread");
    }
  });

  it("refuses non-boolean newThread values with the mode's own sentence", () => {
    for (const newThread of ["true", 1, null, {}, []]) {
      expect(refusal(() => parseStudioCronCreate({ schedule: "@hourly", input: 1, newThread })))
        .toMatchObject({ code: "invalid_cron", status: 400, message: "newThread must be true or false.", details: { field: "newThread" } });
    }
  });

  it("refuses afterSeconds and onDisconnect with one sentence, and any other field by name", () => {
    const noClient = "A cron cannot set afterSeconds or onDisconnect: it starts its runs at its schedule, with no client attached.";
    expect(refusal(() => parseStudioCronCreate({ schedule: "* * * * *", input: 1, afterSeconds: 5 }))).toMatchObject({ message: noClient, details: { field: "afterSeconds" } });
    expect(refusal(() => parseStudioCronCreate({ schedule: "* * * * *", input: 1, onDisconnect: "cancel" }))).toMatchObject({ message: noClient, details: { field: "onDisconnect" } });
    expect(refusal(() => parseStudioCronCreate({ schedule: "* * * * *", input: 1, sessionId: "s" })))
      .toMatchObject({ code: "invalid_cron", status: 400, message: "cron request has no field sessionId", details: { field: "sessionId" } });
    expect(refusal(() => parseStudioCronCreate({ schedule: "* * * * *", input: 1, endAt: "2027-01-01" })).message).toBe("cron request has no field endAt");
    expect(refusal(() => parseStudioCronCreate([1])).message).toBe("cron request must be a JSON object.");
    expect(refusal(() => parseStudioCronCreate({ schedule: "* * * * * *", input: 1 })).message).toBe(SUB_MINUTE);
  });

  it("passes the run parser's own refusals through (input, webhook)", () => {
    expect(() => parseStudioCronCreate({ schedule: "* * * * *" })).toThrow(StudioProtocolError);
    expect(() => parseStudioCronCreate({ schedule: "* * * * *", input: 1, webhook: "http://plain.example" })).toThrow(StudioProtocolError);
  });

  it("updates paused alone and refuses a body that names no update field, naming the offending field", () => {
    expect(parseStudioCronUpdate({ paused: true })).toEqual({ paused: true });
    expect(parseStudioCronUpdate({ paused: false })).toEqual({ paused: false });
    for (const body of [{}, null, [true]]) {
      expect(refusal(() => parseStudioCronUpdate(body))).toMatchObject({
        code: "invalid_cron", status: 400, message: "cron update takes a JSON object with one or more of paused, schedule, timezone, input, metadata, endTime, config, context, breakpoints, webhook, durability, multitaskStrategy, onRunCompleted, streamMode, streamSubgraphs and streamResumable.", details: { field: "body" }
      });
    }
    expect(refusal(() => parseStudioCronUpdate({ paused: "yes" }))).toMatchObject({
      code: "invalid_cron", status: 400, message: "paused must be true or false.", details: { field: "paused" }
    });
  });

  it("updates any combination of schedule, timezone, input, metadata and pause state", () => {
    const patch = { schedule: "@daily", timezone: "Europe/Berlin", input: null, metadata: { team: "ops" }, paused: true };
    expect(parseStudioCronUpdate(patch)).toEqual(patch);
    expect(parseStudioCronUpdate({ schedule: "  */5 * * * *  " })).toEqual({ schedule: "*/5 * * * *" });
    expect(parseStudioCronUpdate({ timezone: "Europe/Berlin" })).toEqual({ timezone: "Europe/Berlin" });
    // Create treats null as the default timezone; update uses the same validator.
    expect(parseStudioCronUpdate({ timezone: null })).toEqual({ timezone: "UTC" });
    for (const input of [null, false, 0, "", [1, { name: "Ada" }], {}]) {
      expect(parseStudioCronUpdate({ input })).toEqual({ input });
    }
    expect(parseStudioCronUpdate({ metadata: {} })).toEqual({ metadata: {} });
  });

  it("uses create's exact schedule and timezone refusals", () => {
    for (const patch of [
      { schedule: "0 * * * * *" }, { schedule: "*/10 * * * * *" }, { schedule: "@yearly" },
      { schedule: "0 0 30 2 *" }, { schedule: 1 }, { timezone: "Mars/Olympus_Mons" }, { timezone: 42 },
      { schedule: "@yearly", timezone: "Mars/Olympus_Mons" }
    ]) {
      const create = refusal(() => parseStudioCronCreate({ schedule: "@daily", input: null, ...patch }));
      expect(refusal(() => parseStudioCronUpdate(patch)).toJSON()).toEqual(create.toJSON());
    }
  });

  it("names unknown fields and rejects non-object metadata without repeating its value", () => {
    for (const field of ["entry", "newThread", "preset", "afterSeconds", "assistant_id", "__proto__"]) {
      const error = refusal(() => parseStudioCronUpdate(JSON.parse(`{"${field}":"private-value"}`)));
      expect(error).toMatchObject({ code: "invalid_cron", status: 400, details: { field } });
      expect(error.message).not.toContain("private-value");
    }
    for (const metadata of [null, [], "private-value", 1, true]) {
      const error = refusal(() => parseStudioCronUpdate({ metadata }));
      expect(error).toMatchObject({ code: "invalid_cron", status: 400, details: { field: "metadata" } });
      expect(error.message).not.toContain("private-value");
    }
  });

  it("never reads inherited update fields", () => {
    const proto = Object.prototype as Record<string, unknown>;
    Object.assign(proto, { paused: true, schedule: "@yearly", input: "private-value", metadata: null });
    try {
      expect(parseStudioCronUpdate({ timezone: "UTC" })).toEqual({ timezone: "UTC" });
    } finally {
      for (const key of ["paused", "schedule", "input", "metadata"]) delete proto[key];
    }
    // An object that is not a plain JSON object is refused outright, whatever its prototype holds.
    expect(() => parseStudioCronUpdate(Object.create({ paused: true }))).toThrow(StudioCronError);
  });

  it("names who made a cron by a short digest of the token, never the token", () => {
    expect(studioCronCreatedBy(`sha256:${"AB".repeat(32)}`)).toBe("sha256:abababababab");
    expect(studioCronCreatedBy("0123456789abcdef".repeat(4))).toBe("sha256:0123456789ab");
  });
});
