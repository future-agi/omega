// The page's query and example response, checked against the protocol parser and its fixture, without a server.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseStudioRunAnalytics, parseStudioRunAnalyticsQuery } from "@omega/studio-protocol";

const read = (path: string) => readFileSync(new URL(`../../../../${path}`, import.meta.url), "utf8");
const page = read("docs/public-docs/deploy/metrics.md");
const fixture = "packages/studio-protocol/fixtures/run-analytics.json";

test("the included example response is the protocol fixture and parses as an answer", () => {
  const fence = page.match(new RegExp(`<!-- include: ${fixture} -->\\n\`\`\`json\\n([\\s\\S]*?)\\n\`\`\`\\n`));
  assert.ok(fence, "metrics.md includes the run analytics fixture in a json fence");
  const included: unknown = JSON.parse(fence[1]!);
  assert.deepEqual(included, JSON.parse(read(fixture)));
  assert.deepEqual(parseStudioRunAnalytics(included), included);
});

test("the documented query parses to two UTC days grouped by entry", () => {
  const urls = [...page.matchAll(/"http:\/\/127\.0\.0\.1:8080(\/studio\/v1\/runs\/analytics\?[^"]+)"/g)]
    .map((match) => match[1]!.replace("$start", "2026-09-01T00:00:00Z").replace("$end", "2026-09-03T00:00:00Z"))
    .filter((u) => u.includes("by=entry"))
    .map((u) => new URL(u, "http://studio.invalid"));
  assert.equal(urls.length, 1);
  assert.deepEqual(parseStudioRunAnalyticsQuery(urls[0]!.searchParams, "2026-11-01T00:00:00Z"), {
    since: "2026-09-01T00:00:00.000Z", until: "2026-09-03T00:00:00.000Z", bucket: "day", by: "entry"
  });
});
