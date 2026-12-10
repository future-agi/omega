// carryingCapacity + survival: the fittest survive up to the capacity; cullAtRisk also removes
// variants under atRiskBelow; minSampleSize protects thin evidence; costWeight changes the ranking.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createInMemoryBranchStore, evolveBranchPopulation } from "@omega/core";
import { main } from "./survival.ts";

test("capacity and the survival options decide who is culled", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "defaults (capacity 3)     kept desk-accurate, desk-lean, desk-weak; culled none",
    "cullAtRisk                kept desk-accurate, desk-lean; culled desk-weak",
    "cullAtRisk, below 0.7     kept desk-lean; culled desk-accurate, desk-weak",
    "cullAtRisk, 20 samples    kept desk-accurate, desk-lean, desk-weak; culled none",
    "capacity 1                kept desk-lean; culled desk-accurate, desk-weak",
    "capacity 1, costWeight 0  kept desk-accurate; culled desk-lean, desk-weak"
  ]);
});

test("staleness and the thriving mark change no selection here; a rejected evaluation scores 0", async () => {
  const seed = [
    { id: "a", agentType: "support", branchRef: "a", genome: [], generation: 0 },
    { id: "b", agentType: "support", branchRef: "b", genome: [], generation: 0 }
  ];
  const run = (survival: object, fail = false) =>
    evolveBranchPopulation(seed, {
      generations: 1,
      carryingCapacity: 1,
      branchStore: createInMemoryBranchStore(),
      evaluator: {
        evaluate: async (v) => {
          if (fail && v.id === "a") throw new Error("eval harness down");
          return { successRate: v.id === "a" ? 0.9 : 0.5, sampleSize: 10 };
        }
      },
      survival
    });
  const plain = await run({});
  const tuned = await run({ stalenessMs: 1, now: Date.now(), thrivingAtOrAbove: 0.1 });
  assert.deepEqual(tuned.culledByGeneration, plain.culledByGeneration);
  assert.deepEqual(plain.culledByGeneration, [["b"]]);
  const failing = await run({}, true);
  assert.deepEqual(failing.culledByGeneration, [["a"]]);
  assert.equal(failing.best?.id, "b");
  await assert.rejects(
    evolveBranchPopulation(seed, {
      generations: 1,
      branchStore: createInMemoryBranchStore(),
      evaluator: {
        evaluate: () => {
          throw new Error("thrown before any promise exists");
        }
      }
    }),
    /thrown before any promise exists/,
    "an evaluator that throws synchronously rejects the whole call"
  );
});
