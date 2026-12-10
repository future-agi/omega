// lineage-execution - branch-worktree member dispatch for single-society lineages.
//
// The parent society owns task routing, memory, mesh, and oracle certification.
// A lineage worker only performs one member turn from its own worktree and returns
// structured candidate suggestions for the parent to queue and grade.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyGenomePolicyEnv, genomeGovernanceLedgerFile } from "../runtime/harden-process.mjs";
import {
  HEAVY_RUNTIME_MIN_MS,
  HEAVY_RUNTIME_MIN_TURNS,
  heavyRuntimeMs,
  heavyRuntimeTurns,
  isHeavyRuntimeBenchmark,
} from "./heavy-runtime-policy.mjs";

export const LINEAGE_EXECUTION_PROTOCOL = "omega-lineage-execution/v0";
export const LINEAGE_MEMBER_WORKER = "lineage-member-worker.mjs";
export const LINEAGE_MEMBER_RESULT_PREFIX = "LINEAGE_MEMBER_RESULT ";
export const LINEAGE_EXECUTION_MODES = ["shadow", "replace"];
const HEAVY_LINEAGE_TIMEOUT_MS = HEAVY_RUNTIME_MIN_MS;

function asPath(value) {
  return value ? resolve(String(value)) : "";
}

export function lineageWorkerScriptForRunner(runnerScript) {
  const runner = asPath(runnerScript);
  return runner ? resolve(dirname(runner), LINEAGE_MEMBER_WORKER) : "";
}

export function lineageWorkerCwd(lineage) {
  const runner = asPath(lineage && lineage.runnerScript);
  return runner ? resolve(dirname(runner), "../..") : process.cwd();
}

export function shouldDispatchLineageMember({ lineage, currentRunnerScript, env = process.env, exists = existsSync } = {}) {
  const enabled = String(env.OMEGA_LINEAGE_MEMBER_EXECUTION ?? "1") !== "0";
  if (!enabled) return { dispatch: false, reason: "disabled" };
  if (!lineage || !lineage.runnerScript) return { dispatch: false, reason: "no-lineage-runner" };

  const runner = asPath(lineage.runnerScript);
  const current = asPath(currentRunnerScript);
  if (runner && current && runner === current && String(env.OMEGA_LINEAGE_MEMBER_EXECUTION_SAME || "0") !== "1") {
    return { dispatch: false, reason: "parent-runner-already-active", runnerScript: runner };
  }

  const workerScript = lineageWorkerScriptForRunner(runner);
  if (!workerScript || !exists(workerScript)) {
    return { dispatch: false, reason: "lineage-worker-missing", runnerScript: runner, workerScript };
  }
  return { dispatch: true, reason: "lineage-worker", runnerScript: runner, workerScript };
}

function envInt(env, key, fallback, min = 1) {
  const n = Number(env && env[key]);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
}

function parseBenchList(raw) {
  const text = String(raw == null || raw === "" ? "*" : raw).trim().toLowerCase();
  if (!text || text === "*" || text === "all") return ["*"];
  return [...new Set(text.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))];
}

export function lineageExecutionMode(env = process.env) {
  const raw = String(env.OMEGA_LINEAGE_MEMBER_EXECUTION_MODE || "shadow").trim().toLowerCase();
  if (["0", "off", "disabled", "false", "none"].includes(raw)) return "disabled";
  if (["replace", "primary"].includes(raw)) return "replace";
  return "shadow";
}

