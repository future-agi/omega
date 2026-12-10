// A window over 1000 buckets is refused with what to change: a larger bucket that exists (hour or day for 5m, day for
// hour) or a shorter window. The refusal keeps code invalid_request, status 400 and field bucket.

import { describe, expect, it } from "vitest";
import { parseStudioRunAnalyticsQuery, StudioProtocolError } from "./index.js";

function refusal(search: string): { code: string; status: number; message: string; details: unknown } {
  try { parseStudioRunAnalyticsQuery(new URLSearchParams(search), "2026-11-28T12:00:00.000Z"); } catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    return { code: error.code, status: error.status, message: error.message, details: error.details };
  }
  throw new Error(`accepted: ${search}`);
}
const refused = (message: string) => ({ code: "invalid_request", status: 400, message, details: { field: "bucket" } });

describe("run analytics windows over 1000 buckets", () => {
  it("names hour or day for a 5m bucket", () => {
    expect(refusal("since=2026-11-01T00:00:00Z&until=2026-11-28T00:00:00Z&bucket=5m"))
      .toEqual(refused("The window must fit in 1000 buckets; choose a larger bucket (hour or day) or shorten the window."));
  });

  it("names day for an hour bucket", () => {
    expect(refusal("since=2026-01-01T00:00:00Z&until=2026-11-28T00:00:00Z&bucket=hour"))
      .toEqual(refused("The window must fit in 1000 buckets; choose a larger bucket (day) or shorten the window."));
  });

  it("says to shorten the window for a day bucket", () => {
    expect(refusal("since=2020-01-01T00:00:00Z&until=2026-11-28T00:00:00Z&bucket=day"))
      .toEqual(refused("The window must fit in 1000 buckets; shorten the window."));
  });
});
