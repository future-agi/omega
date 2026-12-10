// The machine plane, keyless: the real warm pool, JSONL registry, reconciler and placement, over a
// driver that keeps its machines in a Map.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./machines.ts";

export const EXPECTED = [
  "warmed: m1, m2",
  "acme got m1: warm hit true, bound",
  "rebind to globex: already_bound",
  "after release: terminated",
  "reconcile: m2 terminated; reaped leak",
  "backend runs: nothing",
  "placed on n3: locality=4 region=2 load=0.300 total=6.300"
];

test("a bound machine is never rebound, and one pass cleans up what a crash left", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(result.record.tenantId, "acme");
  assert.equal(result.report.skippedOverlap, false);
  assert.equal(result.placement.selected?.nodeId, "n3", "template locality outweighs a lighter load");
});
