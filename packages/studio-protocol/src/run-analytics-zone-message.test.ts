// A bound written with a lowercase t or z is refused with the fix (uppercase T and Z, or an offset such as +00:00 sent as
// %2B00:00), and a bound with no zone at all shows an example. Both keep code invalid_request, status 400 and the field.

import { describe, expect, it } from "vitest";
import { parseStudioRunAnalyticsQuery, StudioProtocolError } from "./index.js";

function refusal(search: string): { code: string; status: number; message: string; details: unknown } {
  try { parseStudioRunAnalyticsQuery(new URLSearchParams(search), "2026-11-28T12:00:00.000Z"); } catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    return { code: error.code, status: error.status, message: error.message, details: error.details };
  }
  throw new Error(`accepted: ${search}`);
}
const LOWERCASE = "Expected an ISO instant with an uppercase T and Z, or with an offset such as +00:00 (encoded as %2B00:00 in a query string).";

describe("run analytics bounds with a lowercase or missing zone", () => {
  it.each([["since", "2026-11-27T00:00:00z"], ["until", "2026-11-28t00:00:00Z"], ["since", "2026-11-27t00:00:00.5z"], ["until", "2026-11-28t00:00:00+00:00"]])(
    "%s=%s names the uppercase forms and the offset", (field, value) => {
      const other = field === "since" ? "until=2026-11-28T06:00:00Z" : "since=2026-11-27T00:00:00Z";
      expect(refusal(`${field}=${encodeURIComponent(value)}&${other}`)).toEqual({ code: "invalid_request", status: 400, message: LOWERCASE, details: { field } });
    });

  it("a bound with no zone shows an example with Z", () => {
    expect(refusal("since=2026-11-27T00:00:00&until=2026-11-28T00:00:00Z"))
      .toEqual({ code: "invalid_request", status: 400, message: "Expected an ISO instant with a zone, such as 2026-11-28T00:00:00Z.", details: { field: "since" } });
  });
});
