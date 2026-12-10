import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./quickstart.ts";

test("repeats become one unverified summary; a contradiction is reported; a second cycle adds nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { report } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "scanned 5, summaries 1",
    "summary of 3 events, tier unverified",
    "contested: help-desk-hours (conflicts_with, 2 events)",
    "second cycle summaries: 0"
  ]);
  assert.match(report.cycleId, /^mcyc/);
});
