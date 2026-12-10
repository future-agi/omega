import { describe, expect, it } from "vitest";
import {
  runExperiment,
  isExperimentBlocked,
  hasRetainProposal,
  summarizeExperiment,
  OMEGA_EXPERIMENT_PROTOCOL,
  type ExperimentVariant,
  type ExperimentVariantResult,
  type VariantEvaluator
} from "./experiment.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const GOAL = "maximise task completion rate on tool-use benchmarks";

const variantA: ExperimentVariant = {
  id: "var_a",
  name: "Concise prompt",
  descriptor: { strategy: "concise", temperature: 0.3 }
};

const variantB: ExperimentVariant = {
  id: "var_b",
  name: "Chain-of-thought prompt",
  descriptor: { strategy: "chain-of-thought", temperature: 0.7 }
};

const variantC: ExperimentVariant = {
  id: "var_c",
  name: "Few-shot prompt",
  descriptor: { strategy: "few-shot", temperature: 0.5 }
};

const baselineVariant: ExperimentVariant = {
  id: "var_baseline",
  name: "Existing policy",
  descriptor: { strategy: "baseline", temperature: 0.5 }
};

/** Simple deterministic evaluator: uses a static score table. */
function makeEvaluator(scoreTable: Record<string, number>): VariantEvaluator {
  return (variant, _goal): ExperimentVariantResult => {
    const score = scoreTable[variant.id] ?? 0;
    return { variant, score, passed: score > 0 };
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runExperiment — happy path: best-scoring variant wins + retain proposal", () => {
  it("selects the highest-scoring variant and emits a retain proposal when it beats baseline", async () => {
    const evaluator = makeEvaluator({
      var_a: 0.6,
      var_b: 0.85, // <-- best
      var_c: 0.7,
      var_baseline: 0.5
    });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA, variantB, variantC],
      baseline: baselineVariant,
      evaluator
    });

    // Not blocked
    expect(isExperimentBlocked(outcome)).toBe(false);
    if (isExperimentBlocked(outcome)) return; // narrow type

    // Winner is variantB
    expect(outcome.winner.id).toBe("var_b");
    expect(outcome.winnerScore).toBe(0.85);
    expect(outcome.baselineScore).toBe(0.5);

    // Retain proposal is present and correctly structured
    expect(outcome.retainProposal).toBeDefined();
    const proposal = outcome.retainProposal!;
    expect(proposal.protocol).toBe(OMEGA_EXPERIMENT_PROTOCOL);
    expect(proposal.applied).toBe(false); // NEVER auto-applied
    expect(proposal.winner.id).toBe("var_b");
    expect(proposal.rollbackRef).toBe("var_baseline");
    expect(proposal.improvement).toBeCloseTo(0.35, 5);
    expect(proposal.experimentId).toBe(outcome.id);
  });

  it("carries the protocol constant on both the result and the proposal", async () => {
    const evaluator = makeEvaluator({ var_a: 0.9, var_baseline: 0.4 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA],
      baseline: baselineVariant,
      evaluator
    });

    expect(outcome.protocol).toBe(OMEGA_EXPERIMENT_PROTOCOL);
    if (!isExperimentBlocked(outcome)) {
      expect(outcome.retainProposal?.protocol).toBe(OMEGA_EXPERIMENT_PROTOCOL);
    }
  });

  it("all variant results are returned in input order", async () => {
    const evaluator = makeEvaluator({ var_a: 0.5, var_b: 0.7, var_c: 0.6 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA, variantB, variantC],
      evaluator
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");

    const ids = outcome.variantResults.map((r) => r.variant.id);
    expect(ids).toEqual(["var_a", "var_b", "var_c"]);
  });
});

