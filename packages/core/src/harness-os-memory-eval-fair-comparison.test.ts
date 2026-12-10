/**
 * The equal-budget law, tested against the table it was written to make impossible.
 *
 * Commit `5444748c` published "beats both cognee retrievers on every metric and every subgroup,
 * n=1527". Our column was an argmax over FIVE configurations swept on those same 1527 questions;
 * cognee's was ONE untuned default per column. At equal draws the headline inverted. Retracted at
 * `97a9e335`.
 *
 * Every test below is one of the steps that produced that table, refused.
 */

import { describe, expect, it } from "vitest";

import { renderFairComparisonMarkdown } from "./harness-os-memory-eval.js";
import { buildFairComparison } from "./harness-os-memory-eval.js";
import type { ConfigurationDraw, ScoredQuestion } from "./harness-os-memory-eval.js";
import { binarise, exactMcNemar, formatMcNemar } from "./harness-os-memory-eval.js";
import { buildReport } from "./harness-os-memory-eval.js";
import type { BuildReportInput } from "./harness-os-memory-eval.js";

/** 10 conversations x 12 questions, the LoCoMo shape in miniature. */
function questions(count = 120): readonly { readonly questionId: string; readonly groupId: string; readonly questionType: string }[] {
  return Array.from({ length: count }, (_unused, index) => ({
    questionId: `q${index}`,
    groupId: `conv-${index % 10}`,
    questionType: index % 3 === 0 ? "multi-hop" : "single-hop"
  }));
}

function draw(configurationId: string, score: (index: number) => number, count = 120): ConfigurationDraw {
  return {
    configurationId,
    results: questions(count).map((question, index): ScoredQuestion => ({ ...question, score: score(index) }))
  };
}

describe("the exact paired test", () => {
  it("renders `+0.0072 on n=278` as the 7/7 tie it was", () => {
    // The published multi-hop row. 278 questions, we win 2 more of them, and the two systems
    // disagree on 14: 7 each way. An exact tie.
    const outcomes = Array.from({ length: 278 }, (_unused, index) => {
      if (index < 7) return { unitId: `m${index}`, a: 1, b: 0 };
      if (index < 14) return { unitId: `m${index}`, a: 0, b: 1 };
      return { unitId: `m${index}`, a: index % 2, b: index % 2 };
    });
    const result = exactMcNemar(outcomes);
    expect(result.onlyA).toBe(7);
    expect(result.onlyB).toBe(7);
    expect(result.discordant).toBe(14);
    expect(result.difference).toBe(0);
    expect(result.pValue).toBe(1);
    expect(result.favours).toBe("tie");
    expect(formatMcNemar(result)).toContain("7/7 discordant of 14");
    expect(formatMcNemar(result)).toContain("exact p=1.0000");
  });

  it("matches the textbook exact sign-test values", () => {
    // p = 2 * P(X <= min(b,c)), X ~ Bin(b+c, 0.5), clamped at 1.
    const p = (b: number, c: number): number =>
      exactMcNemar([
        ...Array.from({ length: b }, (_u, i) => ({ unitId: `b${i}`, a: 1, b: 0 })),
        ...Array.from({ length: c }, (_u, i) => ({ unitId: `c${i}`, a: 0, b: 1 }))
      ]).pValue;
    expect(p(0, 0)).toBe(1); // never disagreed: exact says 1, chi-square is undefined
    expect(p(1, 0)).toBeCloseTo(1, 12);
    expect(p(2, 0)).toBeCloseTo(0.5, 12);
    expect(p(10, 0)).toBeCloseTo(2 / 1024, 12);
    expect(p(8, 1)).toBeCloseTo(2 * (1 + 9) / 512, 12);
    expect(p(6, 6)).toBeCloseTo(1, 12);
  });

  it("stays exact where the chi-square approximation is not usable, and at n=1527", () => {
    const big = exactMcNemar([
      ...Array.from({ length: 100 }, (_u, i) => ({ unitId: `b${i}`, a: 1, b: 0 })),
      ...Array.from({ length: 58 }, (_u, i) => ({ unitId: `c${i}`, a: 0, b: 1 })),
      ...Array.from({ length: 1369 }, (_u, i) => ({ unitId: `t${i}`, a: 1, b: 1 }))
    ]);
    expect(big.n).toBe(1527);
    expect(big.discordant).toBe(158);
    expect(big.pValue).toBeGreaterThan(0);
    expect(big.pValue).toBeLessThan(0.002);
    // The difference IS the discordant counts over n. This identity is why the counts are reported.
    expect(big.difference).toBeCloseTo((100 - 58) / 1527, 12);
  });

  it("REFUSES a continuous grader, and takes a declared threshold instead", () => {
    expect(() => exactMcNemar([{ unitId: "q1", a: 0.5, b: 1 }])).toThrow(/not 0 or 1/);
    const rule = {
      graderName: "LoCoMo token-F1 (official port)",
      threshold: 0.5,
      declaredAPriori: "fixed before any arm was scored; not swept"
    };
    expect(binarise(0.5, rule)).toBe(1);
    expect(binarise(0.4999, rule)).toBe(0);
  });

  it("REFUSES a duplicated question and an unpaired set", () => {
    expect(() =>
      exactMcNemar([
        { unitId: "q1", a: 1, b: 0 },
        { unitId: "q1", a: 1, b: 0 }
      ])
    ).toThrow(/appears twice/);
  });
});

