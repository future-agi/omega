// Pins the lines the Tools page's first output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./smallest-example-output.ts";

test("the output script prints the tool result and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['tool check_stock ok=true -> {"sku":"SKU-1","units":12}'],
    ["answer: Yes, SKU-1 is in stock: 12 units."]
  ]);
});
