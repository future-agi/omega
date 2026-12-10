// Reporting — one concern: a scored run + failure report → durable artifacts (json + markdown).
//
// Honesty rules carried through from scoring: cost aggregates are SUPPRESSED (with a caveat line)
// unless every attempt carried a priced cost; infra skips are listed, never scored; the component
// ranking is labeled as attribution over NON-excluded failures only.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { FailurePatternReport } from "./failure-patterns.js";
import type { ScoredRun } from "./score.js";
import type { BenchRunResult } from "./types.js";

export interface WrittenReport {
  readonly scorecardPath: string;
  readonly failurePatternsPath: string;
  readonly reportPath: string;
}

export function writeReport(outDir: string, run: BenchRunResult, scored: ScoredRun, failures: FailurePatternReport): WrittenReport {
  const scorecardPath = join(outDir, "scorecard.json");
  const failurePatternsPath = join(outDir, "failure-patterns.json");
  const reportPath = join(outDir, "report.md");
  writeFileSync(scorecardPath, JSON.stringify({ scorecard: scored.scorecard, rollup: scored.rollup }, null, 2));
  writeFileSync(failurePatternsPath, JSON.stringify(failures, null, 2));
  writeFileSync(reportPath, renderMarkdown(run, scored, failures));
  return { scorecardPath, failurePatternsPath, reportPath };
}

function pct(value: number | null): string {
  return value === null ? "—" : `${(value * 100).toFixed(1)}%`;
}

export function renderMarkdown(run: BenchRunResult, scored: ScoredRun, failures: FailurePatternReport): string {
  const { rollup } = scored;
  const reliability = scored.scorecard.reliability;
  const lines: string[] = [];
  lines.push(`# Bench report: ${rollup.benchId}`);
  lines.push("");
  lines.push(`- **Run**: \`${run.runId}\``);
  lines.push(`- **Profile**: \`${rollup.profileId}\` · **Model**: \`${rollup.model}\``);
  lines.push(`- **Window**: ${new Date(run.startedAtMs).toISOString()} → ${new Date(run.endedAtMs).toISOString()}`);
  lines.push("");
  lines.push("## Results");
  lines.push("");
  lines.push("| tasks | trials | passed | pass rate (trial) | any-pass (task) | tokens | mean duration |");
  lines.push("|---|---|---|---|---|---|---|");
  lines.push(
    `| ${rollup.tasks} | ${rollup.trials} | ${rollup.passed} | ${pct(rollup.passRate)} | ${pct(rollup.taskAnyPassRate)} | ${rollup.totalTokens} | ${
      rollup.meanDurationMs === null ? "—" : `${(rollup.meanDurationMs / 1000).toFixed(1)}s`
    } |`
  );
  lines.push("");
  if (reliability !== null) {
    const passK = Object.entries(reliability.passHatK)
      .map(([k, v]) => `pass^${k}=${(v * 100).toFixed(1)}%`)
      .join(" · ");
    lines.push(`Reliability: ${passK} (any-pass 95% CI ${pct(reliability.anyPassCi95.low)}–${pct(reliability.anyPassCi95.high)})`);
    lines.push("");
  }
  if (!rollup.costUsdKnown) {
    lines.push("> Cost: not reported — no price table was configured, so per-attempt USD is unknown (never fabricated).");
    lines.push("");
  }
  if (rollup.infraSkipped > 0 || run.skipped.length > 0) {
    lines.push(`> Infra: ${rollup.infraSkipped} attempt(s) skipped (host/adapter, excluded from agent stats).`);
    for (const skip of run.skipped.slice(0, 10)) lines.push(`>   - ${skip.taskId}: ${skip.reason}`);
    lines.push("");
  }

  lines.push("## Per-task");
  lines.push("");
  lines.push("| task | trials | passed | mean score |");
  lines.push("|---|---|---|---|");
  for (const task of rollup.perTask) {
    lines.push(`| ${task.taskId} | ${task.trials} | ${task.passed} | ${(task.meanScore * 100).toFixed(0)}% |`);
  }
  lines.push("");

  lines.push("## Failure patterns");
  lines.push("");
  if (failures.failures === 0) {
    lines.push("No failures — nothing to attribute.");
  } else {
    lines.push(`${failures.failures} failure(s) over ${failures.attempts} attempt(s); ${failures.excluded} excluded as infra/grader.`);
    lines.push("");
    const falseAccepts = failures.verifierFalseAccepts;
    if (falseAccepts !== undefined) {
      const { refuted, unverified, none } = falseAccepts.byVerdict;
      lines.push(
        `Verifier false-accepts: ${falseAccepts.count} of ${falseAccepts.unsolved} graded-unsolved attempt(s) had verdict \`verified\` (refuted ${refuted}, unverified ${unverified}, none ${none}).`
      );
      lines.push("");
    }
    lines.push("| category | count | share of attributable | suspects | example |");
    lines.push("|---|---|---|---|---|");
    for (const cat of failures.categories) {
      const example = cat.examples[0];
      lines.push(
        `| ${cat.category} | ${cat.count} | ${(cat.share * 100).toFixed(0)}% | ${cat.suspects.join(", ") || "(excluded)"} | ${
          example !== undefined ? `${example.taskId}: ${example.evidence.slice(0, 80)}` : ""
        } |`
      );
    }
    lines.push("");
    lines.push("### Components to improve (attributed failure mass)");
    lines.push("");
    lines.push("| component | attributed failures | share |");
    lines.push("|---|---|---|");
    for (const entry of failures.componentRanking) {
      lines.push(`| ${entry.component} | ${entry.attributed.toFixed(2)} | ${(entry.share * 100).toFixed(0)}% |`);
    }
    lines.push("");
    lines.push(
      "> Attribution is over non-excluded failures only; run the same bench under `--profile " +
        `${rollup.profileId}~no-<organ>\` arms to confirm a component is load-bearing before investing.`
    );
  }
  lines.push("");
  return lines.join("\n");
}
