// Deleting grows both kinds of memory file: the record store appends an operation-log entry, and
// a retention sweep appends a tombstone per event it removes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./growth.ts";

test("deleting half the records makes the document larger, and a sweep makes the log larger", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const run = await main();
  assert.ok(run.deleted > run.written, "the record store's document grew");
  assert.ok(run.logAfter > run.logBefore, "the event log grew");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "record store, 100 records: 83108 bytes (records 27692 bytes, operation log 50092 bytes)",
    "after deleting 50: 95108 bytes, 50 records, 150 operation-log entries",
    "event log, 6 events: 2958 bytes",
    "after retention removes all 6: 6554 bytes, 12 events (6 tombstones), chain ok: true"
  ]);
});
