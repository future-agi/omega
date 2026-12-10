import { describe, expect, it } from "vitest";
import { createInMemoryElitePool, type IslandSpec } from "./distributed-rsi.js";
import {
  createInMemoryCapabilityPlane,
  type MultiGoalCapabilityPlane,
  type MultiGoalSpec
} from "./multi-goal-rsi.js";
import {
  createStallTriggeredDecomposer,
  runHierarchicalGoalRsi,
  type GoalDecomposer
} from "./hierarchical-goal-rsi.js";
import type { BayesianSampler } from "./bayesian-population-improvement.js";

function seededSampler(seed: number): BayesianSampler {
  let s = (Math.floor(seed) || 1) >>> 0;
  return { uniform() { s = (s * 1664525 + 1013904223) >>> 0; return s / 0x100000000; } };
}

const consciousness = (name: string) => ({ memory: [], learnings: [], identity: { name }, generation: 0 });

// PRIMARY goal "P": its own work (adding "p") caps at 0.5; it can only exceed 0.5 by adopting a "GOLDEN"
// capability from the shared plane — which P CANNOT forge itself. So P stalls at 0.5 until a sub-goal forges it.
function primaryIsland(id: string, plane: MultiGoalCapabilityPlane): IslandSpec {
  const evaluator = {
    async evaluate(src: string) {
      const base = Math.min(0.5, (src.match(/p/g)?.length ?? 0) / 10);
      const bonus = src.includes("GOLDEN") ? 0.5 : 0;
      return { passes: true, fitness: Math.min(1, base + bonus) };
    }
  };
  return {
    id,
    model: "model-p",
    evaluator,
    makeInput(seed: string | undefined) {
      let SRC = seed ?? "";
      return {
        goal: "primary: needs a forged capability to exceed 0.5",
        artifact: { readSource: () => SRC, writeSource: (s: string) => { SRC = s; } },
        evaluator,
        consciousness: consciousness(id),
        codegen: {
          async improve(cur: string) {
            let next = `${cur}ppp`;
            const caps = await plane.recall(8);
            const golden = caps.find((c) => c.name === "golden-key");
            if (golden && !next.includes(golden.payload)) next += golden.payload;
            return { source: next };
          }
        }
      };
    }
  };
}

// SUB-GOAL "forge-golden": climbs a number; once good (>=0.6) it forges the "GOLDEN" capability the primary needs.
function forgeGoldenIsland(id: string, delta: number, plane: MultiGoalCapabilityPlane): IslandSpec {
  const evaluator = {
    async evaluate(src: string) {
      const v = Number.parseFloat(src) || 0;
      const fitness = Math.min(1, v / 100);
      if (fitness >= 0.6) {
        await plane.publish({ id: "cap:golden", goalId: "forge-golden", name: "golden-key", payload: "GOLDEN", fitness });
      }
      return { passes: v > 0, fitness };
    }
  };
  return {
    id,
    model: "model-f",
    evaluator,
    makeInput(seed: string | undefined) {
      let SRC = seed ?? "0";
      return {
        goal: "forge the GOLDEN capability",
        artifact: { readSource: () => SRC, writeSource: (s: string) => { SRC = s; } },
        evaluator,
        consciousness: consciousness(id),
        codegen: {
          async improve(cur: string) {
            const v = Number.parseFloat(cur) || 0;
            return { source: String(Math.min(100, v + delta)) };
          }
        }
      };
    }
  };
}

function forgeGoldenSubGoal(plane: MultiGoalCapabilityPlane): MultiGoalSpec {
  return {
    id: "forge-golden",
    description: "forge the GOLDEN capability the primary is blocked on",
    islands: [forgeGoldenIsland("f1", 30, plane), forgeGoldenIsland("f2", 25, plane)],
    elitePool: createInMemoryElitePool(),
    target: 0.6
  };
}

