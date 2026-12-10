// The three never-run hourly schedules are due; with limit 2, two are queued and one is skipped.
// The next drain queues the third and counts the first two as already queued. The release schedule
// is due only when forced, and the forced plan carries the metadata.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./drain.ts";

test("limit, force and metadata on a drain of several schedules", async () => {
  const { first, second, forced, queued } = await main();
  assert.deepEqual(first.counts, { schedules: 4, due: 3, skipped: 2, queued: 2, alreadyQueued: 0 });
  assert.match(first.records[2]!.reasons[0]!, /drain limit 2 was reached/);
  assert.deepEqual(second.counts, { schedules: 4, due: 3, skipped: 1, queued: 1, alreadyQueued: 2 });
  assert.deepEqual([forced.records[0]!.dueReason, forced.counts.queued], ["forced", 1]);
  assert.deepEqual(forced.metadata, { reason: "release 2.4.0 shipped" });
  assert.equal(queued.length, 4);
  assert.equal(queued[0], "sync-a::sync-a::sync-a-20260925T090000Z");
});
