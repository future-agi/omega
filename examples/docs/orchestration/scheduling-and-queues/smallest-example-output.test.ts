// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the output script prints each check and the worker's run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "01:45 not_due: queued 0, already queued 0 (digest-20260925T014500Z)",
    "02:00 interval_elapsed: queued 1, already queued 0 (digest-20260925T020000Z)",
    "02:15 interval_elapsed: queued 0, already queued 1 (digest-20260925T020000Z)",
    "worker: succeeded: Overnight: 3 alerts, all resolved; no action needed."
  ]);
});