export function lineageExecutionPolicy({ benchmark = "", env = process.env } = {}) {
  const mode = lineageExecutionMode(env);
  if (mode === "disabled" || String(env.OMEGA_LINEAGE_MEMBER_EXECUTION ?? "1") === "0") {
    return { enabled: false, mode: "disabled", reason: "disabled" };
  }
  const bench = String(benchmark || "").trim().toLowerCase();
  const benches = parseBenchList(env.OMEGA_LINEAGE_MEMBER_BENCHMARKS);
  if (!benches.includes("*") && bench && !benches.includes(bench)) {
    return { enabled: false, mode, reason: "benchmark-not-enabled", benchmark: bench, benchmarks: benches };
  }
  const heavy = isHeavyRuntimeBenchmark(bench);
  const defaultTimeout = heavy ? HEAVY_LINEAGE_TIMEOUT_MS : 120000;
  const timeoutRaw = envInt(env, "OMEGA_LINEAGE_MEMBER_TIMEOUT_MS", defaultTimeout, 1000);
  const turnsRaw = envInt(env, "OMEGA_LINEAGE_MEMBER_MAX_TURNS", heavy ? HEAVY_RUNTIME_MIN_TURNS : 1, 1);
  const timeoutMs = heavy ? heavyRuntimeMs(timeoutRaw, { benchmark: bench, env, fallback: defaultTimeout }) : timeoutRaw;
  const maxTurns = heavy ? heavyRuntimeTurns(turnsRaw, { benchmark: bench, env, fallback: HEAVY_RUNTIME_MIN_TURNS }) : turnsRaw;
  return { enabled: true, mode, reason: "enabled", benchmark: bench, benchmarks: benches, timeoutMs, maxTurns };
}

// The parent's env, plus only those variables of the lineage's policy env that GENOME_POLICY_ENV_ALLOWED names (five OMEGA_ORG_* levers
// and four ARC member-turn knobs). Every other one is the operator's: it is dropped and logged on stderr, and with `ctx` (the operator's
// OMEGA_CTX) recorded in its governance ledger as a policy violation of the lineage (P-POLL ruling 85 (1)). So a genome cannot set
// PATH, NODE_*, LD_*, DYLD_*, OMEGA_CORE_DIST, OMEGA_LIVE_REPO, OMEGA_CORE_ROOT, OMEGA_ALLOW_INTRINSIC_MUTATION or an operator switch
// for the member worker. This is all it enforces: what the worker imports before its own freeze is the grader-isolation work's (C3b).
export function lineageWorkerEnv(lineage, env = process.env, log = undefined, { ctx } = {}) {
  const policyEnv = lineage && lineage.policy && lineage.policy.env && typeof lineage.policy.env === "object"
    ? lineage.policy.env
    : {};
  return applyGenomePolicyEnv({ ...env }, policyEnv, {
    source: "lineage " + String(lineage && lineage.agentId),
    genomeId: lineage && lineage.agentId != null ? String(lineage.agentId) : null,
    ...(ctx ? { ledgerFile: genomeGovernanceLedgerFile(ctx) } : {}),
    ...(log ? { log } : {}),
  });
}

function compactTask(task) {
  if (!task || typeof task !== "object") return null;
  const out = {
    id: task.id || task._file || "",
    benchmark: task.benchmark || "",
  };
  if (task.train) out.train = task.train;
  if (task.test) out.test = task.test;
  if (task.question) out.question = task.question;
  if (task.problem) out.problem = task.problem;
  if (task._file) out._file = task._file;
  return out;
}

export function buildLineageWorkerPayload({
  lineage,
  task,
  memberName,
  subtaskId,
  objective,
  prompt,
  instructions,
  maxTurns,
  benchmark,
} = {}) {
  return {
    protocol: LINEAGE_EXECUTION_PROTOCOL,
    createdAt: new Date().toISOString(),
    lineage: lineage || null,
    task: compactTask(task),
    benchmark: benchmark || (task && task.benchmark) || "",
    memberName: String(memberName || "member"),
    subtaskId: String(subtaskId || ""),
    objective: String(objective || "").slice(0, 6000),
    prompt: String(prompt || "").slice(0, 120000),
    instructions: String(instructions || "").slice(0, 12000),
    maxTurns: Math.max(1, Math.floor(Number(maxTurns) || 2)),
  };
}

