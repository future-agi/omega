// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./lifecycle-output.ts";

test("the output script prints each run's status and the refused wait-for-input", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "held: paused, \"Waiting for the fraud check.\", ticket T-88",
    "released: succeeded, input \"Refund order 88: fraud check passed.\"",
    "  checkpoints: paused (Waiting for the fraud check.), queued (Resumed by operator.)",
    "  output: Order 88 is refunded.",
    "parked: waiting_for_input; cancelled: cancelled",
    "wait-for-input on a running run: Durable run <id> is running; wait-for-input applies to queued runs. Pause it, cancel it or wait for it to finish."
  ]);
});
