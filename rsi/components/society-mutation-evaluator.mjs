// society-mutation-evaluator - execute parent/child runners for a mutation gate.
//
// This is the execution bridge for the mutation actuator. It runs omega-org
// parent and child source lineages in isolated smoke/eval directories, reads
// their oracle ledger rows, and returns scores for the existing promotion gate.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SOCIETY_MUTATION_EVALUATOR_PROTOCOL = "omega-society-mutation-evaluator/v0";

function cleanText(value, max = 1000) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function parseTaskKey(key) {
  const s = cleanText(key, 180);
  const i = s.indexOf(":");
  if (i <= 0) return { benchmark: "", taskId: s };
  return { benchmark: s.slice(0, i).toLowerCase(), taskId: s.slice(i + 1) };
}

function readJsonl(file) {
  try {
    return readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export function scoreMutationEvalLedger(rows = [], { taskKeys = [] } = {}) {
  const wanted = new Set((taskKeys || []).map((k) => cleanText(k, 180)).filter(Boolean));
  const latest = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !row.benchmark || !row.task) continue;
    const key = String(row.benchmark).toLowerCase() + ":" + String(row.task).replace(/\.json$/i, "");
    if (wanted.size && !wanted.has(key)) continue;
    latest.set(key, row);
  }
  const values = [...latest.values()];
  // Conflicting terminal evidence cannot earn a win or enter two outcome bins.
  const failed = (r) => String(r.oracle || "").toLowerCase() === "fail" || r.solved === false;
  const skipped = (r) => !failed(r) && String(r.oracle || "").toLowerCase() === "skip";
  const pass = values.filter((r) => !failed(r) && !skipped(r) && (r.solved === true || String(r.oracle || "").toLowerCase() === "pass")).length;
  const fail = values.filter(failed).length;
  const skip = values.filter(skipped).length;
  const attempted = values.length;
  return {
    attempted,
    pass,
    fail,
    skip,
    score: attempted ? Number((pass / attempted).toFixed(6)) : 0,
    rows: values,
  };
}