describe("the equal-budget law", () => {
  const fiveDraws: readonly ConfigurationDraw[] = [
    draw("emb-40", (i) => (i % 5 === 0 ? 1 : 0)),
    draw("emb-60", (i) => (i % 4 === 0 ? 1 : 0)),
    draw("emb-90", (i) => (i % 3 === 0 ? 1 : 0)),
    draw("emb-120", (i) => (i % 3 === 0 || i % 7 === 0 ? 1 : 0)),
    draw("emb-160", (i) => (i % 6 === 0 ? 1 : 0))
  ];
  const oneDraw: readonly ConfigurationDraw[] = [draw("cognee-CHUNKS", (i) => (i % 3 === 0 ? 1 : 0))];

  it("REFUSES five draws against one — the exact shape of the retracted table", () => {
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: fiveDraws },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: oneDraw }
      })
    ).toThrow(/Unequal configuration budget/);
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: fiveDraws },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: oneDraw }
      })
    ).toThrow(/\+0\.0517 ours/);
  });

  it("admits unequal draws ONLY through a waiver that names who it flatters", () => {
    const waived = buildFairComparison({
      metricName: "recall_all@10",
      ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: fiveDraws },
      theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: oneDraw },
      budgetWaiver: {
        reason: "cognee's remaining retrievers cost one LLM completion per ingested chunk to add.",
        declaredBy: "fair-protocol lane, 2026-07-29",
        flatters: "omega — an argmax over 5 draws beats an argmax over 1 before retrieval is involved"
      }
    });
    expect(waived.ours.draws).toBe(5);
    expect(waived.theirs.draws).toBe(1);
    const rendered = renderFairComparisonMarkdown(waived);
    expect(rendered).toContain("BUDGET WAIVER — the draws are NOT equal");
    expect(rendered).toContain("Flatters: omega");
  });

  it("REFUSES a waiver that does not say who benefits", () => {
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: fiveDraws },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: oneDraw },
        budgetWaiver: { reason: "cost", declaredBy: "someone", flatters: "  " }
      })
    ).toThrow(/does not say who benefits/);
  });

  it("REFUSES a side that will not say where its configuration pool came from", () => {
    // Equal COUNTS are not equal OPPORTUNITY. This lane's own first equal-budget table drew 2 v 2
    // and was still asymmetric: our 2 came off a five-point grid we can re-run at will, cognee's 2
    // were the only arms anybody had recorded rankings for. The draw count cannot see that.
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "", draws: [fiveDraws[0] as ConfigurationDraw] },
        theirs: { side: "cognee", pool: "cognee 1.4.0 CHUNKS", draws: oneDraw }
      })
    ).toThrow(/does not say where its configuration pool came from/);
  });

  it("prints both pools above the numbers", () => {
    const comparison = buildFairComparison({
      metricName: "recall_all@10",
      ours: { side: "omega", pool: "five-point weight grid, re-runnable", draws: [fiveDraws[0] as ConfigurationDraw, fiveDraws[1] as ConfigurationDraw] },
      theirs: {
        side: "cognee",
        pool: "the two chunk-returning search types; EXCLUDES four completion retrievers",
        draws: [oneDraw[0] as ConfigurationDraw, draw("cognee-LEXICAL", (i) => (i % 4 === 0 ? 1 : 0))]
      }
    });
    const rendered = renderFairComparisonMarkdown(comparison);
    expect(rendered).toContain("five-point weight grid, re-runnable");
    expect(rendered).toContain("EXCLUDES four completion retrievers");
  });

  it("REFUSES a side that drew nothing, and a configuration counted twice", () => {
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [] },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: oneDraw }
      })
    ).toThrow(/drew zero configurations/);
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [fiveDraws[0] as ConfigurationDraw, fiveDraws[0] as ConfigurationDraw] },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [oneDraw[0] as ConfigurationDraw, draw("cognee-LEXICAL", (i) => (i % 4 === 0 ? 1 : 0))] }
      })
    ).toThrow(/twice/);
  });
});

