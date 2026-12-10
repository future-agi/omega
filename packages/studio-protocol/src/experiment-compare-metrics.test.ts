import { describe, expect, it } from "vitest";
import {
  assessStudioCompareNoise,
  STUDIO_COMPARE_MIN_NOISE_FLOOR,
  summarizeStudioCompareMetrics,
  type StudioCompareRow
} from "./experiment-compare.js";

function row(
  rowId: string,
  baseScore: number | null,
  candScore: number | null,
  extra?: {
    readonly baseCost?: number | null;
    readonly candCost?: number | null;
    readonly baseTokens?: number | null;
    readonly candTokens?: number | null;
    readonly baseMs?: number | null;
    readonly candMs?: number | null;
  }
): StudioCompareRow {
  return {
    rowId,
    direction: "unchanged",
    baseline: baseScore === null ? null : {
      runId: `base-${rowId}`,
      passed: baseScore >= 1,
      score: baseScore,
      costUsd: extra?.baseCost ?? null,
      totalTokens: extra?.baseTokens ?? null,
      durationMs: extra?.baseMs ?? null
    },
    candidate: candScore === null ? null : {
      runId: `cand-${rowId}`,
      passed: candScore >= 1,
      score: candScore,
      costUsd: extra?.candCost ?? null,
      totalTokens: extra?.candTokens ?? null,
      durationMs: extra?.candMs ?? null
    }
  };
}

describe("experiment compare metrics and noise assessment", () => {
  it("sums per-run cost, tokens, duration and computes deltas cleanly", () => {
    const metrics = summarizeStudioCompareMetrics([
      row("r1", 0, 1, { baseCost: 0.002, candCost: 0.0015, baseTokens: 300, candTokens: 250, baseMs: 420, candMs: 310 }),
      row("r2", 1, 1, { baseCost: 0.003, candCost: 0.0025, baseTokens: 500, candTokens: 450, baseMs: 680, candMs: 590 })
    ]);
    expect(metrics.baseline).toEqual({ costUsd: 0.005, totalTokens: 800, durationMs: 1100, pricedRuns: 2, totalRuns: 2 });
    expect(metrics.candidate).toEqual({ costUsd: 0.004, totalTokens: 700, durationMs: 900, pricedRuns: 2, totalRuns: 2 });
    expect(metrics.delta).toEqual({ costUsd: -0.001, totalTokens: -100, durationMs: -200 });
  });

  it("reports null cost/tokens/duration when unpriced or unreported", () => {
    const metrics = summarizeStudioCompareMetrics([
      row("r1", 1, 1, { baseCost: null, candCost: 0.001, baseTokens: null, candTokens: null, baseMs: 120, candMs: 100 })
    ]);
    expect(metrics.baseline.costUsd).toBeNull();
    expect(metrics.candidate.costUsd).toBe(0.001);
    expect(metrics.delta.costUsd).toBeNull();
    expect(metrics.delta.totalTokens).toBeNull();
    expect(metrics.delta.durationMs).toBe(-20);
  });

  it("marks consistent large score changes as outside noise and oscillating or tiny deltas as within noise", () => {
    const clear = assessStudioCompareNoise([row("r1", 0, 1), row("r2", 0, 1)]);
    expect(clear.withinNoise).toBe(false);
    expect(clear.scoreDelta).toBe(1);
    expect(clear.sampleSize).toBe(2);
    expect(clear.standardError).toBe(0);

    const tiny = assessStudioCompareNoise([
      row("r1", 0.80, 0.805),
      row("r2", 0.82, 0.825),
      row("r3", 0.78, 0.785)
    ]);
    expect(tiny.withinNoise).toBe(true);
    expect(tiny.noiseFloor).toBe(STUDIO_COMPARE_MIN_NOISE_FLOOR);

    const noisy = assessStudioCompareNoise([
      row("r1", 0.2, 0.7),
      row("r2", 0.8, 0.35),
      row("r3", 0.3, 0.65),
      row("r4", 0.7, 0.35)
    ]);
    expect(noisy.withinNoise).toBe(true);
    expect(noisy.standardError).not.toBeNull();
    expect(noisy.noiseFloor).toBeGreaterThan(STUDIO_COMPARE_MIN_NOISE_FLOOR);

    const empty = assessStudioCompareNoise([row("r1", 1, null)]);
    expect(empty.withinNoise).toBe(true);
    expect(empty.sampleSize).toBe(0);
    expect(empty.scoreDelta).toBeNull();
  });
});
