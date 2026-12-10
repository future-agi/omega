import { describe, expect, it } from "vitest";
import {
  BayesianSourcePopulation,
  probBetter,
  selectRobustWinner,
  thompsonAllocate,
  type BayesianSampler
} from "./bayesian-population-improvement.js";
import type { SourceEvaluationPort } from "./recursive-source-improvement.js";

class SeededSampler implements BayesianSampler {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  uniform(): number {
    this.state = (Math.imul(this.state, 1_664_525) + 1_013_904_223) >>> 0;
    return (this.state + 1) / 4_294_967_297;
  }
}

const truePassProbabilities: Readonly<Record<string, number>> = {
  "source:v_good": 0.9,
  "source:v_mid": 0.5,
  "source:v_lucky": 0.5,
  "source:v_bad": 0.3
};

function seededEvaluator(seed: number): SourceEvaluationPort {
  const sampler = new SeededSampler(seed);
  return {
    async evaluate(source) {
      const truePassProbability = truePassProbabilities[source];
      if (truePassProbability === undefined) {
        throw new Error(`missing true pass probability for ${source}`);
      }
      const passes = sampler.uniform() < truePassProbability;
      return { passes, fitness: passes ? 1 : 0 };
    }
  };
}

describe("Bayesian population improvement", () => {
  it("rejects lucky small samples, Thompson-allocates toward the true best, and restores archived versions", async () => {
    const population = new BayesianSourcePopulation();
    const baseline = population.addVersion({ id: "v_mid", source: "source:v_mid" });
    population.addVersion({ id: "v_good", source: "source:v_good" });
    const lucky = population.addVersion({ id: "v_lucky", source: "source:v_lucky" });
    population.addVersion({ id: "v_bad", source: "source:v_bad" });
    const evaluator = seededEvaluator(1);

    for (let evaluation = 0; evaluation < 2; evaluation += 1) {
      const result = await evaluator.evaluate(lucky.source);
      expect(result.passes).toBe(true);
      population.observe(lucky.id, result.passes);
    }

    for (let evaluation = 0; evaluation < 24; evaluation += 1) {
      const currentBaseline = population.getVersion(baseline.id);
      expect(currentBaseline).toBeDefined();
      const result = await evaluator.evaluate(currentBaseline?.source ?? "");
      population.observe(baseline.id, result.passes);
    }

    const luckyAfterTwoPasses = population.getVersion(lucky.id);
    const baselineAfterEvidence = population.getVersion(baseline.id);
    expect(luckyAfterTwoPasses).toBeDefined();
    expect(baselineAfterEvidence).toBeDefined();
    expect(luckyAfterTwoPasses?.posterior.passes).toBe(2);
    expect(luckyAfterTwoPasses?.posterior.fails).toBe(0);

    const luckyBetterThanBaseline = probBetter(
      luckyAfterTwoPasses!,
      baselineAfterEvidence!,
      new SeededSampler(101),
      8_192
    );
    expect(luckyBetterThanBaseline).toBeLessThan(0.95);
    expect(selectRobustWinner(
      population.activeVersions(),
      baselineAfterEvidence!,
      0.95,
      new SeededSampler(102),
      8_192
    )).toBeNull();

    const allocationCounts: Record<string, number> = {
      v_good: 0,
      v_mid: 0,
      v_lucky: 0,
      v_bad: 0
    };
    const allocationSampler = new SeededSampler(2_000);
    let robustWinner = null;
    for (let evaluation = 0; evaluation < 260; evaluation += 1) {
      const allocated = thompsonAllocate(population.activeVersions(), allocationSampler);
      allocationCounts[allocated.id] = (allocationCounts[allocated.id] ?? 0) + 1;
      const result = await evaluator.evaluate(allocated.source);
      population.observe(allocated.id, result.passes);

      if (evaluation % 10 === 9) {
        const currentBaseline = population.getVersion(baseline.id);
        expect(currentBaseline).toBeDefined();
        robustWinner = selectRobustWinner(
          population.activeVersions(),
          currentBaseline!,
          0.95,
          new SeededSampler(3_000 + evaluation),
          8_192
        );
        if (robustWinner !== null) {
          break;
        }
      }
    }

    expect(robustWinner?.id).toBe("v_good");
    const good = population.getVersion("v_good");
    const bad = population.getVersion("v_bad");
    expect(good).toBeDefined();
    expect(bad).toBeDefined();
    expect(probBetter(good!, bad!, new SeededSampler(501), 8_192)).toBeGreaterThanOrEqual(0.95);
    expect(probBetter(bad!, good!, new SeededSampler(502), 8_192)).toBeLessThan(0.95);
    expect(allocationCounts.v_good).toBeGreaterThan(allocationCounts.v_bad);

    const archivedBad = population.archiveVersion("v_bad");
    const restoredBad = population.restore("v_bad");
    expect(restoredBad).toEqual(archivedBad);
  });
});
