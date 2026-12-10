// Without age-up, strict priority: critical, normal, low. With a 20 s age-up, the low job has waited
// 60 s, three bands, and is now as urgent as critical; it is older, so it goes first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./priority.ts";

test("priority bands, and age-up for waiting jobs", async () => {
  const { strict, agedUp } = await main();
  assert.deepEqual(strict, ["outage", "invoice", "cleanup"]);
  assert.deepEqual(agedUp, ["cleanup", "outage", "invoice"]);
});