function runOne({ runnerScript, taskKey, label, rootDir, baseEnv, timeoutMs, arcDir }) {
  const { benchmark, taskId } = parseTaskKey(taskKey);
  const runRoot = resolve(rootDir, label + "-" + taskKey.replace(/[^a-zA-Z0-9_.:-]/g, "_"));
  const brain = resolve(runRoot, "brain");
  const smokeRoot = resolve(runRoot, "smoke");
  const ledger = resolve(runRoot, "omega-org.ledger.jsonl");
  const audit = resolve(runRoot, "omega-org.audit.jsonl");
  mkdirSync(runRoot, { recursive: true });
  const env = {
    ...baseEnv,
    OMEGA_BRAIN_DIR: brain,
    OMEGA_SMOKE_ROOT: smokeRoot,
    OMEGA_ORG_LEDGER: ledger,
    OMEGA_ORG_AUDIT_LEDGER: audit,
    OMEGA_ORG_MAX_TASKS: "1",
    OMEGA_ORG_POP_GENERATIONS: baseEnv.OMEGA_ORG_POP_GENERATIONS || "2",
    OMEGA_ORG_SELF_HEAL: "0",
    OMEGA_ORG_SOCIETY_MUTATION_QUEUE: "0",
    OMEGA_ORG_BENCHMARK: benchmark || baseEnv.OMEGA_ORG_BENCHMARK || "",
    OMEGA_ARC_DIR: arcDir || baseEnv.OMEGA_ARC_DIR || "",
  };
  for (const [k, v] of Object.entries(env)) if (v == null || v === "") delete env[k];
  const args = [runnerScript, "--smoke"];
  if (taskId) args.push("--task", taskId);
  const startedAt = new Date().toISOString();
  let stdout = "", stderr = "", exitCode = 0, error = "";
  try {
    stdout = execFileSync(process.execPath, args, {
      cwd: dirname(runnerScript),
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 20 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    // Signals/timeouts report status=null; Number(null) would falsely mean success.
    exitCode = Number.isInteger(e && e.status) && e.status !== 0 ? e.status : 1;
    stdout = String(e && e.stdout || "");
    stderr = String(e && e.stderr || "");
    error = String(e && e.message || e).slice(0, 1000);
  }
  const rows = readJsonl(ledger);
  const score = scoreMutationEvalLedger(rows, { taskKeys: [taskKey] });
  const coverageOk = score.attempted > 0;
  return {
    protocol: SOCIETY_MUTATION_EVALUATOR_PROTOCOL,
    label,
    runnerScript,
    taskKey,
    benchmark,
    taskId,
    runRoot,
    brain,
    ledger,
    audit,
    startedAt,
    finishedAt: new Date().toISOString(),
    exitCode,
    ok: exitCode === 0,
    score: score.score,
    attempted: score.attempted,
    coverageOk,
    pass: score.pass,
    fail: score.fail,
    skip: score.skip,
    stdoutTail: stdout.slice(-2000),
    stderrTail: stderr.slice(-2000),
    error,
  };
}

export function runPairedSocietyMutationEvaluation({
  plan = null,
  parentRunnerScript = "",
  childRunnerScript = "",
  sourceProposal = null,
  evalRoot = "",
  env = process.env,
  timeoutMs = 180000,
  arcDir = "",
} = {}) {
  const tasks = (plan && plan.pairedEval && Array.isArray(plan.pairedEval.tasks) ? plan.pairedEval.tasks : []).filter(Boolean);
  if (!tasks.length) throw new Error("paired mutation evaluation requires at least one task");
  if (!parentRunnerScript || !existsSync(parentRunnerScript)) throw new Error("parent runner missing: " + parentRunnerScript);
  if (!childRunnerScript || !existsSync(childRunnerScript)) throw new Error("child runner missing: " + childRunnerScript);
  // An evalRoot is a container, not evidence from a previous invocation.
  const container = evalRoot || tmpdir();
  mkdirSync(container, { recursive: true });
  const root = mkdtempSync(resolve(container, "omega-socmut-eval-"));
  const parentRuns = [];
  const childRuns = [];
  for (const taskKey of tasks) {
    parentRuns.push(runOne({ runnerScript: parentRunnerScript, taskKey, label: "parent", rootDir: root, baseEnv: env, timeoutMs, arcDir }));
    childRuns.push(runOne({ runnerScript: childRunnerScript, taskKey, label: "child", rootDir: root, baseEnv: env, timeoutMs, arcDir }));
  }
  const parentScore = parentRuns.length ? parentRuns.reduce((s, r) => s + r.score, 0) / parentRuns.length : 0;
  const childScore = childRuns.length ? childRuns.reduce((s, r) => s + r.score, 0) / childRuns.length : 0;
  const parentCoverageOk = parentRuns.length > 0 && parentRuns.every((r) => r.attempted > 0);
  const childCoverageOk = childRuns.length > 0 && childRuns.every((r) => r.attempted > 0);
  const coverageOk = parentCoverageOk && childCoverageOk;
  const parentOk = parentRuns.every((r) => r.ok) && parentCoverageOk;
  const childOk = childRuns.every((r) => r.ok) && childCoverageOk;
  return {
    protocol: SOCIETY_MUTATION_EVALUATOR_PROTOCOL,
    ts: new Date().toISOString(),
    mutationId: cleanText(plan && plan.mutationId, 160),
    actuationPlanId: cleanText(plan && plan.id, 160),
    evalRoot: root,
    tasks,
    parentRunnerScript,
    childRunnerScript,
    sourceProposalId: cleanText(sourceProposal && sourceProposal.proposalId, 180),
    childCommit: cleanText(sourceProposal && sourceProposal.childCommit, 120) || null,
    parentRuns,
    childRuns,
    parentScore: Number(parentScore.toFixed(6)),
    childScore: Number(childScore.toFixed(6)),
    syntaxOk: sourceProposal ? sourceProposal.syntaxOk === true : false,
    coverageOk,
    parentCoverageOk,
    childCoverageOk,
    smokeOk: childOk,
    parentOk,
    noRegression: coverageOk && childScore >= parentScore && childOk && parentOk,
  };
}

export function runSocietyMutationEvaluatorSelftest() {
  let pass = 0, fail = 0; const log = [];
  const ok = (name, cond) => { if (cond) { pass++; log.push("  ok " + name); } else { fail++; log.push("  FAIL " + name); } };
  const root = mkdtempSync(resolve(tmpdir(), "omega-socmut-evaluator-test-"));
  const runner = resolve(root, "runner.mjs");
  writeFileSync(runner, [
    "import { mkdirSync, appendFileSync } from 'node:fs';",
    "import { dirname } from 'node:path';",
    "const ledger = process.env.OMEGA_ORG_LEDGER;",
    "mkdirSync(dirname(ledger), { recursive: true });",
    "const task = process.argv[process.argv.indexOf('--task') + 1] || 'x';",
    "appendFileSync(ledger, JSON.stringify({ benchmark: process.env.OMEGA_ORG_BENCHMARK || 'arc', task, solved: process.env.SOLVE === '1', oracle: process.env.SOLVE === '1' ? 'pass' : 'fail', fresh: true }) + '\\n');",
  ].join("\n"));
  const plan = { id: "plan", mutationId: "socmut-test", pairedEval: { tasks: ["arc:t1"] } };
  const out = runPairedSocietyMutationEvaluation({
    plan,
    parentRunnerScript: runner,
    childRunnerScript: runner,
    sourceProposal: { proposalId: "src-test", childCommit: "abc", syntaxOk: true },
    env: { ...process.env, SOLVE: "1" },
    timeoutMs: 30000,
  });
  ok("runs parent and child", out.parentRuns.length === 1 && out.childRuns.length === 1);
  ok("scores ledger rows", out.parentScore === 1 && out.childScore === 1);
  ok("marks smoke/no-regression", out.smokeOk === true && out.noRegression === true);
  const silentRunner = resolve(root, "silent-runner.mjs");
  writeFileSync(silentRunner, "process.exit(0);\n");
  const silent = runPairedSocietyMutationEvaluation({
    plan,
    parentRunnerScript: silentRunner,
    childRunnerScript: silentRunner,
    sourceProposal: { proposalId: "src-silent", childCommit: "def", syntaxOk: true },
    timeoutMs: 30000,
  });
  ok("missing ledger coverage fails closed", silent.coverageOk === false && silent.smokeOk === false && silent.noRegression === false);
  const score = scoreMutationEvalLedger([{ benchmark: "arc", task: "x", solved: true, oracle: "pass" }, { benchmark: "arc", task: "y", solved: false, oracle: "fail" }]);
  ok("standalone score computes pass ratio", score.score === 0.5);
  console.log("[society-mutation-evaluator-selftest] " + pass + " pass / " + fail + " fail");
  console.log(log.join("\n"));
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSocietyMutationEvaluatorSelftest() ? 0 : 1;
}
