import { describe, expect, it } from "vitest";

import {
  completeRanking,
  dcg,
  evaluateRetrieval,
  evaluateRetrievalTurnToSession,
  ndcg
} from "./harness-os-memory-eval.js";

describe("LongMemEval retrieval metrics parity", () => {
  // Hand-computed against `eval_utils.py`. dcg does NOT discount position 1, and position 2 is
  // divided by log2(2) = 1, so [1,1] scores 2.0 and [1,0,1] scores 1 + 1/log2(3).
  it("reproduces upstream's undiscounted-first-position DCG", () => {
    expect(dcg([1, 1], 2)).toBeCloseTo(2, 12);
    expect(dcg([1, 0, 1], 3)).toBeCloseTo(1 + 1 / Math.log2(3), 12);
    expect(dcg([], 5)).toBe(0);
  });

  it("computes nDCG over binary relevance with the ideal ranking", () => {
    const corpusIds = ["a", "b", "c", "d"];
    const correct = new Set(["c"]);
    // Perfect ranking puts c first.
    expect(ndcg([2, 0, 1, 3], correct, corpusIds, 4)).toBeCloseTo(1, 12);
    // c at rank 3 -> 1/log2(3) over an ideal DCG of 1.
    expect(ndcg([0, 1, 2, 3], correct, corpusIds, 4)).toBeCloseTo(1 / Math.log2(3), 12);
    expect(ndcg([0, 1, 2, 3], new Set<string>(), corpusIds, 4)).toBe(0);
  });

  it("separates recall_any from recall_all, which is the number that gets inflated", () => {
    const corpusIds = ["a", "b", "c", "d"];
    const correct = new Set(["a", "d"]);
    const atTwo = evaluateRetrieval([0, 1, 2, 3], correct, corpusIds, 2);
    expect(atTwo.recallAny).toBe(1);
    expect(atTwo.recallAll).toBe(0);
    const atFour = evaluateRetrieval([0, 1, 2, 3], correct, corpusIds, 4);
    expect(atFour.recallAll).toBe(1);
    expect(atTwo.reciprocalRank).toBe(1);
  });

  it("rolls turn ids up to sessions and widens k until k distinct sessions are seen", () => {
    // Five turns from two sessions. Session s2 holds the evidence at turn index 4.
    const corpusIds = ["s1_1", "s1_2", "s1_3", "s1_4", "s2_1"];
    const correct = ["s2_1"];
    // Top-2 turns are both from s1, so a naive session recall@2 would miss s2. Upstream widens k
    // until two DISTINCT sessions are inside the window, which pulls s2_1 in.
    const rolled = evaluateRetrievalTurnToSession([0, 1, 2, 3, 4], correct, corpusIds, 2);
    expect(rolled.recallAll).toBe(1);
    expect(rolled.k).toBe(2);
    // Turn-level at the same cutoff does NOT see it.
    const turnLevel = evaluateRetrieval([0, 1, 2, 3, 4], new Set(correct), corpusIds, 2);
    expect(turnLevel.recallAll).toBe(0);
  });

  it("completes a partial retriever result with the untouched corpus tail", () => {
    const corpusIds = ["a", "b", "c", "d"];
    const { rankings, returnedCount } = completeRanking(["c", "a"], corpusIds);
    expect(returnedCount).toBe(2);
    expect(rankings).toEqual([2, 0, 1, 3]);
    // Padding can only make an evidence item's rank WORSE than a full-corpus retriever's, so it
    // never flatters the system under test.
    const { rankings: empty } = completeRanking([], corpusIds);
    expect(empty).toEqual([0, 1, 2, 3]);
  });
});
