import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentTaskResult } from "../agent/contract.js";
import { buildFailureReport } from "./failure-patterns.js";
import { renderMarkdown, writeReport } from "./report.js";
import { scoreRun } from "./score.js";
import type { AttemptRecord, BenchRunResult } from "./types.js";

type Verdict = AgentTaskResult["verificationVerdict"];

function result(verdict: Verdict | string | undefined, over: Partial<AgentTaskResult> = {}): AgentTaskResult {
  return {
    taskId: "t",
    status: "completed",
    output: "o",
    turns: 4,
    toolCalls: 5,
    toolsUsed: ["shell", "read_file"],
    toolFailures: 0,
    artifacts: [],
    startedAtMs: 0,
    endedAtMs: 60_000,
    usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    ...(verdict !== undefined ? { verificationVerdict: verdict as Verdict } : {}),
    ...over
  };
}

function attempt(taskId: string, pass: boolean, verdict: Verdict | string | undefined, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    runId: "run-1",
    benchId: "hand",
    category: "coding",
    taskId,
    trialIndex: 0,
    profileId: "full",
    model: "m-1",
    goal: "g",
    result: result(verdict),
    score: pass ? { pass: true, grader: "g" } : { pass: false, grader: "g", reason: "wrong output" },
    ...over
  };
}

function run(attempts: AttemptRecord[]): BenchRunResult {
  return {
    runId: "run-1",
    config: { benchId: "hand", profileId: "full", model: "m-1", outDir: "/x", trials: 1 },
    startedAtMs: Date.UTC(2026, 0, 2, 3, 4, 5),
    endedAtMs: Date.UTC(2026, 0, 2, 3, 9, 5),
    attempts,
    skipped: []
  };
}

const mixed: AttemptRecord[] = [
  attempt("solved-verified", true, "verified"),
  attempt("solved-none", true, undefined),
  attempt("fa-1", false, "verified"),
  attempt("fa-2", false, "verified"),
  attempt("unsolved-refuted", false, "refuted"),
  attempt("unsolved-unverified", false, "unverified"),
  attempt("unsolved-none", false, undefined),
  // Never graded unsolved: an infra skip and a crashed grader stay out of the count and its denominator.
  attempt("skipped-verified", false, "verified", { infra: { skipped: true, reason: "no docker" } }),
  attempt("grader-crash-verified", false, "verified", { score: { pass: false, grader: "grader-error", reason: "grader threw" } })
];

describe("verifier false-accepts in the failure-pattern report", () => {
  it("counts graded-unsolved attempts whose own verifier said verified, with the unsolved denominator and the verdict split", () => {
    const report = buildFailureReport(mixed, () => []);
    expect(report.verifierFalseAccepts).toEqual({
      count: 2,
      unsolved: 5,
      byVerdict: { verified: 2, refuted: 1, unverified: 1, none: 1 }
    });
  });

  it("is value-free: counts under enum names only, never a task id or any text", () => {
    const report = buildFailureReport(mixed, () => []);
    const block = JSON.stringify(report.verifierFalseAccepts);
    for (const record of mixed) expect(block).not.toContain(record.taskId);
    expect(block).not.toContain("wrong output");
    expect(Object.keys(report.verifierFalseAccepts ?? {}).sort()).toEqual(["byVerdict", "count", "unsolved"]);
    expect(Object.keys(report.verifierFalseAccepts?.byVerdict ?? {}).sort()).toEqual(["none", "refuted", "unverified", "verified"]);
    for (const value of [report.verifierFalseAccepts?.count, report.verifierFalseAccepts?.unsolved, ...Object.values(report.verifierFalseAccepts?.byVerdict ?? {})]) {
      expect(Number.isInteger(value)).toBe(true);
    }
  });

  it("files a verdict outside the enum as none", () => {
    const report = buildFailureReport([attempt("odd", false, "abstained"), attempt("ok", false, "verified")], () => []);
    expect(report.verifierFalseAccepts).toEqual({ count: 1, unsolved: 2, byVerdict: { verified: 1, refuted: 0, unverified: 0, none: 1 } });
  });

  it("reports zero over zero when every attempt passed", () => {
    const report = buildFailureReport([attempt("a", true, "verified"), attempt("b", true, "refuted")], () => []);
    expect(report.verifierFalseAccepts).toEqual({ count: 0, unsolved: 0, byVerdict: { verified: 0, refuted: 0, unverified: 0, none: 0 } });
  });

  it("leaves the existing classification and totals unchanged by the verdict", () => {
    const withVerdicts = buildFailureReport(mixed, () => []);
    const withoutVerdicts = buildFailureReport(
      mixed.map((record) => ({ ...record, result: result(undefined) })),
      () => []
    );
    const { verifierFalseAccepts: _a, ...restWith } = withVerdicts;
    const { verifierFalseAccepts: _b, ...restWithout } = withoutVerdicts;
    expect(restWith).toEqual(restWithout);
    expect(withVerdicts).toMatchObject({ attempts: 8, passed: 2, failures: 6, excluded: 1 });
  });

  it("renders one false-accept line in the report's failure section", async () => {
    const r = run(mixed);
    const md = renderMarkdown(r, await scoreRun(r), buildFailureReport(r.attempts, () => []));
    expect(md).toContain(
      "Verifier false-accepts: 2 of 5 graded-unsolved attempt(s) had verdict `verified` (refuted 1, unverified 1, none 1)."
    );
    expect(md.split("\n").filter((line) => line.startsWith("Verifier false-accepts:"))).toHaveLength(1);
  });

  it("adds no line when the run has no failures", async () => {
    const r = run([attempt("a", true, "verified")]);
    const md = renderMarkdown(r, await scoreRun(r), buildFailureReport(r.attempts, () => []));
    expect(md).toContain("No failures — nothing to attribute.");
    expect(md).not.toContain("Verifier false-accepts");
  });

  it("persists the count in failure-patterns.json", async () => {
    const out = mkdtempSync(join(tmpdir(), "ah-false-accepts-"));
    try {
      const r = run(mixed);
      const failures = buildFailureReport(r.attempts, () => []);
      const written = writeReport(out, r, await scoreRun(r), failures);
      expect(JSON.parse(readFileSync(written.failurePatternsPath, "utf8")).verifierFalseAccepts).toEqual({
        count: 2,
        unsolved: 5,
        byVerdict: { verified: 2, refuted: 1, unverified: 1, none: 1 }
      });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
