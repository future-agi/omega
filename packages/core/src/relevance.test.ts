import { describe, expect, it } from "vitest";
import {
  OMEGA_RELEVANCE_PROTOCOL,
  rankRelevance,
  recencyFromAge,
  selectToInvest
} from "./relevance.js";
import type { RankedCandidate, RelevanceCandidate } from "./relevance.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function candidate(
  overrides: Partial<RelevanceCandidate> & Pick<RelevanceCandidate, "id" | "similarity">
): RelevanceCandidate {
  return overrides;
}

function ids(ranked: readonly RankedCandidate[]): string[] {
  return ranked.map((r) => r.id);
}

// ---------------------------------------------------------------------------
// recencyFromAge
// ---------------------------------------------------------------------------

describe("recencyFromAge", () => {
  it("returns 1 for age = 0 (just created)", () => {
    expect(recencyFromAge(0)).toBe(1);
  });

  it("returns 0.5 at exactly one half-life", () => {
    expect(recencyFromAge(HALF_LIFE_MS)).toBeCloseTo(0.5, 10);
  });

  it("returns 0.25 at two half-lives", () => {
    expect(recencyFromAge(2 * HALF_LIFE_MS)).toBeCloseTo(0.25, 10);
  });

  it("approaches 0 for very old items", () => {
    const veryOld = recencyFromAge(1_000 * HALF_LIFE_MS);
    expect(veryOld).toBeGreaterThanOrEqual(0);
    expect(veryOld).toBeLessThan(1e-10);
  });

  it("is always in [0, 1]", () => {
    for (const ageMs of [0, 1000, HALF_LIFE_MS, 10 * HALF_LIFE_MS]) {
      const r = recencyFromAge(ageMs);
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThanOrEqual(1);
    }
  });

  it("handles a custom half-life", () => {
    const customHalfLife = 1000;
    expect(recencyFromAge(customHalfLife, customHalfLife)).toBeCloseTo(0.5, 10);
  });

  it("returns 0 for age > 0 when halfLifeMs = 0", () => {
    expect(recencyFromAge(1, 0)).toBe(0);
    expect(recencyFromAge(0, 0)).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// rankRelevance — core invariants
// ---------------------------------------------------------------------------

describe("rankRelevance — highly-similar-but-unreliable/stale ranks below reliable+fresh", () => {
  it("unreliable item (reliability=0.2) ranks below a slightly-less-similar but reliable item", () => {
    const highSimilarityUnreliable = candidate({
      id: "unreliable",
      similarity: 0.95,
      reliability: 0.2,    // very unreliable
      recencyScore: 1.0
    });
    const lowerSimilarityReliable = candidate({
      id: "reliable",
      similarity: 0.80,
      reliability: 1.0,    // fully reliable
      recencyScore: 1.0
    });

    const ranked = rankRelevance("goal", [highSimilarityUnreliable, lowerSimilarityReliable]);
    // reliable item should win despite lower similarity
    expect(ids(ranked)[0]).toBe("reliable");
    expect(ranked[0]!.relevance).toBeGreaterThan(ranked[1]!.relevance);
  });

  it("stale item (recencyScore=0.1) ranks below a slightly-less-similar but fresh item", () => {
    const staleSimilar = candidate({
      id: "stale",
      similarity: 0.95,
      reliability: 1.0,
      recencyScore: 0.1    // very stale
    });
    const freshLower = candidate({
      id: "fresh",
      similarity: 0.80,
      reliability: 1.0,
      recencyScore: 1.0    // fresh
    });

    const ranked = rankRelevance("goal", [staleSimilar, freshLower]);
    expect(ids(ranked)[0]).toBe("fresh");
    expect(ranked[0]!.relevance).toBeGreaterThan(ranked[1]!.relevance);
  });

  it("both-unreliable-AND-stale item ranks well below reliable+fresh even with higher similarity", () => {
    const degraded = candidate({
      id: "degraded",
      similarity: 0.98,
      reliability: 0.3,
      recencyScore: 0.2
    });
    const good = candidate({
      id: "good",
      similarity: 0.75,
      reliability: 0.9,
      recencyScore: 0.9
    });

    const ranked = rankRelevance("goal", [degraded, good]);
    expect(ids(ranked)[0]).toBe("good");
  });

  it("relevance score is different from raw similarity score (composition changes the ordering)", () => {
    const a = candidate({ id: "a", similarity: 0.9, reliability: 0.2, recencyScore: 1.0 });
    const b = candidate({ id: "b", similarity: 0.7, reliability: 1.0, recencyScore: 1.0 });

    const ranked = rankRelevance("goal", [a, b]);
    // By raw similarity a > b, but by relevance b should win
    expect(ranked[0]!.id).toBe("b");
    // Confirm raw similarity order was reversed
    expect(a.similarity).toBeGreaterThan(b.similarity);
    expect(ranked[0]!.relevance).toBeGreaterThan(ranked[1]!.relevance);
  });
});

describe("rankRelevance — information-value boost", () => {
  it("high information-value item is boosted above an equal-similarity zero-IV item", () => {
    const zeroIV = candidate({ id: "zero-iv", similarity: 0.80, reliability: 1.0, recencyScore: 1.0, informationValue: 0.0 });
    const highIV = candidate({ id: "high-iv", similarity: 0.80, reliability: 1.0, recencyScore: 1.0, informationValue: 1.0 });

    const ranked = rankRelevance("goal", [zeroIV, highIV]);
    expect(ids(ranked)[0]).toBe("high-iv");
    expect(ranked[0]!.relevance).toBeGreaterThan(ranked[1]!.relevance);
  });

  it("IV boost is proportional — medium IV item ranks between zero-IV and full-IV", () => {
    const zero = candidate({ id: "z", similarity: 0.7, reliability: 1.0, recencyScore: 1.0, informationValue: 0.0 });
    const mid = candidate({ id: "m", similarity: 0.7, reliability: 1.0, recencyScore: 1.0, informationValue: 0.5 });
    const full = candidate({ id: "f", similarity: 0.7, reliability: 1.0, recencyScore: 1.0, informationValue: 1.0 });

    const ranked = rankRelevance("goal", [zero, mid, full]);
    expect(ids(ranked)).toEqual(["f", "m", "z"]);
  });

  it("IV boost does not push relevance above 1.0", () => {
    const maxAll = candidate({
      id: "max",
      similarity: 1.0,
      reliability: 1.0,
      recencyScore: 1.0,
      informationValue: 1.0
    });
    const [result] = rankRelevance("goal", [maxAll]);
    expect(result!.relevance).toBeLessThanOrEqual(1.0);
  });

  it("default IV is 0 — items without IV field get no boost", () => {
    const noIV = candidate({ id: "no-iv", similarity: 0.7, reliability: 1.0, recencyScore: 1.0 });
    const [result] = rankRelevance("goal", [noIV]);
    // With default IV=0: boost = 1 + 0 * 0.5 = 1 → no boost
    expect(result!.signals.informationValueBoost).toBeCloseTo(1.0, 8);
  });
});

describe("rankRelevance — determinism and ordering", () => {
  it("returns an empty array when given no candidates", () => {
    expect(rankRelevance("goal", [])).toEqual([]);
  });

  it("is deterministic: identical inputs always produce identical outputs", () => {
    const candidates = [
      candidate({ id: "x", similarity: 0.6, reliability: 0.8, recencyScore: 0.7, informationValue: 0.3 }),
      candidate({ id: "y", similarity: 0.9, reliability: 0.3, recencyScore: 0.5 }),
      candidate({ id: "z", similarity: 0.5, reliability: 1.0, recencyScore: 1.0, informationValue: 1.0 })
    ];

    const r1 = rankRelevance("goal", candidates);
    const r2 = rankRelevance("goal", candidates);
    expect(r1).toEqual(r2);
  });

  it("tie-breaks by id lexicographically for full determinism", () => {
    // Two identical items differing only in id → same relevance, lexicographic tiebreak
    const alpha = candidate({ id: "alpha", similarity: 0.7, reliability: 1.0, recencyScore: 1.0 });
    const beta = candidate({ id: "beta", similarity: 0.7, reliability: 1.0, recencyScore: 1.0 });

    const ranked = rankRelevance("goal", [beta, alpha]);
    // "alpha" < "beta" lexicographically → alpha first on tie
    expect(ids(ranked)).toEqual(["alpha", "beta"]);
  });

  it("signals breakdown is self-consistent", () => {
    const c = candidate({ id: "c1", similarity: 0.8, reliability: 0.9, recencyScore: 0.7, informationValue: 0.5 });
    const [r] = rankRelevance("goal", [c]);
    // multiplicativeScore = simComp * relComp * recComp
    const expectedMult = r!.signals.similarityComponent * r!.signals.reliabilityComponent * r!.signals.recencyComponent;
    // Signals store toFixed(6)-rounded values, so re-multiplying the rounded
    // components introduces a small accumulated error — use precision 5 (±5e-6).
    expect(r!.signals.multiplicativeScore).toBeCloseTo(expectedMult, 5);
    // relevance = multiplicativeScore * ivBoost (clamped)
    const expectedRel = Math.min(1, expectedMult * r!.signals.informationValueBoost);
    expect(r!.relevance).toBeCloseTo(expectedRel, 4);
  });

  it("clamps out-of-range inputs safely (similarity > 1 treated as 1)", () => {
    const over = candidate({ id: "over", similarity: 2.0, reliability: 1.5 });
    const [r] = rankRelevance("goal", [over]);
    expect(r!.similarity).toBe(1);
    expect(r!.reliability).toBe(1);
    expect(r!.relevance).toBeLessThanOrEqual(1.0);
  });

  it("perfect item has relevance = 1", () => {
    const perfect = candidate({ id: "p", similarity: 1.0, reliability: 1.0, recencyScore: 1.0, informationValue: 0.0 });
    const [r] = rankRelevance("goal", [perfect]);
    expect(r!.relevance).toBe(1.0);
  });

  it("all-zero item has relevance = 0", () => {
    const zero = candidate({ id: "z", similarity: 0.0, reliability: 1.0, recencyScore: 1.0 });
    const [r] = rankRelevance("goal", [zero]);
    expect(r!.relevance).toBe(0.0);
  });

  it("label is preserved when provided, absent when not", () => {
    const withLabel = candidate({ id: "a", similarity: 0.5, label: "hello" });
    const noLabel = candidate({ id: "b", similarity: 0.5 });

    const ranked = rankRelevance("goal", [withLabel, noLabel]);
    const rA = ranked.find((r) => r.id === "a")!;
    const rB = ranked.find((r) => r.id === "b")!;

    expect(rA.label).toBe("hello");
    expect("label" in rB).toBe(false);
  });

  it("missing optional fields default to neutral values (not undefined)", () => {
    const minimal = candidate({ id: "min", similarity: 0.6 });
    const [r] = rankRelevance("goal", [minimal]);

    expect(r!.reliability).toBe(1.0);
    expect(r!.recencyScore).toBe(1.0);
    expect(r!.informationValue).toBe(0.0);
    expect(r!.tokenCost).toBe(1);
  });
});

describe("rankRelevance — custom weights", () => {
  it("reliabilityWeight=0 neutralises the reliability factor entirely", () => {
    // With reliabilityWeight=0, rel^0 = 1 regardless of reliability → ordering by sim
    const lowRel = candidate({ id: "low-rel", similarity: 0.9, reliability: 0.1, recencyScore: 1.0 });
    const highRel = candidate({ id: "high-rel", similarity: 0.6, reliability: 1.0, recencyScore: 1.0 });

    const ranked = rankRelevance("goal", [lowRel, highRel], { reliabilityWeight: 0 });
    // With rel neutralised, sim dominates → lowRel wins
    expect(ids(ranked)[0]).toBe("low-rel");
  });

  it("recencyWeight=2 (super-linear) penalises stale items harder", () => {
    const fresh = candidate({ id: "fresh", similarity: 0.6, reliability: 1.0, recencyScore: 1.0 });
    const stale = candidate({ id: "stale", similarity: 0.9, reliability: 1.0, recencyScore: 0.5 });

    const linearRanked = rankRelevance("goal", [fresh, stale], { recencyWeight: 1.0 });
    const superRanked = rankRelevance("goal", [fresh, stale], { recencyWeight: 2.0 });

    // The stale item's recencyComponent drops from 0.5^1=0.5 to 0.5^2=0.25 under super-linear
    const staleLinear = linearRanked.find((r) => r.id === "stale")!;
    const staleSuper = superRanked.find((r) => r.id === "stale")!;
    expect(staleSuper.relevance).toBeLessThan(staleLinear.relevance);
  });
});

// ---------------------------------------------------------------------------
// selectToInvest — core invariants
// ---------------------------------------------------------------------------

describe("selectToInvest — budget-respecting selection", () => {
  function makeRanked(id: string, relevance: number, tokenCost: number): RankedCandidate {
    return {
      id,
      similarity: relevance,
      reliability: 1.0,
      recencyScore: 1.0,
      informationValue: 0.0,
      tokenCost,
      relevance,
      signals: {
        similarityComponent: relevance,
        reliabilityComponent: 1.0,
        recencyComponent: 1.0,
        informationValueBoost: 1.0,
        multiplicativeScore: relevance
      }
    };
  }

  it("carries the protocol constant in the result", () => {
    const result = selectToInvest([], 100);
    expect(result.protocol).toBe(OMEGA_RELEVANCE_PROTOCOL);
  });

  it("returns empty selection for empty candidates list", () => {
    const result = selectToInvest([], 100);
    expect(result.selected).toEqual([]);
    expect(result.excluded).toEqual([]);
    expect(result.tokensUsed).toBe(0);
    expect(result.budgetSufficient).toBe(true);
  });

  it("returns empty selection when budget is 0 (fail-safe, not throw)", () => {
    const ranked = [makeRanked("a", 0.9, 10)];
    const result = selectToInvest(ranked, 0);
    expect(result.selected).toEqual([]);
    expect(result.excluded).toHaveLength(1);
  });

  it("selects highest-relevance items within budget — NOT just most-similar", () => {
    // These are already ranked by relevance (descending); we verify selectToInvest
    // follows that order and stops at the budget.
    const ranked = [
      makeRanked("best", 0.95, 30),
      makeRanked("second", 0.80, 30),
      makeRanked("third", 0.60, 30)
    ];
    const result = selectToInvest(ranked, 70); // budget fits 2 items

    expect(ids(result.selected)).toEqual(["best", "second"]);
    expect(ids(result.excluded)).toEqual(["third"]);
    expect(result.tokensUsed).toBe(60);
    expect(result.budgetSufficient).toBe(false);
  });

  it("respects the token budget exactly — does not overshoot", () => {
    const ranked = [makeRanked("a", 0.9, 50), makeRanked("b", 0.8, 50)];
    const result = selectToInvest(ranked, 50);

    expect(result.selected).toHaveLength(1);
    expect(result.tokensUsed).toBeLessThanOrEqual(50);
  });

  it("skips-and-continues: a large item does not block smaller high-relevance items that fit", () => {
    // Item 'big' is most relevant but too large; 'small-a' and 'small-b' fit.
    const ranked = [
      makeRanked("big", 0.95, 200),    // too large
      makeRanked("small-a", 0.80, 40), // fits
      makeRanked("small-b", 0.70, 40)  // fits
    ];
    const result = selectToInvest(ranked, 100);

    // 'big' is skipped but 'small-a' and 'small-b' are admitted
    expect(ids(result.selected)).toContain("small-a");
    expect(ids(result.selected)).toContain("small-b");
    expect(ids(result.excluded)).toContain("big");
    expect(result.tokensUsed).toBe(80);
  });

  it("budgetSufficient is true when all candidates fit", () => {
    const ranked = [makeRanked("a", 0.9, 10), makeRanked("b", 0.8, 10)];
    const result = selectToInvest(ranked, 1000);

    expect(result.budgetSufficient).toBe(true);
    expect(result.selected).toHaveLength(2);
    expect(result.excluded).toHaveLength(0);
  });

  it("tokensRemaining is budget minus tokensUsed", () => {
    const ranked = [makeRanked("a", 0.9, 30)];
    const result = selectToInvest(ranked, 100);

    expect(result.tokensRemaining).toBe(70);
  });

  it("is deterministic — same input always produces same output", () => {
    const ranked = [
      makeRanked("x", 0.9, 20),
      makeRanked("y", 0.7, 20),
      makeRanked("z", 0.5, 20)
    ];

    const r1 = selectToInvest(ranked, 50);
    const r2 = selectToInvest(ranked, 50);
    expect(r1).toEqual(r2);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: rankRelevance -> selectToInvest
// ---------------------------------------------------------------------------

describe("end-to-end: rank then invest", () => {
  it("invest picks highest-relevance items, not highest-similarity items", () => {
    // Item A: high similarity but unreliable + stale
    // Item B: medium similarity but reliable + fresh + informative
    // Item C: low similarity, reliable + fresh

    const candidates = [
      candidate({ id: "A", similarity: 0.95, reliability: 0.15, recencyScore: 0.1, informationValue: 0.0, tokenCost: 20 }),
      candidate({ id: "B", similarity: 0.70, reliability: 1.0,  recencyScore: 1.0,  informationValue: 0.8, tokenCost: 20 }),
      candidate({ id: "C", similarity: 0.40, reliability: 1.0,  recencyScore: 1.0,  informationValue: 0.0, tokenCost: 20 })
    ];

    const ranked = rankRelevance("current goal", candidates);
    // B should rank first despite lower raw similarity than A
    expect(ranked[0]!.id).toBe("B");

    const result = selectToInvest(ranked, 30); // budget for 1 item (cost 20 each)
    // The invested item is the most relevant — B, not the most similar A
    expect(result.selected[0]!.id).toBe("B");
    expect(result.tokensUsed).toBe(20);
  });

  it("full pipeline with all five items: rank + invest under constrained budget", () => {
    const candidates = [
      candidate({ id: "mem1",   similarity: 0.9,  reliability: 0.2,  recencyScore: 0.1,  informationValue: 0.0, tokenCost: 50 }),
      candidate({ id: "lesson", similarity: 0.75, reliability: 1.0,  recencyScore: 0.9,  informationValue: 0.9, tokenCost: 30 }),
      candidate({ id: "tool",   similarity: 0.65, reliability: 1.0,  recencyScore: 1.0,  informationValue: 0.5, tokenCost: 20 }),
      candidate({ id: "doc",    similarity: 0.55, reliability: 0.9,  recencyScore: 0.8,  informationValue: 0.2, tokenCost: 40 }),
      candidate({ id: "stale",  similarity: 0.85, reliability: 0.8,  recencyScore: 0.05, informationValue: 0.0, tokenCost: 30 })
    ];

    const ranked = rankRelevance("solve auth bug", candidates);
    const result = selectToInvest(ranked, 70);

    // The budget is 70; items fit greedily by relevance order.
    // Key invariants:
    //   - tokensUsed <= 70
    //   - selected items have higher relevance than excluded items (when budget is binding)
    expect(result.tokensUsed).toBeLessThanOrEqual(70);

    if (result.selected.length > 0 && result.excluded.length > 0) {
      const minSelected = Math.min(...result.selected.map((r) => r.relevance));
      const maxExcluded = Math.max(...result.excluded.map((r) => r.relevance));
      // All excluded items should have lower or equal relevance than the cheapest selected item
      // (greedy skip-and-continue may let a cheaper high-relevance item in over a larger one,
      //  but the skip-logic ensures we never admit a lower-relevance item when a higher one fit)
      // The minimum of selected >= max of excluded that could have fit (excluding oversized skips)
      const nonOversizedExcluded = result.excluded.filter((r) => r.tokenCost <= result.tokensRemaining + (result.tokensUsed - (result.selected[result.selected.length - 1]?.tokenCost ?? 0)));
      for (const exc of nonOversizedExcluded) {
        // Any excluded item that COULD have fit into the TOTAL budget individually
        // must have been blocked by overall budget exhaustion, not a lower-relevance order.
        // The simplest invariant: no excluded item that is small enough to fit alone has
        // higher relevance than ALL selected items.
        if (exc.tokenCost <= 70) {
          const higherThanAllSelected = result.selected.every((sel) => exc.relevance > sel.relevance);
          expect(higherThanAllSelected).toBe(false);
        }
      }
    }

    // mem1 and stale should never be the top pick (high sim but low reliability/recency)
    expect(ranked[0]!.id).not.toBe("mem1");
    expect(ranked[0]!.id).not.toBe("stale");
  });
});
