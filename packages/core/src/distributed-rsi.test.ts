import { describe, expect, it } from "vitest";
import {
  createInMemoryElitePool,
  runDistributedRsi,
  type IslandSpec,
} from "./distributed-rsi.js";
import type { BayesianSampler } from "./bayesian-population-improvement.js";

// Deterministic LCG sampler so the Monte-Carlo gate + the Bernoulli posterior draws are reproducible.
function seededSampler(seed: number): BayesianSampler {
  let s = (Math.floor(seed) || 1) >>> 0;
  return {
    uniform() {
      s = (s * 1664525 + 1013904223) >>> 0;
      return s / 0x100000000;
    },
  };
}

// An island whose source is a number-as-string; codegen adds `delta` per generation; fitness = value/100.
// Seeding from a higher migrated elite lets it climb past what it reaches from scratch (cross-basin).
function island(id: string, delta: number): IslandSpec {
  const evaluator = {
    async evaluate(src: string) {
      const v = Number.parseFloat(src) || 0;
      return { passes: v > 0, fitness: Math.min(1, v / 100) };
    },
  };
  return {
    id,
    evaluator,
    makeInput(seed: string | undefined) {
      let SRC = seed ?? "0";
      return {
        goal: `maximize ${id}`,
        artifact: { readSource: () => SRC, writeSource: (s: string) => { SRC = s; } },
        evaluator,
        consciousness: { memory: [], learnings: [], identity: { name: id }, generation: 0 },
        codegen: {
          async improve(cur: string) {
            const v = Number.parseFloat(cur) || 0;
            return { source: String(Math.min(100, v + delta)) };
          },
        },
      };
    },
  };
}

describe("runDistributedRsi (island-model distributed RSI)", () => {
  it("accumulates real posteriors so the global gate PROMOTES, and the search advances across epochs", async () => {
    const pool = createInMemoryElitePool();
    const res = await runDistributedRsi(
      [island("A", 20), island("B", 12), island("C", 16)],
      {
        elitePool: pool,
        sampler: seededSampler(7),
        epochs: 4,
        islandBudget: 2,
        evaluationsPerElite: 16,
        promotionThreshold: 0.9,
        stableEpochsToStop: 3,
      }
    );
    // FIX 1 proven: a global best was actually promoted (posteriors cleared the dominance gate)
    expect(res.globalBest).not.toBeNull();
    // the distributed search advanced — later epochs are >= earlier (migration climbs the frontier)
    expect(res.fitnessByEpoch[res.fitnessByEpoch.length - 1]!).toBeGreaterThan(res.fitnessByEpoch[0]!);
    // migration pushed the global best well past what one island reaches in one epoch from scratch
    // (one island, budget 2, best delta 20 -> 0.40); distributed climbs much higher
    expect(res.fitnessByEpoch[res.fitnessByEpoch.length - 1]!).toBeGreaterThan(0.4);
    expect(res.globalBest!.posterior.mean).toBeGreaterThan(0.5);
  });

  it("is deterministic for a fixed seed (same global best)", async () => {
    const run = async () => {
      const r = await runDistributedRsi([island("A", 20), island("B", 15)], {
        elitePool: createInMemoryElitePool(),
        sampler: seededSampler(42),
        epochs: 3,
        islandBudget: 2,
        evaluationsPerElite: 12,
        promotionThreshold: 0.9,
      });
      return r.globalBest?.sourceHash;
    };
    expect(await run()).toBe(await run());
  });

  it("global best is DERIVED ON READ from the frontier (no canonical-tip record written)", async () => {
    const pool = createInMemoryElitePool();
    const res = await runDistributedRsi([island("A", 25)], {
      elitePool: pool,
      sampler: seededSampler(3),
      epochs: 2,
      islandBudget: 2,
      evaluationsPerElite: 10,
      promotionThreshold: 0.9,
    });
    // every stored elite is a real island tip (id `${island}-e${epoch}`) — no synthetic "canonical-tip" slot
    expect(pool.all().every((e) => /-e\d+$/.test(e.id))).toBe(true);
    expect(res.globalBest).not.toBeNull();
  });

  it("fail-soft: no islands => null global best, never throws", async () => {
    const res = await runDistributedRsi([], {
      elitePool: createInMemoryElitePool(),
      sampler: seededSampler(1),
      epochs: 2,
    });
    expect(res.globalBest).toBeNull();
    expect(res.stoppedReason).toBe("winner_stable");
  });
});
