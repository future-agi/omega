import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./event-log-keeps-lines.ts";

test("an event-log delete hides content from reads and exports, but the file keeps the line", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { exported, file } = await main();

  assert.equal(exported.events.length, 0);
  assert.equal(exported.tombstones.length, 1);
  assert.equal(file.includes("912 345 678"), true);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "deleted in the log: true",
    "events in an export: 0, tombstones: 1",
    "phone number still in the log file: true"
  ]);
});