export function parseLineageWorkerStdout(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith(LINEAGE_MEMBER_RESULT_PREFIX)) continue;
    try {
      const result = JSON.parse(line.slice(LINEAGE_MEMBER_RESULT_PREFIX.length));
      return { ok: true, result, raw: stdout };
    } catch (e) {
      return { ok: false, reason: "bad-result-json", error: String(e && e.message ? e.message : e), raw: stdout };
    }
  }
  return { ok: false, reason: "result-marker-missing", raw: stdout };
}

export function runLineageExecutionSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[lineage-execution-selftest] FAIL " + name); } };
  const runner = "/tmp/agent/rsi/runtime/omega-org.mjs";
  ok("worker path", lineageWorkerScriptForRunner(runner) === "/tmp/agent/rsi/runtime/lineage-member-worker.mjs");
  ok("cwd", lineageWorkerCwd({ runnerScript: runner }) === "/tmp/agent");
  ok("missing runner", shouldDispatchLineageMember({ lineage: null }).reason === "no-lineage-runner");
  ok("same runner disabled", shouldDispatchLineageMember({ lineage: { runnerScript: runner }, currentRunnerScript: runner }).reason === "parent-runner-already-active");
  ok("payload task compact", buildLineageWorkerPayload({ task: { benchmark: "arc", id: "x", train: [1], secret: 2 }, memberName: "analyst" }).task.train.length === 1);
  ok("parse marker", parseLineageWorkerStdout("x\n" + LINEAGE_MEMBER_RESULT_PREFIX + "{\"ok\":true}\n").result.ok === true);
  ok("policy defaults to shadow", lineageExecutionPolicy({ benchmark: "arc", env: {} }).mode === "shadow");
  ok("policy can disable benchmark", lineageExecutionPolicy({ benchmark: "tb2", env: { OMEGA_LINEAGE_MEMBER_BENCHMARKS: "arc" } }).enabled === false);
  ok("policy can replace", lineageExecutionPolicy({ benchmark: "swe", env: { OMEGA_LINEAGE_MEMBER_EXECUTION_MODE: "replace" } }).mode === "replace");
  ok("heavy policy is hour-scale", lineageExecutionPolicy({ benchmark: "swe", env: {} }).timeoutMs >= HEAVY_LINEAGE_TIMEOUT_MS && lineageExecutionPolicy({ benchmark: "swe", env: {} }).maxTurns >= 1000);
  ok("heavy policy floors small env overrides", lineageExecutionPolicy({ benchmark: "tb2", env: { OMEGA_LINEAGE_MEMBER_TIMEOUT_MS: "120000", OMEGA_LINEAGE_MEMBER_MAX_TURNS: "3" } }).timeoutMs >= HEAVY_LINEAGE_TIMEOUT_MS && lineageExecutionPolicy({ benchmark: "tb2", env: { OMEGA_LINEAGE_MEMBER_TIMEOUT_MS: "120000", OMEGA_LINEAGE_MEMBER_MAX_TURNS: "3" } }).maxTurns >= HEAVY_RUNTIME_MIN_TURNS);
  ok("env merges policy env", lineageWorkerEnv({ policy: { env: { OMEGA_ORG_DEPTH: "2" } } }, { OMEGA_ORG_DEPTH: "1", B: "3" }).OMEGA_ORG_DEPTH === "2");
  const dropped = [];
  const optOut = lineageWorkerEnv({ agentId: "g1", policy: { env: { OMEGA_ORG_DEPTH: "2", OMEGA_ALLOW_INTRINSIC_MUTATION: "1", PATH: "/genome/bin" } } }, { B: "3", PATH: "/usr/bin" }, (text) => dropped.push(text));
  ok("env drops a genome's intrinsic opt-out and PATH", optOut.OMEGA_ORG_DEPTH === "2" && optOut.B === "3" && optOut.PATH === "/usr/bin" && !("OMEGA_ALLOW_INTRINSIC_MUTATION" in optOut) && dropped.length === 2);
  console.log("[lineage-execution-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runLineageExecutionSelftest() ? 0 : 1;
}
