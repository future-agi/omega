/**
 * The keyless subset of the memory benchmarks: run the governance held-out set, the format lane and
 * the live-source lane with the built runner, in a temporary directory, with no model credential in
 * the environment.
 * Returns the runner's report so a test can check its shape; it prints no score.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const RUNNER = path.join(REPO, "packages", "bench", "dist", "memory-eval-cli.js");
export const ARGS = ["--benchmarks", "holdout,formats,livesource", "--out", "out"];

export async function main() {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-memory-bench-"));
  try {
    const run = spawnSync(process.execPath, [RUNNER, ...ARGS], {
      cwd: dir,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: dir, NODE_NO_WARNINGS: "1" }
    });
    const reportFile = path.join(dir, "out", "report.json");
    const report = run.status === 0 ? JSON.parse(readFileSync(reportFile, "utf8")) : undefined;
    return { status: run.status, stdout: run.stdout, stderr: run.stderr, report };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const { status, report } = await main();
  console.log(`exit ${status}; ${report?.reports.length ?? 0} report(s) written`);
}
