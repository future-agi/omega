// Adversarial regression tests for Report 07 P1-7: non-finite scores & baselineMargin in core.runExperiment.
import { describe, expect, it } from "vitest";
import { runExperiment, type ExperimentVariant } from "./experiment.js";

const vA: ExperimentVariant = { id: "v_broken", descriptor: { mode: "broken" } };
const vB: ExperimentVariant = { id: "v_good", descriptor: { mode: "good" } };
const baseline: ExperimentVariant = { id: "v_base", descriptor: { mode: "base" } };

describe("runExperiment — P1-7 non-finite score & baselineMargin rejection", () => {
  it("rejects when a variant evaluator returns NaN so NaN can never win", async () => {
    await expect(runExperiment({
      goal: "accuracy",
      variants: [vA, vB],
      evaluator: (variant) => ({
        variant,
        score: variant.id === "v_broken" ? Number.NaN : 0.99,
        passed: true
      })
    })).rejects.toThrow(/non-finite score/i);
  });

  it("rejects when a variant evaluator returns +Infinity so it can never win or emit a bogus retainProposal", async () => {
    await expect(runExperiment({
      goal: "accuracy",
      variants: [vA, vB],
      baseline,
      baselineMargin: 0.1,
      evaluator: (variant) => ({
        variant,
        score: variant.id === "v_broken" ? Number.POSITIVE_INFINITY : 0.8,
        passed: true
      })
    })).rejects.toThrow(/non-finite score/i);
  });

  it("rejects when a variant or baseline evaluator returns -Infinity or NaN", async () => {
    await expect(runExperiment({
      goal: "accuracy",
      variants: [vB],
      baseline,
      evaluator: (variant) => ({
        variant,
        score: variant.id === "v_base" ? Number.NEGATIVE_INFINITY : 0.5,
        passed: true
      })
    })).rejects.toThrow(/non-finite score/i);

    await expect(runExperiment({
      goal: "accuracy",
      variants: [vB],
      baseline,
      evaluator: (variant) => ({
        variant,
        score: variant.id === "v_base" ? Number.NaN : 0.5,
        passed: true
      })
    })).rejects.toThrow(/non-finite score/i);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])("rejects non-finite baselineMargin (%s)", async (baselineMargin) => {
    await expect(runExperiment({
      goal: "accuracy",
      variants: [vB],
      baseline,
      baselineMargin,
      evaluator: (variant) => ({ variant, score: 0.8, passed: true })
    })).rejects.toThrow(/baselineMargin must be a finite number/i);
  });

  it("rejects non-finite scores inside repeated runs (repeats > 1)", async () => {
    let calls = 0;
    await expect(runExperiment({
      goal: "accuracy",
      variants: [vB],
      repeats: 3,
      evaluator: (variant) => {
        calls += 1;
        return { variant, score: calls === 2 ? Number.NaN : 0.9, passed: true };
      }
    })).rejects.toThrow(/non-finite score/i);
  });

  it("rejects overflowing finite difference (improvement === Infinity) instead of emitting a retainProposal", async () => {
    await expect(runExperiment({
      goal: "accuracy",
      variants: [vB],
      baseline,
      evaluator: (variant) => ({
        variant,
        score: variant.id === "v_base" ? -1e308 : 1e308,
        passed: true
      })
    })).rejects.toThrow(/improvement over baseline must be a finite number/i);
  });
});
