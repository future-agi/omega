/**
 * Cookbook 56: an A/B gate for a multi-agent workflow, built from the omega CLI.
 *
 * The workflow in production drafts a support reply with one agent and has a second agent review it.
 * Two candidates want to replace it: one rewords the drafter's instructions, one drops the reviewer to
 * save a model call. The gate records an eval run of each workflow against the same suite, compares
 * each candidate's run with production's, and fails on a critical regression. Then `workflow optimize`
 * scores every candidate in one plan and keeps production unless a candidate scores higher.
 *
 * Keyless: every workflow runs on the CLI's built-in echo model. There is no live mode (see the README).
 *
 *     node examples/cookbook/56-workflow-ab-gate/index.mjs
 */
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const OMEGA_BIN = join(HERE, "../../../packages/cli/dist/index.js");
export const EVAL_STORE = ".omega/evals.json";

// 1. The real CLI in a child process, with a throwaway HOME and the update check off.
let home;
export function omega(args, { cwd, env: extra = {} } = {}) {
  home ??= tempDir("omega-cookbook-56-home-");
  const env = { ...process.env, HOME: home, OMEGA_NO_UPDATE_CHECK: "1", ...extra };
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  for (const name of ["OMEGA_VERTEX_SA", "OMEGA_VERTEX_CREDS"]) delete env[name];
  const run = spawnSync(process.execPath, [OMEGA_BIN, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
  let json;
  try {
    json = JSON.parse(run.stdout);
  } catch {
    json = undefined;
  }
  return { exit: run.status, stdout: run.stdout, stderr: run.stderr, json };
}

export function copyProject() {
  const dir = tempDir("omega-cookbook-56-");
  for (const entry of ["workflows", "team.eval.json", "ab.optimize.json"]) cpSync(join(HERE, entry), join(dir, entry), { recursive: true });
  return dir;
}

// 2. Record one eval run of a workflow. --record-run saves the result in the eval store under a run
//    id, which is what eval-compare reads. The command exits 1 when the suite fails.
export function recordRun(dir, workflow, { env } = {}) {
  const run = omega(["workflow", "eval", workflow, "--suite", "team.eval.json", "--record-run", "--eval-store", EVAL_STORE, "--json"], { cwd: dir, env });
  if (run.json?.runRecord === undefined) throw new Error(`workflow eval ${workflow} wrote no run record: ${run.stderr || run.stdout}`);
  return {
    workflow,
    exit: run.exit,
    runId: run.json.runRecord.id,
    passed: run.json.passed,
    score: run.json.score,
    cases: run.json.cases.map((item) => ({ id: item.id, passed: item.passed, failed: item.judges.filter((judge) => !judge.passed).map((judge) => judge.id) }))
  };
}

// 3. The gate: compare a candidate's recorded run with the baseline's. --fail-on-critical exits 1 only
//    when pass status, failed cases, failed required judges or failed workflow runs got worse.
//    --fail-on-regression also fails on any warning, such as one more superstep or 25 ms more time.
export function compareRuns(dir, baselineRunId, candidateRunId, { failOn = "critical" } = {}) {
  const flag = failOn === "critical" ? "--fail-on-critical" : "--fail-on-regression";
  const run = omega(["workflow", "eval-compare", baselineRunId, candidateRunId, "--eval-store", EVAL_STORE, flag, "--json"], { cwd: dir });
  const { comparison } = run.json;
  const critical = comparison.changes.filter((change) => change.direction === "regressed" && change.severity === "critical");
  return { exit: run.exit, status: comparison.status, critical: critical.map((change) => change.id), changes: comparison.changes };
}

// 4. Every candidate in one plan: each is scored on the plan's suites, and the first candidate (what
//    ships today) is kept unless a passing candidate scores at least `minImprovement` higher.
export function pickWinner(dir, { plan = "ab.optimize.json" } = {}) {
  const out = ".omega/selected.workflow.json";
  const run = omega(["workflow", "optimize", "--plan", plan, "--selected-workflow-out", out, "--json"], { cwd: dir });
  const result = run.json;
  return {
    exit: run.exit,
    accepted: result.accepted,
    selected: result.selectedCandidateId,
    baseline: result.baselineCandidateId,
    candidates: result.candidates.map((item) => ({ id: item.id, passed: item.passed, score: item.score, violations: item.violations })),
    selectedWorkflow: JSON.parse(readFileSync(join(dir, out), "utf8"))
  };
}

function describeRun(label, run) {
  const failed = [...new Set(run.cases.flatMap((item) => item.failed))];
  return `${label.padEnd(10)} exit ${run.exit}  ${run.passed ? "passed" : "failed"} ${run.cases.filter((item) => item.passed).length}/${run.cases.length} cases, score ${run.score.toFixed(3)}${failed.length ? `  failed: ${failed.join(", ")}` : ""}`;
}

if (isMain(import.meta.url)) {
  const dir = copyProject();
  const production = recordRun(dir, "workflows/production.workflow.json");
  console.log(describeRun("production", production));
  for (const name of ["reworded", "draft-only"]) {
    const candidate = recordRun(dir, `workflows/${name}.workflow.json`);
    const gate = compareRuns(dir, production.runId, candidate.runId);
    console.log(describeRun(name, candidate));
    console.log(`  gate (--fail-on-critical): exit ${gate.exit}, ${gate.status}, critical: ${gate.critical.join(", ") || "none"} -> ${gate.exit === 0 ? "ship" : "block"}`);
  }
  const winner = pickWinner(dir);
  console.log(`\nworkflow optimize: exit ${winner.exit}, accepted ${winner.accepted}, selected ${winner.selected} (baseline ${winner.baseline})`);
  for (const candidate of winner.candidates) {
    console.log(`  ${candidate.id.padEnd(10)} ${candidate.passed ? "passed" : "failed"} ${candidate.score.toFixed(3)}${candidate.violations.length ? `  ${candidate.violations[0]}` : ""}`);
  }
}
