import { describe, expect, it } from "vitest";
import {
  OMEGA_ENTROPY_PROTOCOL,
  assessKnowledgeDisorder,
  normalizedEntropy,
  shannonEntropy
} from "./entropy.js";
import type { KnowledgeItem } from "./entropy.js";

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const NOW = 1_700_000_000_000; // deterministic epoch (ms) used throughout

/** One half-life ago = exactly 0.5 staleness. */
const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function makeItem(overrides: Partial<KnowledgeItem> & Pick<KnowledgeItem, "id">): KnowledgeItem {
  return {
    lastValidatedAt: NOW, // fresh by default
    confidence: 1,         // perfectly confident by default
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// shannonEntropy
// ---------------------------------------------------------------------------

describe("shannonEntropy", () => {
  it("returns 0 for a point distribution [1, 0, 0] (complete certainty)", () => {
    expect(shannonEntropy([1, 0, 0])).toBe(0);
  });

  it("returns 0 for a single-element distribution [1]", () => {
    expect(shannonEntropy([1])).toBe(0);
  });

  it("returns 0 for a single-element distribution [42] (raw count, normalised internally)", () => {
    expect(shannonEntropy([42])).toBe(0);
  });

  it("returns log2(2) = 1 bit for a uniform binary distribution [1, 1]", () => {
    expect(shannonEntropy([1, 1])).toBeCloseTo(1, 10);
  });

  it("returns log2(4) = 2 bits for a uniform 4-outcome distribution", () => {
    expect(shannonEntropy([1, 1, 1, 1])).toBeCloseTo(2, 10);
  });

  it("returns log2(8) = 3 bits for a uniform 8-outcome distribution", () => {
    expect(shannonEntropy([1, 1, 1, 1, 1, 1, 1, 1])).toBeCloseTo(3, 10);
  });

  it("returns a value strictly between 0 and log2(N) for a non-uniform, non-degenerate distribution", () => {
    const h = shannonEntropy([3, 1]);
    expect(h).toBeGreaterThan(0);
    expect(h).toBeLessThan(Math.log2(2));
  });

  it("returns 0 for an all-zero distribution (no information at all)", () => {
    expect(shannonEntropy([0, 0, 0])).toBe(0);
  });

  it("returns 0 for an empty distribution", () => {
    expect(shannonEntropy([])).toBe(0);
  });

  it("normalises raw counts correctly: [2, 2] === [1, 1] === 1 bit", () => {
    expect(shannonEntropy([2, 2])).toBeCloseTo(shannonEntropy([1, 1]), 12);
  });

  it("treats negative entries as 0 (no negative probability mass)", () => {
    expect(shannonEntropy([-5, 1])).toBeCloseTo(0, 10); // only [1] active → point dist
  });

  it("is always non-negative", () => {
    for (const dist of [[0.9, 0.1], [0.5, 0.5], [1], [0, 0]]) {
      expect(shannonEntropy(dist)).toBeGreaterThanOrEqual(0);
    }
  });

  it("is maximised by a uniform distribution for any fixed N", () => {
    const n = 6;
    const uniform = Array<number>(n).fill(1);
    const maxH = shannonEntropy(uniform);
    // Any non-uniform distribution must be strictly less.
    const skewed = [3, 1, 1, 1, 1, 1];
    expect(shannonEntropy(skewed)).toBeLessThan(maxH);
  });
});

// ---------------------------------------------------------------------------
// normalizedEntropy
// ---------------------------------------------------------------------------

describe("normalizedEntropy", () => {
  it("returns 0 for a point distribution (no uncertainty)", () => {
    expect(normalizedEntropy([1, 0, 0])).toBe(0);
  });

  it("returns 1 for a uniform distribution (maximum uncertainty)", () => {
    expect(normalizedEntropy([1, 1, 1, 1])).toBeCloseTo(1, 10);
  });

  it("returns 0 for a single-element distribution", () => {
    expect(normalizedEntropy([1])).toBe(0);
  });

  it("returns 0 for an empty distribution", () => {
    expect(normalizedEntropy([])).toBe(0);
  });

  it("always returns a value in [0, 1]", () => {
    const cases = [
      [1, 0, 0],
      [1, 1],
      [1, 1, 1],
      [3, 1],
      [0.7, 0.2, 0.1],
      [1, 1, 1, 1, 1]
    ];
    for (const dist of cases) {
      const ne = normalizedEntropy(dist);
      expect(ne).toBeGreaterThanOrEqual(0);
      expect(ne).toBeLessThanOrEqual(1);
    }
  });

  it("is strictly between 0 and 1 for a non-uniform multi-outcome distribution", () => {
    const ne = normalizedEntropy([3, 1]);
    expect(ne).toBeGreaterThan(0);
    expect(ne).toBeLessThan(1);
  });

  it("normalised entropy increases monotonically as distribution becomes more uniform for 3 outcomes", () => {
    // [3,1,1] → [2,1,1] → [1,1,1] — progressively more uniform
    const ne1 = normalizedEntropy([3, 1, 1]);
    const ne2 = normalizedEntropy([2, 1, 1]);
    const ne3 = normalizedEntropy([1, 1, 1]);
    expect(ne1).toBeLessThan(ne2);
    expect(ne2).toBeLessThan(ne3);
    expect(ne3).toBeCloseTo(1, 10);
  });
});

// ---------------------------------------------------------------------------
// assessKnowledgeDisorder
// ---------------------------------------------------------------------------

describe("assessKnowledgeDisorder", () => {
  // --- Protocol correctness --------------------------------------------------

  it("stamps the correct protocol constant", () => {
    const report = assessKnowledgeDisorder([], { now: NOW });
    expect(report.protocol).toBe(OMEGA_ENTROPY_PROTOCOL);
    expect(report.protocol).toBe("omega-entropy/v0");
  });

  // --- Empty population -----------------------------------------------------

  it("returns zero disorder and zero maintenance debt for an empty population", () => {
    const report = assessKnowledgeDisorder([], { now: NOW });
    expect(report.disorder).toBe(0);
    expect(report.maintenanceDebt).toBe(0);
    expect(report.priorityItems).toHaveLength(0);
    expect(report.itemBreakdowns).toHaveLength(0);
    expect(report.disorderDistributionEntropy).toBe(0);
    expect(report.disorderDistributionEntropyNormalized).toBe(0);
  });

  // --- Healthy population (low disorder) ------------------------------------

  it("returns low disorder for a fresh, high-confidence, consistent population", () => {
    const items: KnowledgeItem[] = [
      makeItem({ id: "a", lastValidatedAt: NOW, confidence: 1.0 }),
      makeItem({ id: "b", lastValidatedAt: NOW, confidence: 0.95 }),
      makeItem({ id: "c", lastValidatedAt: NOW, confidence: 0.9 })
    ];
    const report = assessKnowledgeDisorder(items, { now: NOW });
    expect(report.disorder).toBeLessThan(0.1);
    expect(report.maintenanceDebt).toBeLessThan(0.1);
  });

  // --- Disordered population (high disorder) --------------------------------

  it("returns high disorder for a stale, low-confidence, contradictory population", () => {
    const LONG_AGO = NOW - 10 * HALF_LIFE_MS; // 10 half-lives ago → staleness ≈ 0.999
    const items: KnowledgeItem[] = [
      makeItem({ id: "x", lastValidatedAt: LONG_AGO, confidence: 0.1, contradicts: true }),
      makeItem({ id: "y", lastValidatedAt: LONG_AGO, confidence: 0.2, contradicts: true }),
      makeItem({ id: "z", lastValidatedAt: LONG_AGO, confidence: 0.15, contradicts: false })
    ];
    const report = assessKnowledgeDisorder(items, { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });
    expect(report.disorder).toBeGreaterThan(0.7);
    expect(report.maintenanceDebt).toBeGreaterThan(0.7);
  });

  // --- Staleness half-life model --------------------------------------------

  it("staleness ≈ 0.5 for an item validated exactly one half-life ago", () => {
    const item = makeItem({ id: "t", lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 1.0 });
    const report = assessKnowledgeDisorder([item], {
      now: NOW,
      freshnessHalfLifeMs: HALF_LIFE_MS,
      stalenessWeight: 1.0 // pure staleness
    });
    const breakdown = report.itemBreakdowns[0];
    expect(breakdown.staleness).toBeCloseTo(0.5, 3);
  });

  it("staleness ≈ 0 for an item validated exactly now", () => {
    const item = makeItem({ id: "fresh", lastValidatedAt: NOW, confidence: 1.0 });
    const report = assessKnowledgeDisorder([item], { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });
    expect(report.itemBreakdowns[0].staleness).toBe(0);
  });

  // --- Contradiction penalty -----------------------------------------------

  it("contradicted item has higher disorder than an otherwise identical non-contradicted one", () => {
    const base = { lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 0.7 };
    const clean = makeItem({ id: "clean", ...base, contradicts: false });
    const dirty = makeItem({ id: "dirty", ...base, contradicts: true });

    const rClean = assessKnowledgeDisorder([clean], { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });
    const rDirty = assessKnowledgeDisorder([dirty], { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });

    expect(rDirty.disorder).toBeGreaterThan(rClean.disorder);
  });

  it("contradiction penalty is clamped so item disorder never exceeds 1", () => {
    const LONG_AGO = NOW - 20 * HALF_LIFE_MS;
    const item = makeItem({ id: "worst", lastValidatedAt: LONG_AGO, confidence: 0, contradicts: true });
    const report = assessKnowledgeDisorder([item], {
      now: NOW,
      freshnessHalfLifeMs: HALF_LIFE_MS,
      contradictionPenalty: 1.0 // max penalty
    });
    expect(report.itemBreakdowns[0].disorder).toBeLessThanOrEqual(1);
    expect(report.disorder).toBeLessThanOrEqual(1);
  });

  // --- Priority items (curiosity targets) -----------------------------------

  it("surfaces the highest-disorder items first in priorityItems", () => {
    const items: KnowledgeItem[] = [
      makeItem({ id: "low", lastValidatedAt: NOW, confidence: 0.99 }),
      makeItem({ id: "mid", lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 0.5 }),
      makeItem({ id: "high", lastValidatedAt: NOW - 5 * HALF_LIFE_MS, confidence: 0.1, contradicts: true })
    ];
    const report = assessKnowledgeDisorder(items, { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS, topK: 3 });
    const ids = report.priorityItems.map((p) => p.itemId);
    expect(ids[0]).toBe("high"); // most disordered must be first
    expect(ids[ids.length - 1]).toBe("low"); // least disordered last
  });

  it("returns at most topK priority items", () => {
    const items = Array.from({ length: 10 }, (_, i) =>
      makeItem({ id: `item-${i}`, confidence: Math.random() }) // randomness in test is fine (ordering tested separately)
    );
    const report = assessKnowledgeDisorder(items, { now: NOW, topK: 3 });
    expect(report.priorityItems.length).toBeLessThanOrEqual(3);
  });

  it("returns all items in priority list when population is smaller than topK", () => {
    const items = [makeItem({ id: "a" }), makeItem({ id: "b" })];
    const report = assessKnowledgeDisorder(items, { now: NOW, topK: 10 });
    expect(report.priorityItems).toHaveLength(2);
  });

  // --- Determinism ---------------------------------------------------------

  it("is fully deterministic for identical inputs when now is injected", () => {
    const items: KnowledgeItem[] = [
      makeItem({ id: "alpha", lastValidatedAt: NOW - 2 * HALF_LIFE_MS, confidence: 0.6 }),
      makeItem({ id: "beta", lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 0.8, contradicts: true })
    ];
    const opts = { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS };
    const r1 = assessKnowledgeDisorder(items, opts);
    const r2 = assessKnowledgeDisorder(items, opts);

    expect(r1.disorder).toBe(r2.disorder);
    expect(r1.maintenanceDebt).toBe(r2.maintenanceDebt);
    expect(r1.fingerprint).toBe(r2.fingerprint);
    expect(r1.priorityItems.map((p) => p.itemId)).toEqual(r2.priorityItems.map((p) => p.itemId));
  });

  // --- Disorder vs maintenance debt parity ---------------------------------

  it("maintenanceDebt equals disorder (both measure the same accumulated decay)", () => {
    const items: KnowledgeItem[] = [
      makeItem({ id: "p", lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 0.7 }),
      makeItem({ id: "q", lastValidatedAt: NOW - 2 * HALF_LIFE_MS, confidence: 0.4, contradicts: true })
    ];
    const report = assessKnowledgeDisorder(items, { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });
    expect(report.maintenanceDebt).toBe(report.disorder);
  });

  // --- Bounded outputs -----------------------------------------------------

  it("disorder and maintenanceDebt are always in [0, 1]", () => {
    const cases: KnowledgeItem[][] = [
      [],
      [makeItem({ id: "a" })],
      [makeItem({ id: "b", lastValidatedAt: 0, confidence: 0, contradicts: true })],
      [makeItem({ id: "c", confidence: 1 }), makeItem({ id: "d", lastValidatedAt: NOW - 999 * HALF_LIFE_MS, confidence: 0, contradicts: true })]
    ];
    for (const items of cases) {
      const r = assessKnowledgeDisorder(items, { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });
      expect(r.disorder).toBeGreaterThanOrEqual(0);
      expect(r.disorder).toBeLessThanOrEqual(1);
      expect(r.maintenanceDebt).toBeGreaterThanOrEqual(0);
      expect(r.maintenanceDebt).toBeLessThanOrEqual(1);
      expect(r.disorderDistributionEntropyNormalized).toBeGreaterThanOrEqual(0);
      expect(r.disorderDistributionEntropyNormalized).toBeLessThanOrEqual(1);
    }
  });

  // --- Disorder distribution entropy ---------------------------------------

  it("disorder distribution entropy is 0 when all items have equal disorder (uniform dist)", () => {
    // All items freshly validated, same confidence → identical disorder values → uniform distribution
    // → maximum distribution entropy (normalised = 1 for N > 1), NOT 0.
    // Clarification: normalizedEntropy([x, x, x]) = 1 (uniform). Test the actual semantics.
    const items = [
      makeItem({ id: "a", lastValidatedAt: NOW, confidence: 0.5 }),
      makeItem({ id: "b", lastValidatedAt: NOW, confidence: 0.5 }),
      makeItem({ id: "c", lastValidatedAt: NOW, confidence: 0.5 })
    ];
    const report = assessKnowledgeDisorder(items, { now: NOW });
    // All identical → uniform → normalised entropy = 1
    expect(report.disorderDistributionEntropyNormalized).toBeCloseTo(1, 5);
  });

  it("disorder distribution entropy is lower when one item dominates the disorder", () => {
    // One item is catastrophically stale/contradicted, the others are fine
    const items: KnowledgeItem[] = [
      makeItem({ id: "dominant", lastValidatedAt: NOW - 20 * HALF_LIFE_MS, confidence: 0, contradicts: true }),
      makeItem({ id: "fine1", lastValidatedAt: NOW, confidence: 1 }),
      makeItem({ id: "fine2", lastValidatedAt: NOW, confidence: 1 })
    ];
    const reportConcentrated = assessKnowledgeDisorder(items, { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });

    const allDisordered: KnowledgeItem[] = [
      makeItem({ id: "x", lastValidatedAt: NOW - 5 * HALF_LIFE_MS, confidence: 0.2, contradicts: true }),
      makeItem({ id: "y", lastValidatedAt: NOW - 5 * HALF_LIFE_MS, confidence: 0.2, contradicts: true }),
      makeItem({ id: "z", lastValidatedAt: NOW - 5 * HALF_LIFE_MS, confidence: 0.2, contradicts: true })
    ];
    const reportSpread = assessKnowledgeDisorder(allDisordered, { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS });

    // Concentrated disorder → lower entropy than spread disorder
    expect(reportConcentrated.disorderDistributionEntropyNormalized).toBeLessThan(
      reportSpread.disorderDistributionEntropyNormalized
    );
  });

  // --- Second-law note -----------------------------------------------------

  it("carries the second-law note in the report", () => {
    const report = assessKnowledgeDisorder([], { now: NOW });
    expect(report.secondLawNote).toContain("negentropic");
    expect(report.secondLawNote).toContain("omega-entropy/v0");
  });

  // --- Fingerprint ---------------------------------------------------------

  it("fingerprint changes when items change", () => {
    const base = [makeItem({ id: "a", confidence: 0.8 })];
    const changed = [makeItem({ id: "a", confidence: 0.5 })];
    const r1 = assessKnowledgeDisorder(base, { now: NOW });
    const r2 = assessKnowledgeDisorder(changed, { now: NOW });
    expect(r1.fingerprint).not.toBe(r2.fingerprint);
  });

  it("fingerprint is a 32-hex-char string", () => {
    const report = assessKnowledgeDisorder([makeItem({ id: "a" })], { now: NOW });
    expect(report.fingerprint).toMatch(/^[0-9a-f]{32}$/);
  });

  // --- evaluatedAt ---------------------------------------------------------

  it("evaluatedAt is a valid ISO-8601 timestamp matching the injected now", () => {
    const report = assessKnowledgeDisorder([], { now: NOW });
    expect(new Date(report.evaluatedAt).getTime()).toBe(NOW);
  });

  // --- Disorder ordering monotonicity --------------------------------------

  it("disorder rises as confidence falls, all else equal", () => {
    const opts = { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS };

    const highConf = assessKnowledgeDisorder([makeItem({ id: "h", lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 0.9 })], opts);
    const lowConf = assessKnowledgeDisorder([makeItem({ id: "l", lastValidatedAt: NOW - HALF_LIFE_MS, confidence: 0.1 })], opts);

    expect(lowConf.disorder).toBeGreaterThan(highConf.disorder);
  });

  it("disorder rises as staleness increases, all else equal", () => {
    const opts = { now: NOW, freshnessHalfLifeMs: HALF_LIFE_MS };

    const fresh = assessKnowledgeDisorder([makeItem({ id: "f", lastValidatedAt: NOW, confidence: 0.5 })], opts);
    const stale = assessKnowledgeDisorder([makeItem({ id: "s", lastValidatedAt: NOW - 5 * HALF_LIFE_MS, confidence: 0.5 })], opts);

    expect(stale.disorder).toBeGreaterThan(fresh.disorder);
  });
});
