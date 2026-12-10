// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./checkpoints-output.ts";

test("the output script prints the failure, the saved checkpoints and the one retried call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first run: failed, {\"error\":\"courier API unavailable\"}",
    "  saved: after_superstep, round 0, next reserve",
    "  saved: after_superstep, round 1, next charge",
    "  saved: after_superstep, round 2, next ship",
    "  saved: failed, round 3, next nothing",
    "resumed run: succeeded, {\"tracking\":\"TRK-1\"}",
    "  steps: input@0 succeeded, reserve@1 succeeded, charge@2 succeeded, ship@3 failed, ship@4 succeeded, final@5 succeeded",
    "tool calls: reserve_stock, charge_card, book_courier, book_courier"
  ]);
});
