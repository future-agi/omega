import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./dry-run.ts";

test("dryRun reports the same partition and appends nothing; now sets the age reference", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { inJune, rehearsal, run, eventsBefore, eventsAfter } = await main();

  assert.deepEqual(inJune.tombstoned, []);
  assert.equal(inJune.dryRun, true);
  assert.deepEqual(rehearsal.tombstoned, ["chat-may"]);
  assert.deepEqual(run.tombstoned, rehearsal.tombstoned);
  assert.equal(run.dryRun, false);
  assert.equal(eventsBefore, 2);
  assert.equal(eventsAfter, 3, "the real run appends one delete event");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "dry run in June: would tombstone []",
    "dry run in September: would tombstone [chat-may]",
    "events after the dry runs: 2, after the real run: 3",
    "chat-may deleted: true"
  ]);
});
