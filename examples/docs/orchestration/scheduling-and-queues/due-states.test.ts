// Pins the table the page prints: manual and release never fall due on their own, never-run is due
// at once, an interval cadence is due once lastRunAt plus the interval has passed, and the epoch of
// an elapsed interval is named after its due time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./due-states.ts";

test("each cadence's due state at one moment", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { rows, missing } = await main();
  assert.deepEqual(rows, [
    "| manual (the default) | no | `manual` | `report-20260925T020000Z` |",
    "| manual, forced | yes | `forced` | `report-20260925T020000Z` |",
    "| release | no | `release_event` | `report-20260925T020000Z` |",
    "| daily, never run | yes | `never_run` | `report-20260925T020000Z` |",
    "| daily, ran 23 h ago | no | `not_due` | `report-20260925T020000Z` |",
    "| daily, ran 24 h ago | yes | `interval_elapsed` | `report-20260925T020000Z` |",
    "| hourly, ran 2.5 h ago | yes | `interval_elapsed` | `report-20260925T003000Z` |",
    "| interval 15 min | yes | `interval_elapsed` | `report-20260925T015500Z` |"
  ]);
  assert.equal(missing, "Omega durable-task interval schedules require a positive intervalMs.");
  assert.equal(log.mock.callCount(), 1);
});
