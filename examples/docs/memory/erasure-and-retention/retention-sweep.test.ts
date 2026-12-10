import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./retention-sweep.ts";

test("a retention run appends a delete event per past-retention event and the chain still verifies", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { rehearsal, report, log: memory } = await main();

  assert.deepEqual(rehearsal.tombstoned, ["chat-may"]);
  assert.deepEqual(report.tombstoned, ["chat-may"]);
  assert.equal(memory.isDeleted("chat-may"), true);
  const tombstone = memory.listTombstones()[0];
  assert.equal(tombstone?.kind, "delete");
  assert.equal(tombstone?.producerId, "memory-mgmt/retention");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "rehearsal would tombstone: chat-may",
    "tombstoned: chat-may; kept: chat-sep",
    "reason: retention policy (session): maxAgeMs 7776000000 exceeded",
    "events in the log: 3, chain verifies: true"
  ]);
});
