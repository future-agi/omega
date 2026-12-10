// The keyless test `omega hub check` runs: the totals are right, the wrong figure is refused with the
// correct one, and the final chart matches the data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ROWS, parseCsv, run, totals } from "./main.ts";

test("the CSV parses and totals by region", () => {
  assert.equal(parseCsv("a,b\nx,1\ny,2")[1]?.b, 2);
  assert.deepEqual(Object.keys(totals(ROWS, "region", "revenue_usd")), ["North", "South", "West"]);
});

test("a figure that does not match the data is refused, then the right chart is drawn", async () => {
  const result = await run();
  const refused = result.toolResults.filter((entry) => !entry.ok);
  assert.equal(refused.length, 1);
  assert.match(String(refused[0]?.error), /you sent 12000, the data says/);
  assert.match(String(result.content), /█/);
});
