// `maxWithheld` caps the itemized list, never the per-gate counts; `records` sets what is counted.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./withheld.ts";

test("maxWithheld caps itemized entries only; records narrows the set explain counts", async (t) => {
  t.mock.method(console, "log", () => {});
  const { full, capped, subset } = await main();

  assert.equal(full.storeRecordCount, 4);
  assert.deepEqual(full.withheldByGate, { kind_not_requested: 3 });
  assert.equal(full.withheld.length, 3);
  assert.ok(full.withheld.every((entry) => entry.gate === "kind_not_requested" && !("content" in entry)));

  assert.deepEqual(capped.withheldByGate, { kind_not_requested: 3 });
  assert.equal(capped.withheld.length, 1);

  assert.equal(subset.storeRecordCount, 2);
  assert.deepEqual(subset.withheldByGate, { kind_not_requested: 1 });
  assert.equal(subset.surfaced.length, 1);
});
