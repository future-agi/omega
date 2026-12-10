// The command behind "Check that it works" on "A/B test a workflow": run ab-test.sh on a scratch copy
// of the example project for each candidate, and print the gate's verdict and the critical changes.
// Other changes, such as a few milliseconds of run time, vary between machines and are left out.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { scratchProject, type CommandRun } from "../support/omega-cli.ts";

export const PROJECT = fileURLToPath(new URL("./project", import.meta.url));
export const SCRIPT = fileURLToPath(new URL("./ab-test.sh", import.meta.url));
export const CANDIDATES = ["workflows/shorter.workflow.json", "workflows/draft-only.workflow.json"];

export interface AbRun extends CommandRun {
  readonly candidate: string;
  /** The judges the candidate failed, per case. */
  readonly failedJudges: readonly string[];
}

export async function main(): Promise<{ lines: string[]; runs: AbRun[] }> {
  const lines: string[] = [];
  const runs: AbRun[] = [];
  for (const candidate of CANDIDATES) {
    const project = scratchProject(PROJECT, "omega-ab-test-");
    try {
      const run = await project.bash(SCRIPT, [candidate]);
      const result = JSON.parse(readFileSync(join(project.dir, ".omega/ab/candidate.json"), "utf8")) as {
        cases: { judges: { id: string; passed: boolean }[] }[];
      };
      const failedJudges = [...new Set(result.cases.flatMap((c) => c.judges.filter((j) => !j.passed).map((j) => j.id)))];
      runs.push({ ...run, candidate, failedJudges });
      const verdict = run.stdout.split("\n").filter((line) => /^Critical regressions:|\(critical\)/.test(line));
      lines.push(`$ bash ab-test.sh ${candidate}`, ...verdict, `(exit ${run.exit})`);
      lines.push(`candidate failed: ${failedJudges.length === 0 ? "nothing" : failedJudges.join(", ")}`);
    } finally {
      project.remove();
    }
  }
  for (const line of lines) console.log(line);
  return { lines, runs };
}

if (process.argv[1] === import.meta.filename) await main();