describe("runHierarchicalGoalRsi (one primary goal; society spawns sub-goals to unblock it)", () => {
  it("autonomously creates a sub-goal that forges the capability the stalled primary needs, then completes", async () => {
    const plane = createInMemoryCapabilityPlane();
    const primary: MultiGoalSpec = {
      id: "primary",
      description: "reach high fitness (needs a forged capability)",
      islands: [primaryIsland("p1", plane), primaryIsland("p2", plane)],
      elitePool: createInMemoryElitePool(),
      target: 0.9
    };
    // The decomposer is given the unblocking sub-goal in its catalog and pulls it in WHEN the primary stalls.
    const decomposer = createStallTriggeredDecomposer({ catalog: [forgeGoldenSubGoal(plane)], triggerAfterStalledEpochs: 1 });

    const res = await runHierarchicalGoalRsi(primary, {
      sampler: seededSampler(11),
      epochs: 12,
      islandBudget: 2,
      evaluationsPerElite: 12,
      promotionThreshold: 0.9,
      decomposer,
      shared: { capabilityPlane: plane }
    });

    // 1) AUTONOMOUS DECOMPOSITION: the society created a sub-goal that was NOT given up front.
    expect(res.subGoalsCreated).toContain("forge-golden");
    expect(res.subGoals["forge-golden"]!.createdAtEpoch).toBeGreaterThan(0); // created mid-run, after the stall

    // 2) The primary was genuinely stalled (<=0.5) before the sub-goal forged the capability.
    expect(res.primary.fitnessByEpoch[0]!).toBeLessThanOrEqual(0.5);

    // 3) The sub-goal forged the capability (it carries the sub-goal's id), and the primary adopted it to win.
    expect(res.sharedCapabilities.some((c) => c.name === "golden-key" && c.goalId === "forge-golden")).toBe(true);
    expect(res.primary.reachedTarget).toBe(true);
    expect(res.primary.bestFitness).toBeGreaterThan(0.5);
    expect(res.stoppedReason).toBe("primary_reached");
  });

  it("does not spawn sub-goals when the primary is not stalled (decomposer returns none)", async () => {
    const plane = createInMemoryCapabilityPlane();
    // A primary that can satisfy its own target (no GOLDEN needed) never stalls -> no sub-goals.
    const selfSufficient: IslandSpec = {
      id: "s1",
      model: "model-s",
      evaluator: { async evaluate(src: string) { return { passes: true, fitness: Math.min(1, (Number.parseFloat(src) || 0) / 100) }; } },
      makeInput(seed: string | undefined) {
        let SRC = seed ?? "0";
        return {
          goal: "self-sufficient",
          artifact: { readSource: () => SRC, writeSource: (s: string) => { SRC = s; } },
          evaluator: { async evaluate(src: string) { return { passes: true, fitness: Math.min(1, (Number.parseFloat(src) || 0) / 100) }; } },
          consciousness: consciousness("s1"),
          codegen: { async improve(cur: string) { return { source: String(Math.min(100, (Number.parseFloat(cur) || 0) + 60)) }; } }
        };
      }
    };
    const neverDecompose: GoalDecomposer = { decompose: () => [] };
    const res = await runHierarchicalGoalRsi(
      { id: "primary", description: "self-sufficient", islands: [selfSufficient], elitePool: createInMemoryElitePool(), target: 0.5 },
      { sampler: seededSampler(5), epochs: 6, islandBudget: 2, evaluationsPerElite: 10, promotionThreshold: 0.9, decomposer: neverDecompose, shared: { capabilityPlane: plane } }
    );
    expect(res.subGoalsCreated).toHaveLength(0);
    expect(res.primary.reachedTarget).toBe(true);
  });

  it("respects maxSubGoals (runaway-decomposition backstop)", async () => {
    const plane = createInMemoryCapabilityPlane();
    // A decomposer that ALWAYS wants to add a fresh sub-goal; the cap must bound it.
    let n = 0;
    const greedy: GoalDecomposer = {
      decompose() {
        n += 1;
        return [{ id: `extra-${n}`, description: "x", islands: [forgeGoldenIsland(`x${n}`, 5, plane)], elitePool: createInMemoryElitePool(), target: 1 }];
      }
    };
    const res = await runHierarchicalGoalRsi(
      { id: "primary", description: "never reaches", islands: [primaryIsland("p1", createInMemoryCapabilityPlane())], elitePool: createInMemoryElitePool(), target: 2 },
      { sampler: seededSampler(3), epochs: 20, islandBudget: 1, evaluationsPerElite: 6, promotionThreshold: 0.9, decomposer: greedy, maxSubGoals: 3, shared: { capabilityPlane: plane } }
    );
    expect(res.subGoalsCreated.length).toBeLessThanOrEqual(3);
  });

  it("is deterministic for a fixed seed", async () => {
    const run = async () => {
      const plane = createInMemoryCapabilityPlane();
      const primary: MultiGoalSpec = { id: "primary", description: "p", islands: [primaryIsland("p1", plane)], elitePool: createInMemoryElitePool(), target: 0.9 };
      const res = await runHierarchicalGoalRsi(primary, {
        sampler: seededSampler(77),
        epochs: 12,
        islandBudget: 2,
        evaluationsPerElite: 8,
        promotionThreshold: 0.9,
        decomposer: createStallTriggeredDecomposer({ catalog: [forgeGoldenSubGoal(plane)] }),
        shared: { capabilityPlane: plane }
      });
      return JSON.stringify({ created: res.subGoalsCreated, primary: res.primary.fitnessByEpoch, reason: res.stoppedReason });
    };
    expect(await run()).toBe(await run());
  });
});
