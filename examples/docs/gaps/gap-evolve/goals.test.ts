// The goals example, keyless and model-free: deterministic coders, a seeded sampler, and the real
// allocator, per-goal island runs and shared capability plane.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./goals.ts";

export const EXPECTED = [
  "epoch 0  islands search 1, ranking 1  best search 0.60, ranking 0.22",
  "epoch 1  islands search 1, ranking 1  best search 1.00, ranking 0.70",
  "epoch 2  islands search 0, ranking 2  best search 1.00, ranking 0.85",
  "epoch 3  islands search 0, ranking 2  best search 1.00, ranking 1.00",
  "stopped: all_targets_reached after 4 epochs",
  "shared: result-cache from search",
  'ranking best: {"features":8,"cache":true}'
];

test("a goal at its target frees its islands, and a published capability crosses goals", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.allocationByEpoch.at(-1), { search: 0, ranking: 2 });
  assert.equal(result.goals.search!.reachedTarget, true);
  assert.equal(JSON.parse(result.goals.ranking!.globalBest!.source).cache, true, "ranking adopted the cache");
  assert.deepEqual(result.sharedCapabilities.map((c) => c.goalId), ["search"]);
});
