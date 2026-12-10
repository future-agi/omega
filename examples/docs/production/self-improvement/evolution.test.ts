// Evolution primitives: the local loop keeps a change only when held-out fitness rises, records each
// adopted change in a lineage that detects edits, and the branch population improves by generation.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createLineageDag, runEvolutionaryRound } from "@omega/core";
import { main } from "./evolution.ts";

test("both loops improve on their fitness and say how", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { local, population } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'local: best {"retries":1,"timeoutMs":2000}, fitness 0.4 -> 0.79, 6 rounds',
    "lineage: genesis, genesis, mutation, mutation; verified true",
    "population: mean fitness by generation 0.1667, 0.3333, 0.6667",
    "best variant: support-g2-3 with lookup + retry + cache",
    "shared traits: lookup, retry, cache"
  ]);
  assert.equal(local.improvedByRsi, true);
  assert.ok(Math.abs(local.totalDelta - 0.39) < 1e-9);
  assert.deepEqual(population.culledByGeneration, [[], ["support-g1-1", "desk-b"], ["support-g2-2", "desk-a"]],
    "past the carrying capacity of 2, the least fit variants are culled each generation");
  assert.deepEqual(population.offspringByGeneration, [["support-g1-0", "support-g1-1"], ["support-g2-2", "support-g2-3"]]);
});

test("editing an adopted node, or naming an unknown parent, is caught", async (t) => {
  t.mock.method(console, "log", () => {});
  const { local } = await main();
  const node = local.lineage.nodes()[2] as { fitness: number };
  node.fitness = 0.99;
  assert.equal(local.lineage.verify().ok, false);
  assert.throws(() => createLineageDag().add({ id: "x", parents: ["missing"], fitness: 1 }), /unknown parent 'missing'/);
});

test("a round keeps the parent when no variant beats it by more than the margin", async () => {
  const round = await runEvolutionaryRound([{ id: "p", genome: 1, fitness: 0.5 }], {
    vary: () => [2],
    evaluate: () => 0.55,
    merge: (a) => a,
    distance: () => 0,
    margin: 0.1
  });
  assert.equal(round.best.id, "p");
  assert.equal(round.adopted.length, 0);
});
