// The islands example, keyless and model-free: two deterministic coders, a seeded sampler, and the
// real coordinator, elite pool and improvement loops.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./islands.ts";

export const EXPECTED = [
  'epoch 0  batch {"batch":8,"workers":1}  workers {"batch":1,"workers":4}',
  'epoch 1  batch {"batch":8,"workers":4}  workers {"batch":8,"workers":4}',
  'epoch 2  batch {"batch":32,"workers":4}  workers {"batch":8,"workers":7}',
  'epoch 3  batch {"batch":32,"workers":7}  workers {"batch":32,"workers":7}',
  'epoch 4  batch {"batch":32,"workers":7}  workers {"batch":32,"workers":8}',
  'epoch 5  batch {"batch":32,"workers":7}  workers {"batch":32,"workers":8}',
  'epoch 6  batch {"batch":32,"workers":7}  workers {"batch":32,"workers":8}',
  "global best by epoch: 0.363 0.550 0.738 0.938 1.000 1.000 1.000",
  'stopped: winner_stable; best {"batch":32,"workers":8}'
];

test("migration lets two one-setting islands find a config neither reaches alone", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  const series = result.fitnessByEpoch;
  assert.ok(series.every((value, i) => i === 0 || value >= series[i - 1]!), "the global best never gets worse");
  assert.equal(result.globalBest?.source, '{"batch":32,"workers":8}');
  assert.ok(result.globalBest!.posterior.passes >= 195, "promoted on 200 re-evaluations");
});

test("the global best stays the same config whatever the sampler seed", async (t) => {
  t.mock.method(console, "log", () => {});
  for (const seed of [1, 2, 3, 42]) {
    const result = await main(seed);
    assert.equal(result.globalBest?.source, '{"batch":32,"workers":8}', `seed ${seed}`);
    assert.equal(result.stoppedReason, "winner_stable");
  }
});
