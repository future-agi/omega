/**
 * The subgroup rule: a by-type breakdown must PARTITION its headline.
 *
 * This is the guard for the failure that produced it. `LoCoMo recall_all@10 0.3608 -> 0.3700` was
 * published as a flat-to-up headline over n=1527 while, underneath, multi-hop went
 * `0.0432 -> 0.0396` (n=278) and single-hop went `0.4214 -> 0.4357` (n=840). The rows were in the
 * report; nothing required them to be all of the rows, so a partition with one group dropped read
 * exactly like a partition with none.
 *
 * `buildReport` cannot make a reader look at a subgroup. It can refuse to build a report whose
 * breakdown does not account for every question the headline averaged.
 */

import { describe, expect, it } from "vitest";

import { buildReport } from "./harness-os-memory-eval.js";
import type { BuildReportInput } from "./harness-os-memory-eval.js";

const BASE: Omit<BuildReportInput, "metrics"> = {
  benchmarkId: "locomo",
  split: "locomo10",
  source: "locomo10.json",
  granularity: "turn",
  systemUnderTest: "test",
  grader: {
    kind: "labelled-substitute",
    name: "locomo evidence labels",
    source: "packages/core/src/harness-os/memory-eval/dataset-locomo.ts"
  },
  denominator: { scored: 1527, available: 1527, exclusions: [] },
  startedAt: "2026-07-28T00:00:00.000Z",
  finishedAt: "2026-07-28T00:01:00.000Z"
};

describe("a by-type breakdown must partition its headline", () => {
  it("accepts a complete partition", () => {
    const report = buildReport({
      ...BASE,
      metrics: [
        {
          name: "recall_all@10",
          value: 0.37,
          n: 1527,
          byType: [
            { type: "multi-hop", value: 0.0396, n: 278 },
            { type: "single-hop", value: 0.4357, n: 840 },
            { type: "temporal", value: 0.5469, n: 320 },
            { type: "open-domain", value: 0.1461, n: 89 }
          ]
        }
      ]
    });
    expect(report.metrics[0]?.byType).toHaveLength(4);
  });

  it("REFUSES a breakdown with the losing subgroup dropped", () => {
    // The exact shape of the failure: remove multi-hop (the group that moved the wrong way) and the
    // remaining three still average to something plausible. n no longer reconciles, and that is the
    // only signal available without reading the numbers.
    expect(() =>
      buildReport({
        ...BASE,
        metrics: [
          {
            name: "recall_all@10",
            value: 0.37,
            n: 1527,
            byType: [
              { type: "single-hop", value: 0.4357, n: 840 },
              { type: "temporal", value: 0.5469, n: 320 },
              { type: "open-domain", value: 0.1461, n: 89 }
            ]
          }
        ]
      })
    ).toThrow(/does not PARTITION its headline/);
  });

  it("REFUSES a breakdown that double-counts", () => {
    expect(() =>
      buildReport({
        ...BASE,
        metrics: [
          {
            name: "recall_all@10",
            value: 0.37,
            n: 1527,
            byType: [
              { type: "multi-hop", value: 0.0396, n: 278 },
              { type: "multi-hop", value: 0.0396, n: 278 },
              { type: "single-hop", value: 0.4357, n: 840 },
              { type: "temporal", value: 0.5469, n: 320 },
              { type: "open-domain", value: 0.1461, n: 89 }
            ]
          }
        ]
      })
    ).toThrow(/does not PARTITION its headline/);
  });

  it("still allows a metric with NO breakdown, because absence is honest and a gap is not", () => {
    const report = buildReport({
      ...BASE,
      metrics: [{ name: "[control] seeded-shuffle recall_all@10", value: 0.0118, n: 1527 }]
    });
    expect(report.metrics[0]?.byType).toBeUndefined();
  });
});
