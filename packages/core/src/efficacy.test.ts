import { describe, expect, it } from "vitest";
import {
  OMEGA_EFFICACY_PROTOCOL,
  EFFICACY_PERSIST_THRESHOLD,
  EFFICACY_STOP_THRESHOLD,
  EFFICACY_REPEATED_FAILURE_COLLAPSE_THRESHOLD,
  assessSolvability,
  recommendPersistence,
  isEfficacySolvabilityReceipt
} from "./efficacy.js";
import type {
  EfficacySignals,
  EfficacyPastSuccess,
  EfficacySubgoal,
  EfficacyFailureRecord
} from "./efficacy.js";

/**
 * `omega-efficacy/v0` — falsifiable controls (self-efficacy organ).
 *
 * Tests are organized by the three behavioral contracts:
 *   1. Positive evidence → high belief → recommend persist
 *   2. Zero progress + repeated identical failure → low belief → recommend stop (anti-sunk-cost)
 *   3. Decomposability raises belief
 *   4. Determinism: same inputs always produce the same outputs
 *   5. Edge cases: boundaries, empty signals, type guards
 */

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const highSimilaritySuccess: EfficacyPastSuccess = { label: "prior-task-A", similarity: 0.9 };
const mediumSimilaritySuccess: EfficacyPastSuccess = { label: "prior-task-B", similarity: 0.6 };

const solvableSubgoal: EfficacySubgoal = { label: "step-1", estimatedSolvability: 0.9 };
const hardSubgoal: EfficacySubgoal = { label: "step-2", estimatedSolvability: 0.7 };

/** An identical (non-novel) failure with a fixed attemptKey. */
function identicalFailure(key = "approach-A"): EfficacyFailureRecord {
  return { attemptKey: key, isNovel: false, description: "same error as before" };
}

/** A novel failure — tries something new; does NOT count toward helplessness. */
function novelFailure(key: string): EfficacyFailureRecord {
  return { attemptKey: key, isNovel: true, description: "different approach, new information" };
}

// ---------------------------------------------------------------------------
// 1. Positive evidence → high belief → persist
// ---------------------------------------------------------------------------

