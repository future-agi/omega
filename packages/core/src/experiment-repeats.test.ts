import { describe, expect, it } from "vitest";
import { runExperiment, summarizeExperiment, type ExperimentVariant, type ExperimentVariantResult } from "./experiment.js";

const A: ExperimentVariant = { id: "a", descriptor: { prompt: "a" } };
const B: ExperimentVariant = { id: "b", descriptor: { prompt: "b" } };
const BASE: ExperimentVariant = { id: "base", descriptor: { prompt: "base" } };

/** Scores each variant from a list of scores, one per call of that variant, in call order. */
function scoredBy(scores: Readonly<Record<string, readonly number[]>>) {
  const calls: string[] = [];
  const evaluator = (variant: ExperimentVariant): ExperimentVariantResult => {
    const seen = calls.filter((id) => id === variant.id).length;
    calls.push(variant.id);
    const score = scores[variant.id]![seen]!;
    return { variant, score, passed: score >= 0.5, notes: `call ${seen + 1}` };
  };
  return { evaluator, calls };
}

describe("runExperiment repeats", () => {
  it("evaluates each variant once, with no new fields, by default and with repeats 1", async () => {
    for (const repeats of [undefined, 1]) {
      const { evaluator, calls } = scoredBy({ a: [0.4], base: [0.1] });
      const outcome = await runExperiment({ goal: "g", variants: [A], baseline: BASE, evaluator, ...(repeats !== undefined ? { repeats } : {}) });
      if (outcome.blockedReason !== undefined) throw new Error("blocked");
      expect(calls).toEqual(["a", "base"]);
      expect(outcome.variantResults[0]).toEqual({ variant: A, score: 0.4, passed: false, notes: "call 1" });
      expect(outcome).not.toHaveProperty("baselineRepeats");
      expect(summarizeExperiment(outcome)).not.toHaveProperty("repeats");
    }
  });

  it("evaluates each variant and the baseline `repeats` times, scores the mean and reports the spread", async () => {
    const { evaluator, calls } = scoredBy({ a: [1, 0, 0.5], b: [0.6, 0.6, 0.6], base: [0.2, 0.4, 0.3] });
    const outcome = await runExperiment({ goal: "g", variants: [A, B], baseline: BASE, evaluator, repeats: 3 });
    if (outcome.blockedReason !== undefined) throw new Error("blocked");

    expect(calls).toEqual(["a", "a", "a", "b", "b", "b", "base", "base", "base"]);
    const [a, b] = outcome.variantResults;
    expect(a!.score).toBeCloseTo(0.5, 10);
    expect(a!.passed).toBe(false);
    expect(a!.repeats).toEqual({
      runs: 3,
      passedRuns: 2,
      passRate: 2 / 3,
      meanScore: 0.5,
      stddevScore: expect.closeTo(Math.sqrt(1 / 6), 10),
      minScore: 0,
      maxScore: 1
    });
    expect(a!.samples!.map((sample) => [sample.repeat, sample.score])).toEqual([[1, 1], [2, 0], [3, 0.5]]);
    // The representative is the first failing run, without a `repeat` of its own.
    expect(a!.notes).toBe("call 2");
    expect(a).not.toHaveProperty("repeat");

    expect(b!.score).toBeCloseTo(0.6, 10);
    expect(b!.passed).toBe(true);
    expect(b!.repeats).toMatchObject({ runs: 3, passedRuns: 3, stddevScore: 0 });

    // The winner is chosen on the mean score: b (0.6) over a (0.5), whose first run scored 1.
    expect(outcome.winner.id).toBe("b");
    expect(outcome.winnerScore).toBeCloseTo(0.6, 10);
    expect(outcome.baselineScore).toBeCloseTo(0.3, 10);
    expect(outcome.baselineRepeats).toMatchObject({ runs: 3, meanScore: expect.closeTo(0.3, 10), minScore: 0.2, maxScore: 0.4 });
    expect(outcome.retainProposal?.improvement).toBeCloseTo(0.3, 10);
    expect(summarizeExperiment(outcome).repeats).toBe(3);
  });

  it("refuses a repeats value that is not a positive integer before any variant is evaluated", async () => {
    for (const repeats of [0, -2, 2.5, Number.NaN]) {
      const { evaluator, calls } = scoredBy({ a: [1] });
      await expect(runExperiment({ goal: "g", variants: [A], evaluator, repeats }))
        .rejects.toThrow(`Experiment repeats must be a positive integer; got ${String(repeats)}.`);
      expect(calls).toEqual([]);
    }
  });
});
