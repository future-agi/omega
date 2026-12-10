// A refused run analytics bucket names the value that was sent, in the message and in `details.value`, then the three
// buckets the route takes. A value that cannot be shown on one line (empty, too long or holding a control character)
// is not echoed in the message; `details.value` carries it, cut to 64 characters.

import { describe, expect, it } from "vitest";
import { parseStudioRunAnalyticsQuery, StudioProtocolError } from "./index.js";

const NOW = "2026-11-28T12:00:00.000Z";
function refusal(params: URLSearchParams): { code: string; status: number; message: string; details: unknown } {
  try { parseStudioRunAnalyticsQuery(params, NOW); } catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    return { code: error.code, status: error.status, message: error.message, details: error.details };
  }
  throw new Error(`accepted: ${params.toString()}`);
}

describe("a refused run analytics bucket names the value sent", () => {
  it.each(["week", "1h", "HOUR", "5min"])("bucket=%s names the value and the three buckets", (value) => {
    expect(refusal(new URLSearchParams({ bucket: value }))).toEqual({
      code: "invalid_request", status: 400, message: `bucket=${value} is not supported. Expected 5m, hour or day.`, details: { field: "bucket", value }
    });
  });

  it.each([["empty", ""], ["a control character", "da\ny"], ["over 64 characters", "w".repeat(65)]])("a value that is %s is not echoed in the message", (_name, value) => {
    expect(refusal(new URLSearchParams({ bucket: value }))).toEqual({
      code: "invalid_request", status: 400, message: "This bucket is not supported. Expected 5m, hour or day.", details: { field: "bucket", value: value.slice(0, 64) }
    });
  });
});
