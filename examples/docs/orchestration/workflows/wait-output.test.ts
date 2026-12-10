// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./wait-output.ts";

test("the output script prints the wait, the resumed output and one ask step", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "first run: waiting, wait key customer-reply",
    "  reason: Waiting for the customer to answer the email.",
    "resumed run: succeeded, output {\"ticket\":\"T-77\",\"answer\":\"Order A-1042.\"}",
    "ask step records: 1"
  ]);
});
