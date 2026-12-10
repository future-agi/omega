import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentTaskResult } from "../agent/contract.js";
import { buildFailureReport } from "./failure-patterns.js";
import { renderMarkdown, writeReport } from "./report.js";
import { scoreRun } from "./score.js";
import type { AttemptRecord, BenchRunResult } from "./types.js";

function result(over: Partial<AgentTaskResult> = {}): AgentTaskResult {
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
    ...over
  };
}

function attempt(taskId: string, trialIndex: number, pass: boolean, over: Partial<AttemptRecord> = {}): AttemptRecord {
  return {
    runId: "run-1",
    benchId: "hand",
    category: "coding",
    taskId,
    trialIndex,
    profileId: "full",
    model: "m-1",
    goal: "g",
    result: result(),
    score: pass ? { pass: true, grader: "g" } : { pass: false, grader: "g", reason: "wrong output" },
    ...over
  };
}

function run(attempts: AttemptRecord[], skipped: BenchRunResult["skipped"] = []): BenchRunResult {
  return {
    runId: "run-1",
    config: { benchId: "hand", profileId: "full", model: "m-1", outDir: "/x", trials: 3 },
    startedAtMs: Date.UTC(2026, 0, 2, 3, 4, 5),
    endedAtMs: Date.UTC(2026, 0, 2, 3, 9, 5),
    attempts,
    skipped
  };
}

async function render(r: BenchRunResult): Promise<{ md: string; scored: Awaited<ReturnType<typeof scoreRun>> }> {
  const scored = await scoreRun(r);
  const failures = buildFailureReport(r.attempts, () => []);
  return { md: renderMarkdown(r, scored, failures), scored };
}

describe("bench report: hand-computed values", () => {
  // Task A: pass, pass, fail (c=2 of n=3).  Task B: fail x3.
  const attempts = [
    attempt("A", 0, true), attempt("A", 1, true), attempt("A", 2, false),
    attempt("B", 0, false), attempt("B", 1, false), attempt("B", 2, false)
  ];

  it("rollup and markdown match pass-rate arithmetic done by hand", async () => {
    const { md, scored } = await render(run(attempts));
    // 2/6 trials pass = 33.3%; 1 of 2 tasks has any pass = 50.0%; 6 x 100 tokens; 60 s each.
    expect(scored.rollup).toMatchObject({ tasks: 2, trials: 6, passed: 2, totalTokens: 600, meanDurationMs: 60_000 });
    expect(scored.rollup.passRate).toBeCloseTo(1 / 3, 10);
    expect(scored.rollup.taskAnyPassRate).toBe(0.5);
    expect(md).toContain("| 2 | 6 | 2 | 33.3% | 50.0% | 600 | 60.0s |");
    // pass^1 = mean(2/3, 0) = 33.3%; pass^2 = mean((2/3)(1/2), 0) = 16.7%; Wilson 95% CI of 1/2 tasks = 9.5%-90.5%.
    expect(md).toContain("pass^1=33.3%");
    expect(md).toContain("pass^2=16.7%");
    expect(md).toContain("(any-pass 95% CI 9.5%–90.5%)");
    expect(md).toContain("| A | 3 | 2 | 67% |");
    expect(md).toContain("| B | 3 | 0 | 0% |");
    expect(md).toContain("- **Window**: 2026-01-02T03:04:05.000Z → 2026-01-02T03:09:05.000Z");
    expect(md).toContain("- **Profile**: `full` · **Model**: `m-1`");
  });

  it("suppresses cost with a caveat unless every attempt carries a priced cost", async () => {
    const { md } = await render(run(attempts));
    expect(md).toContain("> Cost: not reported");
    const priced = attempts.map((a) => attempt(a.taskId, a.trialIndex, a.score.pass, { result: result({ usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2, costUsd: 0.25 } }) }));
    const { md: pmd, scored } = await render(run(priced));
    expect(scored.rollup.costUsdKnown).toBe(true);
    expect(scored.rollup.totalCostUsd).toBeCloseTo(1.5, 10);
    expect(pmd).not.toContain("> Cost: not reported");
    // One unpriced attempt among priced ones re-suppresses the whole aggregate.
    const mixed = [...priced.slice(0, 5), attempts[5]!];
    const { scored: mixedScored } = await render(run(mixed));
    expect(mixedScored.rollup.costUsdKnown).toBe(false);
    expect(mixedScored.rollup.totalCostUsd).toBeNull();
  });

  it("lists infra skips (max 10) and keeps them out of the agent stats", async () => {
    const skipped = Array.from({ length: 12 }, (_, i) => ({ taskId: `s${i}`, reason: `no docker ${i}` }));
    const { md, scored } = await render(run(attempts, skipped));
    expect(md).toContain("> Infra: 12 attempt(s) skipped");
    expect(md).toContain(">   - s0: no docker 0");
    expect(md).toContain(">   - s9: no docker 9");
    expect(md).not.toContain("s10: no docker 10");
    expect(scored.rollup.trials).toBe(6);
    expect(scored.rollup.infraSkipped).toBe(12);
  });

  it("an empty run reports null rates and an em-dash rather than NaN", async () => {
    const { md, scored } = await render(run([]));
    expect(scored.rollup.passRate).toBeNull();
    expect(scored.rollup.meanDurationMs).toBeNull();
    expect(md).toContain("| 0 | 0 | 0 | — | — | 0 | — |");
    expect(md).not.toContain("NaN");
    expect(md).toContain("No failures — nothing to attribute.");
  });

  it("attributes failures: categories, suspects and component shares sum to 100%", async () => {
    const r = run(attempts);
    const failures = buildFailureReport(r.attempts, () => []);
    expect(failures).toMatchObject({ attempts: 6, passed: 2, failures: 4, excluded: 0 });
    const md = renderMarkdown(r, await scoreRun(r), failures);
    expect(md).toContain("4 failure(s) over 6 attempt(s); 0 excluded as infra/grader.");
    expect(md).toContain("### Components to improve");
    const total = failures.componentRanking.reduce((s, c) => s + c.share, 0);
    expect(total).toBeCloseTo(1, 6);
    for (const c of failures.componentRanking) expect(md).toContain(`| ${c.component} | ${c.attributed.toFixed(2)} |`);
  });

  it("writeReport persists scorecard.json, failure-patterns.json and report.md that round-trip", async () => {
    const out = mkdtempSync(join(tmpdir(), "ah-report-"));
    try {
      const r = run(attempts);
      const scored = await scoreRun(r);
      const failures = buildFailureReport(r.attempts, () => []);
      const written = writeReport(out, r, scored, failures);
      expect(written.reportPath).toBe(join(out, "report.md"));
      expect(JSON.parse(readFileSync(written.scorecardPath, "utf8")).rollup).toEqual(JSON.parse(JSON.stringify(scored.rollup)));
      expect(JSON.parse(readFileSync(written.failurePatternsPath, "utf8")).failures).toBe(4);
      expect(readFileSync(written.reportPath, "utf8")).toBe(renderMarkdown(r, scored, failures));
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });
});
