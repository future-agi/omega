// Pins the lines the page's output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./fork-output.ts";

test("the output script prints one waiting run and two forks with their own ids", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "original: waiting, last checkpoint waiting",
    "approved: succeeded, input -> review -> refund -> final, {\"approved\":true}",
    "declined: succeeded, input -> review -> decline -> final, {\"approved\":false}",
    "distinct run ids: 3"
  ]);
});
