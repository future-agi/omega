// cell-staffing-policy - stop/continue policy for task-cell committee execution.
//
// Planning a committee is not enough. This pure policy prevents heavy task
// cells from collapsing after the first queued artifact: SWE/TB2 should still
// run verifier/reviewer/tool/memory roles before pass@1 certification unless the
// task is already externally won.

import { fileURLToPath } from "node:url";
import { isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";

export const CELL_STAFFING_POLICY_PROTOCOL = "omega-cell-staffing-policy/v0";

function cleanId(value) {
  return String(value == null ? "" : value).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback, min = 1, max = 128) {
  const n = Math.floor(Number(envValue(env, key)));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function benchmarkEnvKey(benchmark, suffix) {
  const b = cleanId(benchmark).toUpperCase();
  return b ? "OMEGA_ORG_CELL_STAFFING_" + b + "_" + suffix : "";
}

function pipelineLength(pipeline) {
  return Array.isArray(pipeline) ? pipeline.filter(Boolean).length : 0;
}

function benchInt(env, benchmark, suffix, fallback, min = 1, max = 128) {
  const specific = benchmarkEnvKey(benchmark, suffix);
  return envInt(env, specific, envInt(env, "OMEGA_ORG_CELL_STAFFING_" + suffix, fallback, min, max), min, max);
}

export function minimumCommitteeRolesToStaff({ benchmark = "", pipeline = [], env = process.env } = {}) {
  const bench = cleanId(benchmark);
  const len = pipelineLength(pipeline);
  if (!len) return 0;
  const heavy = isHeavyRuntimeBenchmark(bench);
  const fallback = heavy ? Math.min(len, 8) : 1;
  return Math.min(len, benchInt(env, bench, "MIN_ROLES", fallback, 1, Math.max(1, len)));
}

export function cellStaffingDecision({
  benchmark = "",
  pipeline = [],
  roleIndex = -1,
  roleId = "",
  won = false,
  candidateQueued = false,
  verifiedCandidateQueued = false,
  env = process.env,
} = {}) {
  const bench = cleanId(benchmark);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const len = pipelineLength(pipeline);
  const completed = Math.max(0, Math.floor(Number(roleIndex) || 0) + 1);
  const minRoles = minimumCommitteeRolesToStaff({ benchmark: bench, pipeline, env });
  if (won) {
    return { protocol: CELL_STAFFING_POLICY_PROTOCOL, stop: true, reason: "already-won", completed, minRoles, roleId: cleanId(roleId) };
  }
  if (completed < minRoles) {
    return { protocol: CELL_STAFFING_POLICY_PROTOCOL, stop: false, reason: "minimum-heavy-committee-not-staffed", completed, minRoles, roleId: cleanId(roleId) };
  }
  if (heavy && envFlag(env, "OMEGA_ORG_CELL_STAFFING_FULL_HEAVY_PIPELINE", true) && completed < len) {
    return { protocol: CELL_STAFFING_POLICY_PROTOCOL, stop: false, reason: "finish-heavy-pipeline", completed, minRoles, roleId: cleanId(roleId) };
  }
  const stopOnVerified = envFlag(env, "OMEGA_ORG_CELL_STAFFING_STOP_ON_VERIFIED", true);
  if (verifiedCandidateQueued && stopOnVerified) {
    return { protocol: CELL_STAFFING_POLICY_PROTOCOL, stop: true, reason: "verified-candidate-after-required-roles", completed, minRoles, roleId: cleanId(roleId) };
  }
  const stopOnAnyCandidate = envFlag(env, "OMEGA_ORG_CELL_STAFFING_STOP_ON_CANDIDATE", !heavy);
  if (candidateQueued && stopOnAnyCandidate) {
    return { protocol: CELL_STAFFING_POLICY_PROTOCOL, stop: true, reason: "candidate-after-required-roles", completed, minRoles, roleId: cleanId(roleId) };
  }
  return {
    protocol: CELL_STAFFING_POLICY_PROTOCOL,
    stop: completed >= len,
    reason: completed >= len ? "pipeline-complete" : "continue",
    completed,
    minRoles,
    roleId: cleanId(roleId),
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass += 1; else { fail += 1; console.error("[cell-staffing-policy-selftest] FAIL " + name); } };
  const heavyPipeline = ["problem_framer", "code_localizer", "dependency_mechanic", "toolsmith", "memory_curator", "patch_surgeon", "test_runner", "reviewer"];
  ok("heavy defaults to eight roles", minimumCommitteeRolesToStaff({ benchmark: "swe", pipeline: heavyPipeline, env: {} }) === 8);
  ok("heavy does not stop on early candidate", cellStaffingDecision({ benchmark: "swe", pipeline: heavyPipeline, roleIndex: 2, candidateQueued: true, verifiedCandidateQueued: true, env: {} }).stop === false);
  ok("heavy completes full pipeline before stopping", cellStaffingDecision({ benchmark: "swe", pipeline: heavyPipeline, roleIndex: 7, candidateQueued: true, verifiedCandidateQueued: true, env: {} }).stop === true);
  ok("won stops immediately", cellStaffingDecision({ benchmark: "tb2", pipeline: heavyPipeline, roleIndex: 0, won: true, env: {} }).reason === "already-won");
  ok("light can stop after candidate", cellStaffingDecision({ benchmark: "gaia", pipeline: ["problem_framer", "reviewer"], roleIndex: 0, candidateQueued: true, env: {} }).stop === true);
  ok("env can require fewer heavy roles", minimumCommitteeRolesToStaff({ benchmark: "tb2", pipeline: heavyPipeline, env: { OMEGA_ORG_CELL_STAFFING_TB2_MIN_ROLES: "4" } }) === 4);
  console.log("[cell-staffing-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
