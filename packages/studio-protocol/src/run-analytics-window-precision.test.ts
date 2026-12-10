import { expect, it } from "vitest";
import { parseStudioRunAnalyticsQuery } from "./run-analytics-query.js";

const window = { since: "2026-05-09T00:00:00Z", until: "2026-05-10T00:00:00Z" };

it.each([
  ["since", "2026-05-09T00:00:00.0001Z"],
  ["until", "2026-05-10T01:00:00.123000001+01:00"]
])("rejects a sub-millisecond %s rather than shifting the window", (field, value) => {
  const params = new URLSearchParams({ ...window, [field]: value });
  expect(() => parseStudioRunAnalyticsQuery(params)).toThrowError(expect.objectContaining({ status: 400, details: { field } }));
});

it("preserves millisecond-aligned bounds with additional trailing zeros", () => {
  const params = new URLSearchParams({ since: "2026-05-09T01:00:00.123000+01:00", until: "2026-05-10T00:00:00.000000Z" });
  expect(parseStudioRunAnalyticsQuery(params)).toMatchObject({ since: "2026-05-09T00:00:00.123Z", until: "2026-05-10T00:00:00.000Z" });
});
