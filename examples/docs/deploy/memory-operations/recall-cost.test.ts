// The sizing script runs and reports a latency per size. The page shows its output as an example:
// timings depend on the machine, so this test checks the shape, not the numbers.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main, measure } from "./recall-cost.ts";

test("measure fills one scope and times a selective and a broad query", async () => {
  const cost = await measure(60, 3);
  assert.equal(cost.records, 60);
  for (const value of [cost.selectiveP50Ms, cost.broadP50Ms]) {
    assert.ok(Number.isFinite(value) && value >= 0);
  }
});

test("main prints one row per size under a header", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const costs = await main([20, 40]);
  assert.deepEqual(costs.map((cost) => cost.records), [20, 40]);
  const lines = log.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(lines[0], "records  selective query  broad query");
  for (const line of lines.slice(1)) assert.match(line, /^\s+\d+\s+\d+\.\d ms\s+\d+\.\d ms$/);
});
