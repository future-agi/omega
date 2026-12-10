import { describe, it, expect } from "vitest";
import { runEvolutionaryRound } from "./evolutionary-round.js";
import type { Lineage } from "./recombination.js";

const lin = (id: string, genome: number): Lineage<number> => ({ id, genome, fitness: genome });
const dist = (a: Lineage<number>, b: Lineage<number>): number =>
  Math.abs(a.genome - b.genome) / Math.max(1, Math.abs(a.genome) + Math.abs(b.genome));

describe("runEvolutionaryRound — variation × selection × recombination × propagation", () => {
  it("improves the best via variation+selection, then recombination beats both, and propagates winners", async () => {
    let propagated: readonly Lineage<number>[] = [];
    const res = await runEvolutionaryRound([lin("A", 5), lin("B", 8)], {
      vary: (p) => [p.genome + 1, p.genome - 1], // one better, one worse
      evaluate: (g) => g,
      merge: (a, b) => a + b, // 6 + 9 = 15 > both
      distance: dist,
      propagate: (w) => {
        propagated = w;
      },
    });
    expect(res.variation.improved).toBe(2); // both parents found a better variant
    expect(res.recombined?.fitness).toBe(15);
    expect(res.best.fitness).toBe(15);
    expect(res.bestFitnessDelta).toBe(7); // 15 − prior best 8
    expect([...propagated].map((l) => l.fitness).sort((x, y) => x - y)).toEqual([9, 15]);
    expect(res.converged).toBe(false);
  });

  it("keep-best + converged read-out: no diversity, no improvement, failed merge → converged, no regression", async () => {
    const res = await runEvolutionaryRound([lin("A", 5), lin("B", 5)], {
      vary: () => [5, 5], // identical variants → zero entropy, no improvement
      evaluate: (g) => g,
      merge: () => 1, // worse than both parents → recombination discarded
      distance: () => 0.5,
    });
    expect(res.variation.improved).toBe(0);
    expect(res.variation.entropy).toBe(0);
    expect(res.recombined).toBeUndefined();
    expect(res.converged).toBe(true);
    expect(res.bestFitnessDelta).toBe(0); // keep-best: the best never regresses
  });

  it("entropy of the variant population reflects genuine divergence", async () => {
    const res = await runEvolutionaryRound([lin("A", 10)], {
      vary: () => [1, 2, 3, 4], // 4 distinct variants → high entropy
      evaluate: (g) => g,
      merge: (a, b) => a + b,
      distance: dist,
    });
    expect(res.variation.entropy).toBeCloseTo(1); // uniform over 4 distinct
  });

  it("throws on an empty population", async () => {
    await expect(
      runEvolutionaryRound([], { vary: () => [], evaluate: (g) => g, merge: (a, b) => a, distance: () => 0 }),
    ).rejects.toThrow(/empty population/);
  });
});
