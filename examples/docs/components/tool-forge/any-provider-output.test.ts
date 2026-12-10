// Pins the lines the Tool forge page's "any provider" output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./any-provider-output.ts";

test("the output script prints each round, the diagnosis and the adopted tool's answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "round 1: fail failed: new year 2027, late december",
    "  diagnosis: ISO weeks start on Monday, and week 1 is the week that holds the first Thursday.",
    "round 2: pass",
    'adopted=true; iso_week(2027-01-01) = {"week":53}'
  ]);
});
