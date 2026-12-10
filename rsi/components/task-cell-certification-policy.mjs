// task-cell-certification-policy - close exploration once a heavy task cell has
// a gradeable artifact that should be proved/certified instead of inspected more.
//
// This component is intentionally pure. The runtime owns execution; this policy
// only says whether pending committee waves should yield to the existing
// producer-proof/artifact-repair/oracle path.

import { fileURLToPath } from "node:url";
import { isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";

export const TASK_CELL_CERTIFICATION_POLICY_PROTOCOL = "omega-task-cell-certification-policy/v0";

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

function count(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.max(0, n) : 0;
}

function specialistProducedWork(result) {
  if (!result || typeof result !== "object") return false;
  return !!(result.ok || result.admitted || result.reused || result.specialist);
}

export function taskCellCertificationDecision({
  benchmark = "",
  phase = "",
  candidateBefore = 0,
  candidateCount = 0,
  hasGradableCandidate = false,
  verifiedCandidateQueued = false,
  won = false,
  specialistResult = null,
  env = process.env,
} = {}) {
  const bench = cleanId(benchmark);
  const phaseId = cleanId(phase);
  const enabled = envFlag(env, "OMEGA_ORG_CELL_CERTIFICATION_HANDOFF", true);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const before = count(candidateBefore);
  const candidates = count(candidateCount);
  const producedAnyCandidate = candidates > before;
  const gradable = !!hasGradableCandidate || !!verifiedCandidateQueued;
  const specialistWork = specialistProducedWork(specialistResult);
  const base = {
    protocol: TASK_CELL_CERTIFICATION_POLICY_PROTOCOL,
    enabled,
    benchmark: bench,
    phase: phaseId,
    heavy,
    candidateBefore: before,
    candidateCount: candidates,
    producedAnyCandidate,
    hasGradableCandidate: !!hasGradableCandidate,
    verifiedCandidateQueued: !!verifiedCandidateQueued,
    specialistWork,
    closeWaves: false,
    certify: false,
  };

  if (!enabled) return { ...base, reason: "handoff-disabled" };
  if (won) return { ...base, closeWaves: true, certify: true, reason: "already-won" };
  if (!heavy) return { ...base, reason: "light-benchmark-no-handoff" };
  if (!producedAnyCandidate && !verifiedCandidateQueued) {
    return { ...base, reason: "no-new-candidate" };
  }
  if (!gradable) return { ...base, reason: "candidate-not-gradable" };
  if (verifiedCandidateQueued) {
    return { ...base, closeWaves: true, certify: true, reason: "verified-candidate-ready" };
  }
  if ((phaseId === "after_specialist" || phaseId === "specialist_gap") && specialistWork) {
    return { ...base, closeWaves: true, certify: true, reason: "specialist-produced-gradable-candidate" };
  }
  return { ...base, reason: "gradable-candidate-needs-committee-proof" };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-certification-policy-selftest] FAIL " + name);
    }
  };

  const specialistSwe = taskCellCertificationDecision({
    benchmark: "swe",
    phase: "after-specialist",
    candidateBefore: 0,
    candidateCount: 1,
    hasGradableCandidate: true,
    specialistResult: { ok: true, admitted: true },
    env: {},
  });
  ok("SWE specialist gradeable candidate closes waves", specialistSwe.closeWaves && specialistSwe.certify && specialistSwe.reason === "specialist-produced-gradable-candidate");

  const noCandidate = taskCellCertificationDecision({ benchmark: "swe", phase: "after-specialist", candidateBefore: 0, candidateCount: 0, hasGradableCandidate: false, specialistResult: { ok: true }, env: {} });
  ok("no candidate does not close waves", !noCandidate.closeWaves && noCandidate.reason === "no-new-candidate");

  const nongradable = taskCellCertificationDecision({ benchmark: "tb2", phase: "after-specialist", candidateBefore: 0, candidateCount: 1, hasGradableCandidate: false, specialistResult: { ok: true }, env: {} });
  ok("nongradable candidate waits", !nongradable.closeWaves && nongradable.reason === "candidate-not-gradable");

  const verified = taskCellCertificationDecision({ benchmark: "tb2", phase: "after-wave", candidateBefore: 0, candidateCount: 1, verifiedCandidateQueued: true, env: {} });
  ok("verified candidate closes waves", verified.closeWaves && verified.reason === "verified-candidate-ready");

  const light = taskCellCertificationDecision({ benchmark: "gaia", phase: "after-specialist", candidateBefore: 0, candidateCount: 1, hasGradableCandidate: true, specialistResult: { ok: true }, env: {} });
  ok("light benchmark unaffected", !light.closeWaves && light.reason === "light-benchmark-no-handoff");

  const disabled = taskCellCertificationDecision({ benchmark: "swe", phase: "after-specialist", candidateBefore: 0, candidateCount: 1, hasGradableCandidate: true, specialistResult: { ok: true }, env: { OMEGA_ORG_CELL_CERTIFICATION_HANDOFF: "0" } });
  ok("env disables handoff", !disabled.closeWaves && disabled.reason === "handoff-disabled");

  console.log("[task-cell-certification-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
