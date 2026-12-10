// oracle-boundary - bounded, audited handoff from candidate readiness to oracle.
//
// This organ does not grade candidates. It wraps the existing execution oracle so
// "ready to grade" becomes an observable terminal transition: start, finish,
// timeout, error, or late return. The oracle remains the only source of truth.

import { fileURLToPath } from "node:url";
import { HEAVY_RUNTIME_MIN_MS, heavyRuntimeMs, isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";
import { withOperationTimeout } from "./runtime-timebox.mjs";
import { tb2WorkContainerSemanticWeak } from "./tb2-work-container-quality.mjs";

export const ORACLE_BOUNDARY_PROTOCOL = "omega-oracle-boundary/v0";

function clean(value) {
  return String(value == null ? "" : value).trim();
}

function normBenchmark(value) {
  const s = clean(value).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  if (s.includes("gaia")) return "gaia";
  if (s.includes("finance")) return "finance";
  return s || "general";
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function firstNumber(values = []) {
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return NaN;
}

function taskVerifierMs(task = {}, benchmark = "general", env = {}) {
  const b = normBenchmark(benchmark);
  if (b === "tb2") {
    const sec = Number(task && task._verifierTimeoutSec);
    return Math.max(30 * 60 * 1000, (Number.isFinite(sec) && sec > 0 ? sec * 1000 * 2 : 30 * 60 * 1000) + 120000);
  }
  if (b === "swe") {
    const evalMs = Number(envValue(env, "SWE_PRO_EVAL_TIMEOUT_MS") || envValue(env, "OMEGA_SWE_EVAL_TIMEOUT_MS"));
    return Math.max(30 * 60 * 1000, (Number.isFinite(evalMs) && evalMs > 0 ? evalMs : 30 * 60 * 1000) + 300000);
  }
  if (b === "arc") return Math.max(60000, Number(envValue(env, "OMEGA_ORG_ARC_WALL_MS")) || 240000);
  return Math.max(60000, Number(envValue(env, "OMEGA_ORG_LIGHT_WALL_MS")) || 300000);
}

export function oracleBoundaryTimeoutMs({ benchmark = "general", task = {}, env = process.env } = {}) {
  const b = normBenchmark(benchmark || (task && task.benchmark));
  const upper = b.toUpperCase();
  const explicit = firstNumber([
    envValue(env, "OMEGA_ORG_ORACLE_" + upper + "_WALL_MS"),
    envValue(env, "OMEGA_ORG_" + upper + "_ORACLE_WALL_MS"),
    envValue(env, "OMEGA_ORG_ORACLE_WALL_MS"),
  ]);
  const fallback = Math.max(taskVerifierMs(task, b, env), isHeavyRuntimeBenchmark(b) ? HEAVY_RUNTIME_MIN_MS : 0);
  if (isHeavyRuntimeBenchmark(b)) {
    return heavyRuntimeMs(Number.isFinite(explicit) ? explicit : undefined, {
      benchmark: b,
      env,
      fallback,
      min: 10000,
    });
  }
  return Math.max(1, Number.isFinite(explicit) ? Math.floor(explicit) : fallback);
}

function summarizeCandidates(candidates = []) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  return {
    total: list.length,
    patch: list.filter((c) => clean(c && c.patch)).length,
    code: list.filter((c) => clean(c && c.code)).length,
    answer: list.filter((c) => clean(c && c.answer)).length,
    workContainer: list.filter((c) => clean(c && (c.workContainer || c.tb2WorkContainer))).length,
    verified: list.filter((c) => c && (c.sweVerified === true || (c.tb2Verified === true && !tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof)) || c.arcTrainPass === true)).length,
  };
}

function normalizeOracleResult(value, fallbackReason = "oracle returned no verdict") {
  if (!value || typeof value !== "object") {
    return {
      ok: false,
      skipped: true,
      reason: fallbackReason,
      oracleBoundary: true,
      officialAligned: false,
    };
  }
  return { ...value, ok: value.ok === true };
}

function emit(audit, row) {
  try {
    if (typeof audit === "function") audit(row);
  } catch {}
}

