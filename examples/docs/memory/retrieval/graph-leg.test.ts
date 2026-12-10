// Without the graph the answering record is not returned at all; with it, it is reached through the
// entity both records mention, and the question's own subject still ranks first.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./graph-leg.ts";

test("graph: true reaches the record that shares no word with the question", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.equal(ranked["graph: false"]!.length, 1);
  assert.match(ranked["graph: false"]![0]!, /Vega Cluster runs the nightly ETL job\.  via=-$/);
  assert.equal(ranked["graph: true"]!.length, 2);
  assert.match(ranked["graph: true"]![0]!, /^\S+  Vega Cluster runs/);
  assert.match(ranked["graph: true"]![1]!, /The nightly ETL job feeds the pricing model\.  via=ent:/);
});
