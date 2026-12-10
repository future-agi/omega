// generations + mutate + offspringPerParent + branchStore + capabilityPlane: each survivor breeds
// offspringPerParent children per generation except the last, each child a fork carrying its parent's
// traits plus the mutation, and every child's traits are published to the plane.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createInMemoryBranchStore, evolveBranchPopulation } from "@omega/core";
import { main } from "./breeding.ts";

test("more offspring per parent, more branches; the last generation breeds none", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "offspringPerParent 1: born support-g1-0 | support-g2-1 support-g2-2",
    "  best support-g2-2 (lookup + trait-1 + trait-2) on branch:support/support-g2-2",
    "  branches 3, shared lookup trait-1 trait-2",
    "offspringPerParent 2: born support-g1-0 support-g1-1 | support-g2-2 support-g2-3 support-g2-4 support-g2-5",
    "  best support-g2-2 (lookup + trait-1 + trait-2) on branch:support/support-g2-2",
    "  branches 6, shared lookup trait-1 trait-2"
  ]);
});

test("a rejected fork leaves the child on its parent's branch; no mutate, no new traits", async () => {
  const seed = [{ id: "desk", agentType: "support", branchRef: "main", genome: ["lookup"], generation: 0 }];
  const result = await evolveBranchPopulation(seed, {
    generations: 2,
    evaluator: { evaluate: () => ({ successRate: 0.9, sampleSize: 10 }) },
    branchStore: {
      fork: async () => {
        throw new Error("git push rejected");
      }
    },
    carryingCapacity: 2
  });
  const child = result.population.find((variant) => variant.parentId === "desk");
  assert.equal(child?.branchRef, "main");
  assert.deepEqual(child?.genome, ["lookup"]);
  assert.equal(result.generationsRun, 2);
  assert.equal(result.offspringByGeneration.length, 1);
  await assert.rejects(
    evolveBranchPopulation(seed, {
      generations: 2,
      evaluator: { evaluate: () => ({ successRate: 0.9, sampleSize: 10 }) },
      branchStore: {
        fork: () => {
          throw new Error("thrown before any promise exists");
        }
      }
    }),
    /thrown before any promise exists/,
    "a fork that throws synchronously rejects the whole call"
  );
  const store = createInMemoryBranchStore();
  assert.equal(store.fork(seed[0]!, "x", ["cache"]), "branch:support/x");
  assert.deepEqual(store.branches.get("branch:support/x"), ["lookup", "cache"]);
});
