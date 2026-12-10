// Each refused run analytics parameter says what to send instead: hour 24 names the next day's 00:00, an offset whose
// '+' arrived as a space says to encode it, and `by=day` points at `bucket=day`. Each keeps code invalid_request, status
// 400 and the field it is about.

import { describe, expect, it } from "vitest";
import { parseStudioRunAnalyticsQuery, StudioProtocolError } from "./index.js";

const NOW = "2026-11-28T12:00:00.000Z";
function refusal(search: string): { code: string; status: number; message: string; details: unknown } {
  try { parseStudioRunAnalyticsQuery(new URLSearchParams(search), NOW); } catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    return { code: error.code, status: error.status, message: error.message, details: error.details };
  }
  throw new Error(`accepted: ${search}`);
}

const HOUR_24 = "Hour 24 is not allowed; for the end of a day use 00:00 on the next date (for example 2026-11-28T00:00:00Z).";

describe("run analytics refusals that say what to send", () => {
  it.each(["since", "until"])("hour 24 in %s names the next date's 00:00", (field) => {
    const other = field === "since" ? "until=2026-11-28T06:00:00Z" : "since=2026-11-27T00:00:00Z";
    expect(refusal(`${field}=2026-11-27T24:00:00Z&${other}`)).toEqual({ code: "invalid_request", status: 400, message: HOUR_24, details: { field } });
  });

  it("an offset whose + arrived as a space says to encode it as %2B", () => {
    expect(refusal("since=2026-11-27T02:00:00+02:00")).toEqual({
      code: "invalid_request", status: 400, message: "Encode + in an offset as %2B.", details: { field: "since" }
    });
    expect(refusal("since=2026-11-27T00:00:00Z&until=2026-11-28T02:00:00.000+02:00")).toEqual({
      code: "invalid_request", status: 400, message: "Encode + in an offset as %2B.", details: { field: "until" }
    });
  });

  it("by=day points at bucket=day", () => {
    expect(refusal("by=day")).toEqual({
      code: "invalid_request", status: 400, message: "Expected entry, status or model for by. For daily rows use bucket=day.", details: { field: "by" }
    });
  });

  it("an encoded offset and a midnight bound are accepted as before", () => {
    expect(parseStudioRunAnalyticsQuery(new URLSearchParams("since=2026-11-27T02:00:00%2B02:00&until=2026-11-28T00:00:00Z"), NOW))
      .toEqual({ since: "2026-11-27T00:00:00.000Z", until: "2026-11-28T00:00:00.000Z", bucket: "hour", by: null });
  });
});