describe("assessSolvability — positive evidence → high belief → persist", () => {
  it("partial progress + a similar past success → belief above persist threshold → recommend persist", () => {
    const signals: EfficacySignals = {
      progressRatio: 0.45,
      priorProgressRatio: 0.2,
      pastSuccesses: [highSimilaritySuccess],
      topic: "data-pipeline-refactor"
    };

    const receipt = assessSolvability(signals);

    expect(receipt.protocol).toBe(OMEGA_EFFICACY_PROTOCOL);
    expect(receipt.belief).toBeGreaterThan(EFFICACY_PERSIST_THRESHOLD);
    expect(receipt.components.progressScore).toBeGreaterThan(0);
    expect(receipt.components.precedentScore).toBeGreaterThan(0.6);
    expect(receipt.components.isLearnedHelplessness).toBe(false);

    const rec = recommendPersistence(receipt);
    expect(rec.action).toBe("persist");
    expect(rec.isLearnedHelplessness).toBe(false);
    expect(rec.suggestedRemainingAttempts).toBeGreaterThan(0);
  });

  it("high progress ratio alone (no past successes) → moderate-to-high belief → persist or persist-cautiously", () => {
    const signals: EfficacySignals = {
      progressRatio: 0.75,
      priorProgressRatio: 0.3
    };

    const receipt = assessSolvability(signals);

    // progress score should be high; belief should be above stop threshold at minimum
    expect(receipt.belief).toBeGreaterThan(EFFICACY_STOP_THRESHOLD);
    expect(receipt.components.progressScore).toBeGreaterThan(0.5);

    const rec = recommendPersistence(receipt);
    expect(["persist", "persist-cautiously"]).toContain(rec.action);
  });

  it("multiple past successes compound precedent score → raised belief", () => {
    // progressRatio above the zero-progress epsilon so the stall penalty does not fire;
    // minimal progress itself is low so the precedent score is the dominant signal.
    const lowSignals: EfficacySignals = {
      progressRatio: 0.08,
      priorProgressRatio: 0.0,
      pastSuccesses: [highSimilaritySuccess, mediumSimilaritySuccess]
    };

    const receipt = assessSolvability(lowSignals);

    expect(receipt.components.precedentScore).toBeGreaterThan(0.5);
    // Precedent (weight 30%) drives belief above a bare-minimum floor.
    expect(receipt.belief).toBeGreaterThan(0.1);
  });

  it("progress + past success + subgoals → high belief composite", () => {
    const signals: EfficacySignals = {
      progressRatio: 0.4,
      priorProgressRatio: 0.1,
      pastSuccesses: [highSimilaritySuccess],
      subgoals: [solvableSubgoal, hardSubgoal]
    };

    const receipt = assessSolvability(signals);

    expect(receipt.belief).toBeGreaterThan(EFFICACY_PERSIST_THRESHOLD);
    expect(receipt.components.decomposabilityScore).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Zero progress + repeated identical failure → low belief → stop (anti-sunk-cost)
// ---------------------------------------------------------------------------

describe("assessSolvability — zero progress + repeated identical failure → stop (anti-sunk-cost)", () => {
  it(`${EFFICACY_REPEATED_FAILURE_COLLAPSE_THRESHOLD} identical failures → isLearnedHelplessness + recommend stop`, () => {
    // Build exactly the collapse-threshold count of identical (non-novel) failures with the SAME key.
    const failures: EfficacyFailureRecord[] = Array.from(
      { length: EFFICACY_REPEATED_FAILURE_COLLAPSE_THRESHOLD },
      () => identicalFailure("approach-A")
    );

    const signals: EfficacySignals = {
      progressRatio: 0.0,
      priorProgressRatio: 0.0,
      failureHistory: failures
    };

    const receipt = assessSolvability(signals);

    expect(receipt.belief).toBeLessThanOrEqual(EFFICACY_STOP_THRESHOLD);
    expect(receipt.components.isLearnedHelplessness).toBe(true);
    expect(receipt.components.identicalFailureCount).toBe(EFFICACY_REPEATED_FAILURE_COLLAPSE_THRESHOLD);

    const rec = recommendPersistence(receipt);
    expect(rec.action).toBe("stop");
    expect(rec.isLearnedHelplessness).toBe(true);
    expect(rec.suggestedRemainingAttempts).toBe(0);
  });

  it("zero progress + repeated failures → belief collapses even when there is precedent (sunk-cost guard)", () => {
    // Agent has past successes but is helpless in THIS task — precedent alone must not keep it going.
    const failures: EfficacyFailureRecord[] = Array.from(
      { length: EFFICACY_REPEATED_FAILURE_COLLAPSE_THRESHOLD },
      () => identicalFailure("same-path")
    );

    const signals: EfficacySignals = {
      progressRatio: 0.0,
      priorProgressRatio: 0.0,
      pastSuccesses: [highSimilaritySuccess],
      failureHistory: failures
    };

    const receipt = assessSolvability(signals);

    // Helplessness penalty must override the precedent boost — belief must collapse.
    expect(receipt.components.isLearnedHelplessness).toBe(true);
    expect(receipt.belief).toBeLessThanOrEqual(EFFICACY_PERSIST_THRESHOLD);

    const rec = recommendPersistence(receipt);
    expect(rec.action).toBe("stop");
  });

  it("2 identical failures (below threshold) → partial penalty but NOT helplessness → not stop", () => {
    const failures: EfficacyFailureRecord[] = [
      identicalFailure("path-X"),
      identicalFailure("path-X")
    ];

    const signals: EfficacySignals = {
      progressRatio: 0.3,
      priorProgressRatio: 0.1,
      failureHistory: failures
    };

    const receipt = assessSolvability(signals);

    // Below collapse threshold → not learned helplessness
    expect(receipt.components.isLearnedHelplessness).toBe(false);
    expect(receipt.components.identicalFailureCount).toBe(2);
    // Agent still has some belief given progress
    expect(receipt.belief).toBeGreaterThan(0);
  });

  it("NOVEL failures do NOT count toward learned-helplessness (sunk-cost distinction)", () => {
    // Agent has tried many different things (all novel) — this is LEARNING, not helplessness.
    const manyNovelFailures: EfficacyFailureRecord[] = Array.from({ length: 10 }, (_, i) =>
      novelFailure(`novel-approach-${i}`)
    );

    const signals: EfficacySignals = {
      progressRatio: 0.1,
      priorProgressRatio: 0.05,
      failureHistory: manyNovelFailures
    };

    const receipt = assessSolvability(signals);

    // All failures are novel → zero identical → no helplessness
    expect(receipt.components.identicalFailureCount).toBe(0);
    expect(receipt.components.isLearnedHelplessness).toBe(false);
  });

  it("zero progress with no prior measurement does NOT penalize (first attempt)", () => {
    // First attempt: priorProgressRatio absent → no penalty for zero progress
    const signals: EfficacySignals = {
      progressRatio: 0.0
      // no priorProgressRatio — first evaluation
    };

    const receipt = assessSolvability(signals);

    // No zero-progress penalty on first attempt
    expect(receipt.components.zeroProgressPenalty).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 3. Decomposability raises belief
// ---------------------------------------------------------------------------

describe("assessSolvability — decomposability raises belief", () => {
  it("solvable subgoals raise belief compared to no subgoals (all other inputs equal)", () => {
    const base: EfficacySignals = {
      progressRatio: 0.1,
      priorProgressRatio: 0.1
    };

    const withSubgoals: EfficacySignals = {
      ...base,
      subgoals: [solvableSubgoal, hardSubgoal]
    };

    const receiptBase = assessSolvability(base);
    const receiptDecomposed = assessSolvability(withSubgoals);

    expect(receiptDecomposed.belief).toBeGreaterThan(receiptBase.belief);
    expect(receiptDecomposed.components.decomposabilityScore).toBeGreaterThan(0);
  });

  it("decomposability score is proportional to average subgoal solvability", () => {
    const highSolvability = assessSolvability({
      progressRatio: 0,
      subgoals: [{ label: "x", estimatedSolvability: 1.0 }, { label: "y", estimatedSolvability: 0.9 }]
    });
    const lowSolvability = assessSolvability({
      progressRatio: 0,
      subgoals: [{ label: "x", estimatedSolvability: 0.1 }, { label: "y", estimatedSolvability: 0.2 }]
    });

    expect(highSolvability.components.decomposabilityScore).toBeGreaterThan(
      lowSolvability.components.decomposabilityScore
    );
  });

  it("a single fully-solvable subgoal scores near 1.0 for decomposabilityScore", () => {
    const receipt = assessSolvability({
      progressRatio: 0,
      subgoals: [{ label: "trivial", estimatedSolvability: 1.0 }]
    });

    expect(receipt.components.decomposabilityScore).toBeGreaterThan(0.7);
  });

  it("empty subgoals array → decomposabilityScore of 0", () => {
    const receipt = assessSolvability({
      progressRatio: 0.5,
      priorProgressRatio: 0.2,
      subgoals: []
    });

    expect(receipt.components.decomposabilityScore).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Determinism: same inputs always produce the same outputs
// ---------------------------------------------------------------------------

describe("assessSolvability + recommendPersistence — determinism", () => {
  const deterministicSignals: EfficacySignals = {
    progressRatio: 0.35,
    priorProgressRatio: 0.1,
    pastSuccesses: [{ label: "p1", similarity: 0.8 }],
    subgoals: [{ label: "s1", estimatedSolvability: 0.7 }],
    failureHistory: [identicalFailure("key-1"), novelFailure("key-2")],
    topic: "determinism-test",
    capability: "data-processing"
  };

  it("assessSolvability returns identical fingerprint on repeated calls", () => {
    const r1 = assessSolvability(deterministicSignals);
    const r2 = assessSolvability(deterministicSignals);

    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect(r1.belief).toBe(r2.belief);
  });

  it("assessSolvability returns identical belief and components on repeated calls", () => {
    const r1 = assessSolvability(deterministicSignals);
    const r2 = assessSolvability(deterministicSignals);

    expect(r1.components.progressScore).toBe(r2.components.progressScore);
    expect(r1.components.precedentScore).toBe(r2.components.precedentScore);
    expect(r1.components.decomposabilityScore).toBe(r2.components.decomposabilityScore);
    expect(r1.components.identicalFailureCount).toBe(r2.components.identicalFailureCount);
    expect(r1.components.isLearnedHelplessness).toBe(r2.components.isLearnedHelplessness);
  });

  it("recommendPersistence is deterministic for the same belief input", () => {
    const policy = { maxAttempts: 8, attemptsSpent: 3 };
    const r1 = recommendPersistence(0.65, policy);
    const r2 = recommendPersistence(0.65, policy);

    expect(r1.action).toBe(r2.action);
    expect(r1.suggestedRemainingAttempts).toBe(r2.suggestedRemainingAttempts);
    expect(r1.belief).toBe(r2.belief);
  });

  it("different inputs produce different fingerprints", () => {
    const r1 = assessSolvability({ progressRatio: 0.2, priorProgressRatio: 0.1 });
    const r2 = assessSolvability({ progressRatio: 0.8, priorProgressRatio: 0.5 });

    expect(r1.fingerprint).not.toBe(r2.fingerprint);
  });
});

// ---------------------------------------------------------------------------
// 5. recommendPersistence — budget and threshold behavior
// ---------------------------------------------------------------------------

describe("recommendPersistence — budget and threshold policy", () => {
  it("belief above persistThreshold → persist with full remaining budget", () => {
    const rec = recommendPersistence(0.8, { maxAttempts: 10, attemptsSpent: 3 });

    expect(rec.action).toBe("persist");
    expect(rec.suggestedRemainingAttempts).toBe(7);
  });

  it("belief below stopThreshold → stop with zero remaining attempts", () => {
    const rec = recommendPersistence(0.1, { maxAttempts: 10, attemptsSpent: 5 });

    expect(rec.action).toBe("stop");
    expect(rec.suggestedRemainingAttempts).toBe(0);
  });

  it("belief in middle band → persist-cautiously with partial budget", () => {
    // Middle band: between EFFICACY_STOP_THRESHOLD (0.2) and EFFICACY_PERSIST_THRESHOLD (0.4)
    const belief = (EFFICACY_STOP_THRESHOLD + EFFICACY_PERSIST_THRESHOLD) / 2;
    const rec = recommendPersistence(belief, { maxAttempts: 10, attemptsSpent: 0 });

    expect(rec.action).toBe("persist-cautiously");
    expect(rec.suggestedRemainingAttempts).toBeGreaterThan(0);
    expect(rec.suggestedRemainingAttempts).toBeLessThanOrEqual(10);
  });

  it("protocol tag is correct on recommendation", () => {
    const rec = recommendPersistence(0.6);

    expect(rec.protocol).toBe(OMEGA_EFFICACY_PROTOCOL);
  });

  it("custom thresholds override defaults", () => {
    // Raise the persist threshold so belief 0.6 falls in the cautious band
    const rec = recommendPersistence(0.6, { persistThreshold: 0.8, stopThreshold: 0.3 });

    expect(rec.action).toBe("persist-cautiously");
  });
});

// ---------------------------------------------------------------------------
// 6. Type guard
// ---------------------------------------------------------------------------

describe("isEfficacySolvabilityReceipt", () => {
  it("returns true for a real receipt", () => {
    const receipt = assessSolvability({ progressRatio: 0.5 });

    expect(isEfficacySolvabilityReceipt(receipt)).toBe(true);
  });

  it("returns false for null, a number, a plain object, wrong protocol", () => {
    expect(isEfficacySolvabilityReceipt(null)).toBe(false);
    expect(isEfficacySolvabilityReceipt(42)).toBe(false);
    expect(isEfficacySolvabilityReceipt({ protocol: "other", fingerprint: "x", belief: 0.5 })).toBe(false);
    expect(isEfficacySolvabilityReceipt({ protocol: OMEGA_EFFICACY_PROTOCOL, belief: 0.5 })).toBe(false); // no fingerprint
  });
});

// ---------------------------------------------------------------------------
// 7. Receipt shape and metadata
// ---------------------------------------------------------------------------

describe("assessSolvability — receipt shape", () => {
  it("carries protocol tag on every receipt", () => {
    const receipt = assessSolvability({ progressRatio: 0.3 });

    expect(receipt.protocol).toBe(OMEGA_EFFICACY_PROTOCOL);
  });

  it("topic and capability forwarded from signals", () => {
    const receipt = assessSolvability({
      progressRatio: 0.1,
      topic: "my-task",
      capability: "code-gen"
    });

    expect(receipt.topic).toBe("my-task");
    expect(receipt.capability).toBe("code-gen");
  });

  it("metadata forwarded verbatim", () => {
    const receipt = assessSolvability({
      progressRatio: 0.1,
      metadata: { runId: "run-001", source: "test" }
    });

    expect(receipt.metadata).toEqual({ runId: "run-001", source: "test" });
  });

  it("belief is always in [0,1]", () => {
    const extremeSignals: EfficacySignals[] = [
      { progressRatio: 0 },
      { progressRatio: 1 },
      {
        progressRatio: 1,
        priorProgressRatio: 0,
        pastSuccesses: [{ label: "x", similarity: 1 }],
        subgoals: [{ label: "s", estimatedSolvability: 1 }]
      },
      {
        progressRatio: 0,
        priorProgressRatio: 0,
        failureHistory: Array.from({ length: 10 }, () => identicalFailure())
      }
    ];

    for (const signals of extremeSignals) {
      const receipt = assessSolvability(signals);
      expect(receipt.belief).toBeGreaterThanOrEqual(0);
      expect(receipt.belief).toBeLessThanOrEqual(1);
    }
  });
});
