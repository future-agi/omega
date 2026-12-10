// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-store-output.ts";

test("the output script prints the queue, the continued record and an empty queue", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "waiting for a person: 1",
    "  manager-ok on step manager: Discounts over 20% need a manager.",
    "after the answer: succeeded, output {\"approved\":true}, same record id: true",
    "continued by: manager-inbox",
    "records in the store: 1; still waiting: 0"
  ]);
});
