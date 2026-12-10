// Liveness, keyless: stale detection, retry lineage and orphan handling on the real kernel, with
// an injected clock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./liveness.ts";

export const EXPECTED = [
  "stale: fetch-a failed (error)",
  "retry: a new process, attempt 1 of fetch-a",
  "orphans: fetch-b, fetch-a retry",
  "failed: fetch-b (policy), fetch-a retry (policy)",
  "kill tree again: fetch-a skipped, fetch-b skipped, fetch-a retry skipped, crawl skipped"
];

test("a silent worker fails, its retry records lineage, and orphans fail with their parent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.ok(result.stale[0]?.events.some((event) => event.type === "heartbeat_stale"));
  assert.equal(result.retry.ref.parentProcessId, "crawl", "the retry keeps the same parent");
  assert.deepEqual(result.retry.metadata, { retryOf: "fetch-a", retryCount: 1 });
  assert.ok(result.failed.every((p) => p.events.some((event) => event.type === "orphaned")));
  assert.ok(result.again.every((step) => step.outcome === "skipped"), "a second cascade applies nothing");
});
