// The stalled-goal example, keyless and model-free: deterministic coders, a seeded sampler, and the
// real hierarchical runner, stall-triggered decomposer, capability plane, recombination and lineage.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./stalled-goal.ts";

export const EXPECTED = [
  'epoch 0  islands {"checkout":1}  checkout 0.231',
  'epoch 1  islands {"checkout":1}  checkout 0.308',
  'epoch 2  islands {"checkout":1}  checkout 0.308',
  'epoch 3  islands {"checkout":0,"fast-parser":1}  checkout 0.308, fast-parser 0.875',
  'epoch 4  islands {"checkout":1,"fast-parser":0}  checkout 0.731, fast-parser 0.875',
  "stopped: primary_reached; sub-goal from epoch 3",
  "recombination: child beat both parents (0.577 > 0.308)",
  "  checkout-v0  genesis",
  "  parser-v0    genesis",
  "  parser-v1    mutation of parser-v0",
  "  checkout-v1  mutation of checkout-v0",
  "  checkout-v2  mutation of checkout-v1",
  "  merged       recombination of checkout-v2 + parser-v1",
  "  checkout-v3  mutation of merged",
  "verified: true; checkout-v3 has 6 ancestors"
];

test("a stalled goal gets a sub-goal, and the merged result finishes it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, merged } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.deepEqual(result.subGoalsCreated, ["fast-parser"]);
  assert.equal(result.primary.reachedTarget, true);
  assert.equal(merged?.kept, true);
  assert.deepEqual(merged?.parents, ["checkout", "fast-parser"]);
  assert.equal(merged?.candidates.length, 1, "one child evaluated");
  assert.deepEqual(result.sharedCapabilities.map((c) => c.id), ["fast-parser"]);
});

test("the lineage reports an edited node and nothing else", async (t) => {
  t.mock.method(console, "log", () => {});
  const { dag } = await main();
  assert.equal(dag.mergeNodes().length, 1);
  const node = dag.get("parser-v1") as { fitness: number };
  node.fitness = 0.99; // an edit to recorded history
  assert.deepEqual(dag.verify(), { ok: false, tampered: ["parser-v1"] });
});