describe("leave-one-conversation-out selection", () => {
  it("measures the optimism a fitted argmax buys, and reports both numbers", () => {
    // One configuration is a LUCKY SPECIALIST: it wins on conv-0 only, by getting every conv-0
    // question right and nothing else. The in-sample argmax may pick it; LOCO, which chooses on the
    // other nine conversations, cannot — that gap is the optimism.
    const lucky = draw("lucky-conv0", (i) => (i % 10 === 0 ? 1 : 0));
    const steady = draw("steady", (i) => (i % 10 < 1 || i % 10 === 5 ? 1 : 0));
    const comparison = buildFairComparison({
      metricName: "recall_all@10",
      ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [lucky, steady] },
      theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [draw("chunks", (i) => (i % 10 === 3 ? 1 : 0)), draw("lexical", (i) => (i % 10 === 4 ? 1 : 0))] }
    });
    expect(comparison.groups).toBe(10);
    expect(comparison.ours.folds).toHaveLength(10);
    expect(comparison.ours.inSampleConfigurationId).toBe("steady");
    // Both numbers exist, and the optimism is stated rather than left to be re-derived.
    expect(comparison.ours.inSampleMean).toBeCloseTo(0.2, 12);
    expect(comparison.optimism).toBeCloseTo(comparison.inSample.difference - comparison.heldOut.difference, 12);
    const rendered = renderFairComparisonMarkdown(comparison);
    expect(rendered).toContain("in-sample (FITTED — not reportable alone)");
    expect(rendered).toContain("held-out (leave-one-conversation-out)");
    expect(rendered).toContain("optimism");
  });

  it("reports optimism 0.0000 when the sweep is flat — a result, not an absence", () => {
    // Two configurations that score identically: LOCO picks the same one in every fold and the
    // held-out number equals the in-sample one. That is exactly what the corrected LoCoMo table
    // measured, and it is publishable BECAUSE it was measured.
    const a = draw("a", (i) => (i % 3 === 0 ? 1 : 0));
    const b = draw("b", (i) => (i % 3 === 0 ? 1 : 0));
    const comparison = buildFairComparison({
      metricName: "recall_all@10",
      ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [a, b] },
      theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [draw("c", (i) => (i % 4 === 0 ? 1 : 0)), draw("d", (i) => (i % 4 === 0 ? 1 : 0))] }
    });
    expect(comparison.optimism).toBe(0);
    expect(comparison.ours.distinctSelections).toBe(1);
    expect(comparison.ours.optimism).toBe(0);
  });

  it("folds on CONVERSATIONS, so a conversation cannot select the arm it is scored by", () => {
    const comparison = buildFairComparison({
      metricName: "recall_all@10",
      ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [draw("x", (i) => (i % 2 === 0 ? 1 : 0)), draw("y", (i) => (i % 5 === 0 ? 1 : 0))] },
      theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [draw("p", (i) => (i % 3 === 0 ? 1 : 0)), draw("q", (i) => (i % 7 === 0 ? 1 : 0))] }
    });
    expect(comparison.ours.folds.map((fold) => fold.heldOutGroupId)).toEqual([
      "conv-0", "conv-1", "conv-2", "conv-3", "conv-4", "conv-5", "conv-6", "conv-7", "conv-8", "conv-9"
    ]);
    expect(comparison.ours.folds.every((fold) => fold.questionsInFold === 12)).toBe(true);
  });

  it("REFUSES a single group, because there is then nothing to hold out", () => {
    const one = (id: string): ConfigurationDraw => ({
      configurationId: id,
      results: [
        { questionId: "q1", groupId: "conv-0", score: 1 },
        { questionId: "q2", groupId: "conv-0", score: 0 }
      ]
    });
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [one("a"), one("b")] },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [one("c"), one("d")] }
      })
    ).toThrow(/needs at least 2 groups/);
  });

  it("REFUSES configurations scored on different question sets", () => {
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [draw("a", () => 1), draw("b", () => 1, 108)] },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [draw("c", () => 0), draw("d", () => 0)] }
      })
    ).toThrow(/must be scored on the SAME questions/);
  });
});

