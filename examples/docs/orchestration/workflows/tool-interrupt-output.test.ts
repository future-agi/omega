// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tool-interrupt-output.ts";

test("the output script prints the paused tool step, its question and the single refund", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first run: waiting, wait key refund:interrupt:0",
    "  asks: Refund 40 USD for A-1042?",
    "resumed run: succeeded, output {\"refunded\":true,\"order\":\"A-1042\",\"amount\":40}",
    "refunds made: 1"
  ]);
});
