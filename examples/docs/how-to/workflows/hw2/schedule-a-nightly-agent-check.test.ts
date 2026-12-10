// Pins the lines the "Check that it works" output block of "Schedule a nightly agent" shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./schedule-a-nightly-agent-check.ts";

test("the check prints one line per tick: due reason, what was queued and run, lastRunAt", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "09-25 01:45  not_due           queued 0  ran nothing  lastRunAt 2026-09-24T02:00:00.000Z",
    "09-25 02:00  interval_elapsed  queued 1  ran digest-20260925T020000Z succeeded  " +
      "lastRunAt 2026-09-25T02:00:00.000Z",
    "09-25 02:15  not_due           queued 0  ran nothing  lastRunAt 2026-09-25T02:00:00.000Z",
    "09-26 02:00  interval_elapsed  queued 1  ran digest-20260926T020000Z succeeded  " +
      "lastRunAt 2026-09-26T02:00:00.000Z"
  ]);
});