describe("every headline difference carries its subgroups and its paired test", () => {
  it("breaks the held-out difference down by type, each with its own discordant counts", () => {
    const comparison = buildFairComparison({
      metricName: "recall_all@10",
      ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [draw("a", (i) => (i % 3 === 0 ? 1 : 0)), draw("b", (i) => (i % 3 === 0 ? 1 : 0))] },
      theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [draw("c", (i) => (i % 4 === 0 ? 1 : 0)), draw("d", (i) => (i % 4 === 0 ? 1 : 0))] }
    });
    expect(comparison.bySubgroup.map((row) => row.questionType)).toEqual(["multi-hop", "single-hop"]);
    expect(comparison.bySubgroup.reduce((sum, row) => sum + row.n, 0)).toBe(comparison.n);
    for (const row of comparison.bySubgroup) {
      expect(row.paired.n).toBe(row.n);
      expect(row.difference).toBeCloseTo((row.paired.onlyA - row.paired.onlyB) / row.n, 12);
    }
    const rendered = renderFairComparisonMarkdown(comparison);
    expect(rendered).toContain("discordant");
    expect(rendered).toContain("exact p=");
  });

  it("REFUSES a partially labelled question set", () => {
    const partial = (id: string): ConfigurationDraw => ({
      configurationId: id,
      results: questions(20).map((question, index) => ({
        questionId: question.questionId,
        groupId: question.groupId,
        score: index % 2,
        ...(index < 10 ? { questionType: question.questionType } : {})
      }))
    });
    expect(() =>
      buildFairComparison({
        metricName: "recall_all@10",
        ours: { side: "omega", pool: "embedding-weight grid {40,60,90,120,160}, re-runnable at will", draws: [partial("a"), partial("b")] },
        theirs: { side: "cognee", pool: "cognee 1.4.0 chunk-returning search types with recorded rankings", draws: [partial("c"), partial("d")] }
      })
    ).toThrow(/A partial breakdown/);
  });
});

describe("a BenchmarkReport describes ONE system", () => {
  const BASE: Omit<BuildReportInput, "metrics"> = {
    benchmarkId: "locomo",
    split: "locomo10",
    source: "locomo10.json",
    granularity: "turn",
    systemUnderTest: "omega hybrid graph=on",
    grader: {
      kind: "labelled-substitute",
      name: "locomo evidence labels",
      source: "packages/core/src/harness-os/memory-eval/dataset-locomo.ts"
    },
    denominator: { scored: 1527, available: 1527, exclusions: [] },
    startedAt: "2026-07-29T00:00:00.000Z",
    finishedAt: "2026-07-29T00:01:00.000Z"
  };

  it("REFUSES a metric row that is a difference between two systems", () => {
    for (const name of [
      "Δrecall_all@10",
      "recall_all@10 delta",
      "recall_all@10 ours vs cognee",
      "recall_all@10 advantage",
      "recall_all@10 gain over cognee"
    ]) {
      expect(() => buildReport({ ...BASE, metrics: [{ name, value: 0.0517, n: 1527 }] })).toThrow(
        /names a DIFFERENCE between two systems/
      );
    }
  });

  it("still accepts an ordinary single-system row", () => {
    const report = buildReport({ ...BASE, metrics: [{ name: "recall_all@10", value: 0.5986, n: 1527 }] });
    expect(report.metrics[0]?.value).toBeCloseTo(0.5986, 12);
  });
});
