// The robust-winner example, keyless and model-free: the verify command really runs in a sandbox
// against each version, one held-out case per run; the sampler is seeded so the order is fixed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./robust-winner.ts";

export const EXPECTED = [
  'current      2 passed, 4 failed, mean 0.38  last failure: parsePrice("$1,000,000") = NaN, want 100000000',
  'parse-float  4 passed, 2 failed, mean 0.63  last failure: parsePrice("$1,000,000") = 100, want 100000000',
  "strip-all    10 passed, 0 failed, mean 0.92",
  "winner: strip-all after 22 sandboxed checks"
];

test("Thompson sampling gives the leader the most runs, and the winner beats every version", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { winner, population, runs } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(winner?.id, "strip-all");
  const trials = population.activeVersions().map((v) => v.posterior.passes + v.posterior.fails);
  assert.equal(trials.reduce((a, b) => a + b, 0), runs, "one posterior update per sandboxed check");
  assert.ok(trials[2]! > Math.max(trials[0]!, trials[1]!), "the leader got the most checks");
});

test("every seed picks the same winner; only the number of checks changes", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const seed of [1, 2, 7, 13]) {
    const { winner, runs } = await main(seed);
    assert.equal(winner?.id, "strip-all", `seed ${seed}`);
    assert.ok(runs < 60, `seed ${seed} stopped early`);
  }
});