export async function runOracleBoundary({
  task,
  candidates = [],
  oracle,
  env = process.env,
  audit,
  team = "0",
  source = "verifyNode.oracle",
  smoke = false,
  now = () => Date.now(),
} = {}) {
  const benchmark = normBenchmark(task && task.benchmark);
  const taskId = clean(task && task.id);
  const timeoutMs = oracleBoundaryTimeoutMs({ benchmark, task, env });
  const candidateSummary = summarizeCandidates(candidates);
  const startMs = now();
  const base = {
    protocol: ORACLE_BOUNDARY_PROTOCOL,
    benchmark,
    task: taskId,
    team,
    source,
    timeoutMs,
    candidates: candidateSummary.total,
    candidateSummary,
    smoke: smoke === true,
  };
  emit(audit, { ts: new Date().toISOString(), kind: "oracle-boundary", phase: "start", ...base });

  if (typeof oracle !== "function") {
    const res = normalizeOracleResult(null, "oracle-boundary: no oracle function for " + benchmark);
    emit(audit, { ts: new Date().toISOString(), kind: "oracle-boundary", phase: "error", ...base, elapsedMs: now() - startMs, reason: res.reason });
    return res;
  }

  let timeoutFired = false;
  try {
    const raw = await withOperationTimeout(
      "oracle-boundary " + benchmark + " " + taskId,
      timeoutMs,
      () => oracle(task, candidates),
      () => { timeoutFired = true; },
    );
    const elapsedMs = now() - startMs;
    const res = normalizeOracleResult(raw, "oracle-boundary: oracle returned no verdict");
    const late = elapsedMs > timeoutMs;
    emit(audit, {
      ts: new Date().toISOString(),
      kind: "oracle-boundary",
      phase: late ? "late-finish" : "finish",
      ...base,
      elapsedMs,
      oracle: res.ok ? "pass" : (res.skipped ? "skip" : "fail"),
      reason: clean(res.reason).slice(0, 300),
    });
    if (late) res.oracleBoundaryLate = true;
    return res;
  } catch (error) {
    const elapsedMs = now() - startMs;
    const message = clean(error && error.message ? error.message : error).slice(0, 240);
    const timedOut = timeoutFired || /timeout|timed out/i.test(message);
    const res = {
      ok: false,
      skipped: true,
      oracleBoundary: true,
      oracleBoundaryTimedOut: timedOut,
      officialAligned: false,
      reason: timedOut
        ? "oracle-boundary timeout after readiness (" + benchmark + " " + taskId + ", " + timeoutMs + "ms)"
        : "oracle-boundary error after readiness (" + benchmark + " " + taskId + "): " + message,
    };
    emit(audit, {
      ts: new Date().toISOString(),
      kind: "oracle-boundary",
      phase: timedOut ? "timeout" : "error",
      ...base,
      elapsedMs,
      oracle: "skip",
      reason: res.reason.slice(0, 300),
    });
    return res;
  }
}

async function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[oracle-boundary-selftest] FAIL " + name);
    }
  };

  ok("heavy default is hour-scale", oracleBoundaryTimeoutMs({ benchmark: "tb2", task: { _verifierTimeoutSec: 900 }, env: {} }) >= HEAVY_RUNTIME_MIN_MS);
  ok("light explicit timeout applies", oracleBoundaryTimeoutMs({ benchmark: "arc", env: { OMEGA_ORG_ORACLE_WALL_MS: "1234" } }) === 1234);
  ok("heavy smoke explicit timeout can be small but bounded", oracleBoundaryTimeoutMs({ benchmark: "tb2", env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_ORACLE_TB2_WALL_MS: "2000" } }) >= 1000);

  const auditRows = [];
  const good = await runOracleBoundary({
    task: { benchmark: "arc", id: "ok" },
    candidates: [{ code: "x" }],
    oracle: async () => ({ ok: true, reason: "pass", by: "tester" }),
    env: { OMEGA_ORG_ORACLE_WALL_MS: "1000" },
    audit: (row) => auditRows.push(row),
    now: Date.now,
  });
  ok("passing oracle returns pass", good.ok === true && good.by === "tester");
  ok("start and finish audited", auditRows.some((r) => r.phase === "start") && auditRows.some((r) => r.phase === "finish"));

  const timeoutRows = [];
  const timed = await runOracleBoundary({
    task: { benchmark: "arc", id: "timeout" },
    candidates: [{ answer: "x" }],
    oracle: async () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 50)),
    env: { OMEGA_ORG_ORACLE_WALL_MS: "5" },
    audit: (row) => timeoutRows.push(row),
  });
  ok("timeout returns skip", timed.ok === false && timed.skipped === true && timed.oracleBoundaryTimedOut === true);
  ok("timeout audited", timeoutRows.some((r) => r.phase === "timeout"));

  const errorRows = [];
  const errored = await runOracleBoundary({
    task: { benchmark: "gaia", id: "err" },
    oracle: async () => { throw new Error("boom"); },
    env: { OMEGA_ORG_ORACLE_WALL_MS: "1000" },
    audit: (row) => errorRows.push(row),
  });
  ok("error returns skip", errored.ok === false && errored.skipped === true && /boom/.test(errored.reason));
  ok("error audited", errorRows.some((r) => r.phase === "error"));

  console.log("[oracle-boundary-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = (await runSelftest()) ? 0 : 1;
}
