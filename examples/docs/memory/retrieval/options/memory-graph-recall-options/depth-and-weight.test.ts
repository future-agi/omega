// Each hop reaches one more record at a lower proximity (1, 0.5, 0.2125); doubling the weight adds
// proximity x 4 more points to every graph-reached record.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./depth-and-weight.ts";

test("depth bounds the walk and weight scales the graph term", async (t) => {
  t.mock.method(console, "log", () => {});
  const ranked = await main();
  assert.equal(ranked["depth 0"]!.length, 1);
  assert.equal(ranked["depth 1"]!.length, 2);
  const defaults = ranked["defaults (depth 2, weight 4)"]!;
  assert.equal(defaults.length, 3);
  assert.match(defaults[2]!, /hops=2 proximity=0\.2125  The pricing model sets the Orion tariffs\./);
  const doubled = ranked["weight 8"]!;
  const score = (line: string) => Number(line.split("  ")[0]);
  assert.ok(Math.abs(score(doubled[1]!) - score(defaults[1]!) - 0.5 * 4) < 1e-9);
  assert.ok(Math.abs(score(doubled[2]!) - score(defaults[2]!) - 0.2125 * 4) < 0.01);
});
