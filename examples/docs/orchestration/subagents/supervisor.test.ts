// A supervisor persists both sessions, a cancel ends the runaway as cancelled, and comparing the two
// replays flags the status change as a regression that fails the comparison.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./supervisor.ts";

test("sessions, cancel, replay and compare", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { finished, cancelled, comparison } = await main();
  assert.equal(finished.status, "succeeded");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(comparison.passed, false);
  assert.equal(comparison.regressed, true);
  assert.ok(comparison.changes.some((change) => change.severity === "critical"));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "statuses: succeeded, cancelled",
    "sessions in the store: 2",
    "compare: passed=false, regressed=true"
  ]);
});
