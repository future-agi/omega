/** buildReport refusals and the markdown renderers, against exact expected output. */
import { describe, expect, it } from "vitest";
import { LOCOMO_OFFICIAL_GRADER } from "./locomo-scorer.js";
import { buildReport, renderReportMarkdown, renderSuiteMarkdown, suiteToJson, type BuildReportInput } from "./report.js";

const base: BuildReportInput = {
  benchmarkId: "locomo",
  split: "conv-1",
  source: "unit",
  granularity: "turn",
  systemUnderTest: "sut",
  grader: LOCOMO_OFFICIAL_GRADER,
  denominator: { scored: 8, available: 10, exclusions: [{ reason: "dangling evidence", count: 2 }] },
  metrics: [{ name: "recall_all@5", value: 0.75, n: 8 }],
  startedAt: "2026-01-01T00:00:00Z",
  finishedAt: "2026-01-01T00:01:00Z"
};
const msg = (input: BuildReportInput) => {
  try {
    buildReport(input);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

describe("buildReport", () => {
  it("accepts a reconciled report and carries notes only when given", () => {
    expect(buildReport(base).notes).toBeUndefined();
    expect(buildReport({ ...base, notes: ["n"] }).notes).toEqual(["n"]);
  });
  it("refuses scored > available, and an unreconciled denominator", () => {
    expect(msg({ ...base, denominator: { scored: 11, available: 10, exclusions: [] } })).toMatch(/Denominator is impossible/);
    expect(msg({ ...base, denominator: { scored: 8, available: 10, exclusions: [{ reason: "x", count: 1 }] } })).toMatch(/10 available - 8 scored = 2, but the exclusion reasons account for 1/);
  });
  it("refuses a metric with no denominator and a metric that names a head-to-head difference", () => {
    expect(msg({ ...base, metrics: [{ name: "m", value: 1, n: 0 }] })).toMatch(/n=0/);
    for (const name of ["recall delta", "ours vs cognee", "Δ recall", "advantage@5", "recall:delta", "gain over baseline"]) {
      expect(msg({ ...base, metrics: [{ name, value: 0.1, n: 8 }] }), name).toMatch(/names a DIFFERENCE/);
    }
    expect(msg({ ...base, metrics: [{ name: "indelta recall", value: 0.1, n: 8 }] })).toBe("");
  });
  it("a by-type breakdown must partition its headline", () => {
    const rows = [{ type: "a", value: 1, n: 3 }, { type: "b", value: 0, n: 4 }];
    expect(msg({ ...base, metrics: [{ name: "m", value: 0.5, n: 8, byType: rows }] })).toMatch(/over 7 questions but the metric itself is over 8/);
    expect(msg({ ...base, metrics: [{ name: "m", value: 0.5, n: 7, byType: rows }] })).toBe("");
  });
  it("an llm judge without a model is refused (grader provenance)", () => {
    expect(msg({ ...base, grader: { kind: "llm-judge", name: "j", source: "s" } })).toMatch(/provenance is incomplete \(judgeModel, judgeTemperature, runs\)/);
  });
});

describe("markdown rendering", () => {
  const report = buildReport({
    ...base,
    metrics: [{ name: "recall@5", value: 0.75, n: 8, byType: [{ type: "single-hop", value: 1, n: 5 }, { type: "temporal", value: 0.3333, n: 3 }] }, { name: "broken", value: Number.NaN, n: 1 }],
    notes: ["be careful"]
  });
  const md = renderReportMarkdown(report);
  it("renders header, denominator with exclusion reasons, grader deviations, table and by-type table", () => {
    expect(md).toContain("### locomo / conv-1");
    expect(md).toContain("- scored: **8** of 10 available");
    expect(md).toContain("- excluded 2: dangling evidence");
    expect(md).toContain("- kind: **labelled-substitute**");
    expect(md).toContain("- DEVIATION: BERTScore is NOT ported");
    expect(md).toContain("| recall@5 | 0.7500 | 8 |");
    expect(md).toContain("| broken | n/a | 1 |");
    expect(md).toContain("| recall@5 | temporal | 0.3333 | 3 |");
    expect(md).toContain("> be careful");
  });
  it("llm judge details are printed; suite document has the no-combined-score statement and round-trips as JSON", () => {
    const judge = buildReport({ ...base, grader: { kind: "llm-judge", name: "j", source: "s", judgeModel: "m", judgeTemperature: 0, runs: 3 } });
    expect(renderReportMarkdown(judge)).toContain("- judge model: `m`, temperature 0, runs 3");
    const suite = { harnessVersion: "h1", runId: "r1", reports: [report] };
    const doc = renderSuiteMarkdown(suite);
    expect(doc.startsWith("## Memory evaluation run `r1` (harness h1)")).toBe(true);
    expect(doc).toContain("There is no combined score in this document");
    expect(JSON.parse(suiteToJson(suite)).reports[0].split).toBe("conv-1");
  });
});
