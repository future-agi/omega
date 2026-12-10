// The keyless test `omega hub check` runs: the shop opens, the other site is refused and never
// contacted, and the answer comes from the cheapest lamp in stock.
import assert from "node:assert/strict";
import { test } from "node:test";
import { outcome, run } from "./main.ts";

test("the other site is refused before the browser contacts it", async () => {
  const { result, otherRequests, shopRequests } = await run();
  const lines = result.toolResults.map(outcome);
  assert.match(lines[0]!, /browser_open: ran, now on "Lamp shop"/);
  assert.match(lines[1]!, /browser_open: (refused|failed)/);
  assert.deepEqual(otherRequests, []);
  assert.ok(shopRequests.includes("GET /lamps/desk-lamp"));
  assert.match(String(result.content), /desk lamp.*42\.00.*within 2 days/);
});