describe("runExperiment — no regression promoted: winner below baseline margin ⇒ no retain", () => {
  it("suppresses retain proposal when winner does NOT beat baseline by required margin", async () => {
    // Baseline = 0.8, winner = 0.85, margin = 0.1 ⇒ improvement 0.05 < 0.1 ⇒ no proposal
    const evaluator = makeEvaluator({
      var_a: 0.75,
      var_b: 0.85, // best variant
      var_baseline: 0.8
    });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA, variantB],
      baseline: baselineVariant,
      evaluator,
      baselineMargin: 0.1
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    expect(outcome.winner.id).toBe("var_b");
    expect(outcome.retainProposal).toBeUndefined();
    expect(hasRetainProposal(outcome)).toBe(false);
  });

  it("suppresses retain proposal when winner score equals baseline (zero improvement)", async () => {
    const evaluator = makeEvaluator({ var_a: 0.5, var_baseline: 0.5 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA],
      baseline: baselineVariant,
      evaluator
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    expect(outcome.retainProposal).toBeUndefined();
  });

  it("suppresses retain proposal when winner scores below baseline", async () => {
    const evaluator = makeEvaluator({ var_a: 0.3, var_baseline: 0.8 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA],
      baseline: baselineVariant,
      evaluator
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    expect(outcome.retainProposal).toBeUndefined();
  });

  it("emits retain proposal when improvement exactly exceeds (not equals) baselineMargin", async () => {
    // margin=0.1, improvement=0.11 ⇒ should emit
    const evaluator = makeEvaluator({ var_a: 0.91, var_baseline: 0.8 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA],
      baseline: baselineVariant,
      evaluator,
      baselineMargin: 0.1
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    expect(outcome.retainProposal).toBeDefined();
    expect(outcome.retainProposal!.improvement).toBeCloseTo(0.11, 5);
  });
});

describe("runExperiment — fail-closed: empty variants ⇒ blocked", () => {
  it("blocks and returns blockedReason when variants array is empty", async () => {
    const evaluator = makeEvaluator({});

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [],
      evaluator
    });

    expect(isExperimentBlocked(outcome)).toBe(true);
    expect(outcome.protocol).toBe(OMEGA_EXPERIMENT_PROTOCOL);
    expect(outcome.blockedReason).toBeTruthy();

    // Blocked outcome has no winner or proposal
    if (isExperimentBlocked(outcome)) {
      expect(outcome.winner).toBeUndefined();
      expect(outcome.retainProposal).toBeUndefined();
      expect(outcome.variantResults).toBeUndefined();
    }
  });
});

describe("runExperiment — deterministic tie-break", () => {
  it("selects the variant with the lower lexicographic id when scores are equal", async () => {
    // var_a and var_b both score 0.8; 'var_a' < 'var_b' lexicographically ⇒ var_a wins
    const evaluator = makeEvaluator({ var_a: 0.8, var_b: 0.8, var_c: 0.5 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantB, variantA, variantC], // intentionally not in id-order
      evaluator
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    expect(outcome.winner.id).toBe("var_a");
  });

  it("tie-break is stable even when three variants share the same score", async () => {
    const varX: ExperimentVariant = { id: "var_x", descriptor: {} };
    const varM: ExperimentVariant = { id: "var_m", descriptor: {} };
    const varZ: ExperimentVariant = { id: "var_z", descriptor: {} };

    const evaluator = makeEvaluator({ var_x: 1.0, var_m: 1.0, var_z: 1.0 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [varZ, varX, varM], // shuffled
      evaluator
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    // Lowest lexicographic id among var_m, var_x, var_z is var_m
    expect(outcome.winner.id).toBe("var_m");
  });
});

describe("runExperiment — synthetic baseline (no baseline supplied)", () => {
  it("uses score 0 as baseline when none supplied, any positive winner gets a proposal", async () => {
    const evaluator = makeEvaluator({ var_a: 0.4 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA],
      evaluator
      // no baseline
    });

    if (isExperimentBlocked(outcome)) throw new Error("unexpected block");
    expect(outcome.baselineScore).toBe(0);
    expect(outcome.retainProposal).toBeDefined();
    expect(outcome.retainProposal!.rollbackRef).toBe("baseline_synthetic");
    expect(outcome.retainProposal!.applied).toBe(false);
  });
});

describe("summarizeExperiment", () => {
  it("summarizes a successful experiment with a proposal", async () => {
    const evaluator = makeEvaluator({ var_b: 0.9, var_baseline: 0.5 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantB],
      baseline: baselineVariant,
      evaluator
    });

    const summary = summarizeExperiment(outcome);
    expect(summary.protocol).toBe(OMEGA_EXPERIMENT_PROTOCOL);
    expect(summary.blocked).toBe(false);
    expect(summary.retained).toBe(true);
    expect(summary.winnerId).toBe("var_b");
    expect(summary.improvement).toBeCloseTo(0.4, 5);
    expect(summary.variantCount).toBe(1);
    expect(summary.blockedReason).toBeUndefined();
  });

  it("summarizes a blocked experiment correctly", async () => {
    const outcome = await runExperiment({ goal: GOAL, variants: [], evaluator: makeEvaluator({}) });

    const summary = summarizeExperiment(outcome);
    expect(summary.blocked).toBe(true);
    expect(summary.retained).toBe(false);
    expect(summary.blockedReason).toBeTruthy();
    expect(summary.variantCount).toBe(0);
  });

  it("summarizes a run where no variant cleared the margin", async () => {
    const evaluator = makeEvaluator({ var_a: 0.51, var_baseline: 0.5 });

    const outcome = await runExperiment({
      goal: GOAL,
      variants: [variantA],
      baseline: baselineVariant,
      evaluator,
      baselineMargin: 0.1
    });

    const summary = summarizeExperiment(outcome);
    expect(summary.retained).toBe(false);
    expect(summary.blocked).toBe(false);
    expect(summary.winnerId).toBe("var_a");
  });
});
