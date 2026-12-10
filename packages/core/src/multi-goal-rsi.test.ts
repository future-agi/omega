import { describe, expect, it } from "vitest";
import { createInMemoryElitePool, type IslandSpec, type ModelPoolLike } from "./distributed-rsi.js";
import {
  createInMemoryCapabilityPlane,
  marginalProgressAllocator,
  runMultiGoalRsi,
  type GoalProgress,
  type MultiGoalSpec,
  type MultiGoalCapabilityPlane
} from "./multi-goal-rsi.js";
import type { BayesianSampler } from "./bayesian-population-improvement.js";

function seededSampler(seed: number): BayesianSampler {
  let s = (Math.floor(seed) || 1) >>> 0;
  return {
    uniform() {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    }
  };
}

// A shared model pool that records WHICH models produced outcomes — proves the brain is shared across goals.
function sharedModelPool(): ModelPoolLike & { seen: Set<string> } {
  const seen = new Set<string>();
  return {
    seen,
    select: () => undefined,
    recordOutcome(id: string, _score: number) {
      seen.add(id);
    }
  };
}

// GOAL "alpha": climb a number toward 100 (fitness = v/100). When it gets good (>=0.6) it FORGES a
// capability ("golden-key" carrying the payload "GOLDEN") and publishes it to the shared plane.
function alphaIsland(id: string, delta: number, plane: MultiGoalCapabilityPlane): IslandSpec {
  const evaluator = {
    async evaluate(src: string) {
      const v = Number.parseFloat(src) || 0;
      const fitness = Math.min(1, v / 100);
      if (fitness >= 0.6) {
        await plane.publish({ id: "cap:golden", goalId: "alpha", name: "golden-key", payload: "GOLDEN", fitness });
      }
      return { passes: v > 0, fitness };
    }
  };
  return {
    id,
    model: "model-a",
    evaluator,
    makeInput(seed: string | undefined) {
      let SRC = seed ?? "0";
      return {
        goal: "alpha: maximize value",
        artifact: { readSource: () => SRC, writeSource: (s: string) => { SRC = s; } },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: { name: id }, generation: 0 },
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

// GOAL "beta": its OWN progress (adding "b") caps at 0.5; it can only exceed 0.5 by ADOPTING alpha's forged
// "GOLDEN" payload from the shared plane (+0.5). So beta is GATED on a cross-goal capability transfer.
function betaIsland(id: string, plane: MultiGoalCapabilityPlane): IslandSpec {
  const evaluator = {
    async evaluate(src: string) {
      const base = Math.min(0.5, (src.match(/b/g)?.length ?? 0) / 10);
      const bonus = src.includes("GOLDEN") ? 0.5 : 0;
      return { passes: true, fitness: Math.min(1, base + bonus) };
    }
  };
  return {
    id,
    model: "model-b",
    evaluator,
    makeInput(seed: string | undefined) {
      let SRC = seed ?? "";
      return {
        goal: "beta: needs alpha's forged capability",
        artifact: { readSource: () => SRC, writeSource: (s: string) => { SRC = s; } },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: { name: id }, generation: 0 },
        codegen: {
          async improve(cur: string) {
            let next = `${cur}b`;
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

describe("runMultiGoalRsi (multi-goal society over one shared brain/memory)", () => {
  it("pursues two goals at once, transfers a forged capability across goals, and re-balances allocation", async () => {
    const plane = createInMemoryCapabilityPlane();
    const modelPool = sharedModelPool();

    const goals: MultiGoalSpec[] = [
      {
        id: "alpha",
        description: "forge the golden capability",
        islands: [alphaIsland("a1", 30, plane), alphaIsland("a2", 25, plane)],
        elitePool: createInMemoryElitePool(),
        target: 0.6, // reached early -> capacity should free up for beta
        priority: 1
      },
      {
        id: "beta",
        description: "needs alpha's capability to exceed 0.5",
        islands: [betaIsland("b1", plane), betaIsland("b2", plane)],
        elitePool: createInMemoryElitePool(),
        target: 1,
        priority: 1
      }
    ];

    const res = await runMultiGoalRsi(goals, {
      sampler: seededSampler(11),
      epochs: 6,
      islandBudget: 2,
      evaluationsPerElite: 12,
      promotionThreshold: 0.9,
      totalIslandSlots: 3, // scarce: 3 island-runs to split across 4 islands -> allocation MATTERS
      shared: { modelPool, capabilityPlane: plane }
    });

    // 1) BOTH goals improved under one society.
    expect(res.goals.alpha.bestFitness).toBeGreaterThanOrEqual(0.6);
    expect(res.goals.beta.bestFitness).toBeGreaterThan(0.5);

    // 2) CROSS-GOAL TRANSFER (control vs joint): beta's evaluator structurally caps at 0.5 without the
    //    "GOLDEN" payload. A CONTROL society of beta ALONE (no alpha ⇒ nothing ever forges GOLDEN) cannot
    //    exceed 0.5; the JOINT run above DID — so the only way beta crossed 0.5 is by adopting the
    //    capability alpha forged. That is the cross-goal transfer, proven independent of within-epoch timing.
    const controlPlane = createInMemoryCapabilityPlane();
    const control = await runMultiGoalRsi(
      [{ id: "beta", description: "beta alone", islands: [betaIsland("b1", controlPlane), betaIsland("b2", controlPlane)], elitePool: createInMemoryElitePool(), target: 1 }],
      { sampler: seededSampler(11), epochs: 6, islandBudget: 2, evaluationsPerElite: 12, promotionThreshold: 0.9, shared: { capabilityPlane: controlPlane } }
    );
    expect(control.goals.beta.bestFitness).toBeLessThanOrEqual(0.5); // beta cannot self-forge GOLDEN
    expect(res.goals.beta.bestFitness).toBeGreaterThan(0.5);          // joint run did, via alpha's forge
    expect(res.sharedCapabilities.some((c) => c.name === "golden-key" && c.payload === "GOLDEN")).toBe(true);

    // 3) THE SOCIETY ADJUSTED: once alpha reached its target, the allocator stopped funding it and that
    //    capacity moved to beta (a later epoch funds beta but not alpha).
    expect(res.goals.alpha.reachedTarget).toBe(true);
    const laterEpochAlphaParked = res.allocationByEpoch.some(
      (a, i) => i > 0 && (a.alpha ?? 0) === 0 && (a.beta ?? 0) >= 1
    );
    expect(laterEpochAlphaParked).toBe(true);

    // 4) ONE SHARED BRAIN: the model pool accrued outcomes from BOTH goals' islands.
    expect(modelPool.seen.has("model-a")).toBe(true);
    expect(modelPool.seen.has("model-b")).toBe(true);
  });

  it("is deterministic for a fixed seed", async () => {
    const run = async () => {
      const plane = createInMemoryCapabilityPlane();
      const goals: MultiGoalSpec[] = [
        { id: "alpha", description: "a", islands: [alphaIsland("a1", 30, plane)], elitePool: createInMemoryElitePool(), target: 0.6 },
        { id: "beta", description: "b", islands: [betaIsland("b1", plane)], elitePool: createInMemoryElitePool(), target: 1 }
      ];
      const r = await runMultiGoalRsi(goals, {
        sampler: seededSampler(99),
        epochs: 4,
        islandBudget: 2,
        evaluationsPerElite: 8,
        promotionThreshold: 0.9,
        shared: { capabilityPlane: plane }
      });
      return JSON.stringify({
        a: r.goals.alpha.fitnessByEpoch,
        b: r.goals.beta.fitnessByEpoch,
        alloc: r.allocationByEpoch
      });
    };
    expect(await run()).toBe(await run());
  });

  it("fail-soft: no goals => empty result, never throws", async () => {
    const res = await runMultiGoalRsi([], { sampler: seededSampler(1), epochs: 3 });
    expect(res.goals).toEqual({});
    expect(res.epochsRun).toBe(1);
    expect(res.stoppedReason).toBe("all_targets_reached");
  });
});

describe("marginalProgressAllocator", () => {
  const mkGoal = (id: string, islands: number, priority = 1, minSlots = 1): MultiGoalSpec => ({
    id,
    description: id,
    islands: Array.from({ length: islands }, (_, i) => ({ id: `${id}-${i}`, evaluator: { async evaluate() { return { passes: true, fitness: 0 }; } }, makeInput: () => ({ goal: id, artifact: { readSource: () => "", writeSource: () => {} }, evaluator: { async evaluate() { return { passes: true, fitness: 0 }; } }, consciousness: { memory: [], learnings: [], identity: { name: id }, generation: 0 }, codegen: { async improve(s: string) { return { source: s }; } } }) })),
    priority,
    minSlots
  });
  const prog = (over: Partial<GoalProgress> & { goalId: string }): GoalProgress => ({
    bestFitness: 0, lastGain: 0, fitnessByEpoch: [], reachedTarget: false, started: true, ...over
  });

  it("gives 0 to a goal that reached its target, and funds the rest", () => {
    const goals = [mkGoal("done", 3), mkGoal("active", 3)];
    const progress = new Map<string, GoalProgress>([
      ["done", prog({ goalId: "done", reachedTarget: true })],
      ["active", prog({ goalId: "active", lastGain: 0.3 })]
    ]);
    const alloc = marginalProgressAllocator(goals, progress, 4);
    expect(alloc.get("done")).toBe(0);
    expect(alloc.get("active")).toBeGreaterThanOrEqual(1);
  });

  it("favors the higher-marginal-progress goal but keeps a stuck goal at its floor", () => {
    const goals = [mkGoal("fast", 4), mkGoal("stuck", 4)];
    const progress = new Map<string, GoalProgress>([
      ["fast", prog({ goalId: "fast", lastGain: 0.4 })],
      ["stuck", prog({ goalId: "stuck", lastGain: 0 })]
    ]);
    const alloc = marginalProgressAllocator(goals, progress, 5);
    expect(alloc.get("fast")!).toBeGreaterThanOrEqual(alloc.get("stuck")!);
    expect(alloc.get("stuck")!).toBeGreaterThanOrEqual(1); // never abandoned
    expect((alloc.get("fast") ?? 0) + (alloc.get("stuck") ?? 0)).toBeLessThanOrEqual(5);
  });

  it("an unstarted goal gets exploration budget", () => {
    const goals = [mkGoal("new", 3)];
    const progress = new Map<string, GoalProgress>([["new", prog({ goalId: "new", started: false })]]);
    const alloc = marginalProgressAllocator(goals, progress, 2);
    expect(alloc.get("new")!).toBeGreaterThanOrEqual(1);
  });
});
