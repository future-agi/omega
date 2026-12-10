// The tool-skill engine: each step changes the per-tool record the way its name says.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tool-skill-engine.ts";

test("acquire, recall, reinforce, compile, prune and thompsonPick", async (t) => {
  t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.deepEqual(lines.slice(0, 5), [
    "acquired: 1 hint (pitfall) citing c1, c2",
    "recalled: 1 highlight, 73 tokens",
    "reinforced: confidence alpha=3 beta=2",
    'compiled: 1 recipe, steps [{"tool":"search_orders","argTemplate":{"status":"open"}}]',
    "pruned with betaThresh 0.8: 1 -> 0 hint(s)"
  ]);
  assert.match(lines[5]!, /^thompsonPick x5: (search_orders(_legacy)?, ){4}search_orders(_legacy)?$/);
  assert.equal(lines[6], "record version: 2");
});
