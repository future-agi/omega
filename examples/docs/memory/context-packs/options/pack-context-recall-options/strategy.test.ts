// Absent means "auto": the query is classified and the pack says which law and which words chose it.
// A pinned law still reports what auto would have picked; "off" leaves no strategy key at all.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./strategy.ts";

test("the pack's strategy stamp follows the strategy option", async () => {
  const { auto, pinned, off } = await main();
  assert.equal(auto?.strategy, "aggregate");
  assert.equal(auto?.selection, "auto");
  assert.deepEqual(auto?.matched, ["aggregate:how many", "aggregate:in total / combined"]);
  assert.equal(pinned?.strategy, "relational");
  assert.equal(pinned?.selection, "pinned");
  assert.equal(pinned?.why, 'strategy "relational": pinned by the caller (auto would have chosen "aggregate").');
  assert.equal(off, false);
});
