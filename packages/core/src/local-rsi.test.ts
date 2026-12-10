import { describe, it, expect } from "vitest";
import { runLocalRsi } from "./local-rsi.js";
import type { Lineage } from "./recombination.js";

const lin = (id: string, genome: number): Lineage<number> => ({ id, genome, fitness: genome });
const dist = (a: Lineage<number>, b: Lineage<number>): number =>
  Math.abs(a.genome - b.genome) / Math.max(1, Math.abs(a.genome) + Math.abs(b.genome));

describe("runLocalRsi — the M1 local RSI loop", () => {
  it("improves a seed over rounds, records a tamper-evident lineage, attributes the gain to the RSI", async () => {
    const res = await runLocalRsi([lin("seed", 5)], {
      rounds: 3,
      vary: (p) => [p.genome + 1], // each round improves by 1
      evaluate: (g) => g,
      merge: (a, b) => a + b,
      distance: dist,
    });
    expect(res.best.fitness).toBe(8); // 5 → 6 → 7 → 8
    expect(res.totalDelta).toBe(3);
    expect(res.improvedByRsi).toBe(true);
    expect(res.roundsRun).toBe(3);
    expect(res.lineage.verify().ok).toBe(true);
    expect(res.lineage.nodes()).toHaveLength(4); // genesis + 3 adopted mutations
  });

  it("recombination across two lineages produces a 2-parent merge node in the lineage", async () => {
    const res = await runLocalRsi([lin("A", 5), lin("B", 6)], {
      rounds: 1,
      vary: (p) => [p.genome + 1], // A→6, B→7
      evaluate: (g) => g,
      merge: (a, b) => a + b, // 6 + 7 = 13 > both
      distance: dist,
    });
    expect(res.best.fitness).toBe(13);
    expect(res.lineage.mergeNodes().length).toBeGreaterThanOrEqual(1);
    expect(res.lineage.verify().ok).toBe(true);
  });

  it("stops early on convergence and reports no RSI improvement (keep-best, no regression)", async () => {
    const res = await runLocalRsi([lin("seed", 5)], {
      rounds: 10,
      vary: () => [5], // no improvement, no diversity
      evaluate: (g) => g,
      merge: () => 1,
      distance: () => 0.5,
    });
    expect(res.roundsRun).toBe(1);
    expect(res.totalDelta).toBe(0);
    expect(res.improvedByRsi).toBe(false);
  });

  it("throws on an empty seed", async () => {
    await expect(
      runLocalRsi([], { rounds: 1, vary: () => [], evaluate: (g) => g, merge: (a) => a, distance: () => 0 }),
    ).rejects.toThrow(/empty seed/);
  });
});
