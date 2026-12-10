import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./why-withheld.ts";

test("an as-of recall reports why each fact is in or out of view, and the chain stays walkable", async (t) => {
  t.mock.method(console, "log", () => {});
  const { hits, withheld, chain, currentId, ids } = await main();
  assert.deepEqual(hits.map((hit) => [hit.record.id, hit.temporal?.reason, hit.temporal?.coverage]), [
    [ids.fifth, "visible", "observed"],
    // With asOf set, an un-enveloped record is still admitted and labelled untimed.
    [ids.note, "untimed-visible", "untimed"]
  ]);
  // transactionTime defaults to validTime: in June 2025 the store had not yet learned of the 10th.
  assert.deepEqual(withheld.map((entry) => [entry.record.id, entry.visibility.reason]), [[ids.tenth, "not-yet-known"]]);
  assert.deepEqual(chain, [ids.fifth, ids.tenth]);
  assert.equal(currentId, ids.tenth);
});
