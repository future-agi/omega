import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryRecordTtlExpired } from "@omega/memory";
import { main } from "./ttl.ts";

test("an elapsed expiresAt withholds the record from every recall but leaves it in the store", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { hits, replay, stored, expired } = await main();
  assert.deepEqual(hits.map((hit) => hit.record.content), ["The parking code this month is 9921."]);
  // Expiry is judged against the wall clock, so an as-of replay of an earlier instant still hides it.
  assert.deepEqual(replay.map((hit) => hit.record.content), ["The parking code this month is 9921."]);
  assert.equal(stored.length, 3);
  assert.equal(expired.length, 1);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "recalled: The parking code this month is 9921.",
    "recalled as of December 2025: 1 record(s)",
    "still stored: 3, of which expired: 1"
  ]);
});

test("a missing or unparseable expiresAt never counts as expired; the instant itself does", () => {
  const at = Date.parse("2026-01-01T00:00:00.000Z");
  assert.equal(memoryRecordTtlExpired(undefined, at), false);
  assert.equal(memoryRecordTtlExpired({ expiresAt: "not a date" }, at), false);
  assert.equal(memoryRecordTtlExpired({ expiresAt: 5 }, at), false);
  assert.equal(memoryRecordTtlExpired({ expiresAt: "2026-01-01T00:00:00.000Z" }, at), true);
});
