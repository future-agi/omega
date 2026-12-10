// task-cell-artifact-policy - committee artifact handoff policy.
//
// A task-cell committee is only useful if it leaves a benchmark-gradeable
// artifact or an oracle-visible failure. This pure component decides when a
// finished heavy committee must synthesize an integrated artifact before the
// runtime yields to certification/rotation.
import { fileURLToPath } from "node:url";
import { isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";

export const TASK_CELL_ARTIFACT_POLICY_PROTOCOL = "omega-task-cell-artifact-policy/v0";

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

function pipelineRoles(pipeline) {
  return (Array.isArray(pipeline) ? pipeline : [])
    .map((p) => cleanId(typeof p === "string" ? p : (p && (p.roleId || p.id || p.name))))
    .filter(Boolean);
}

function completedRoleCount({ completedRoles = [], completed = 0, pipeline = [] } = {}) {
  const explicit = Math.floor(Number(completed));
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const seen = new Set((Array.isArray(completedRoles) ? completedRoles : []).map(cleanId).filter(Boolean));
  return seen.size || 0;
}

function artifactName(benchmark) {
  const b = cleanId(benchmark);
  if (b === "swe") return "one minimal unified diff patch";
  if (b === "tb2") return "one recreate bash script, patch, or live work-container handoff";
  if (b === "arc") return "one Python def solve(grid)";
  return "one benchmark-gradeable artifact";
}

export function taskCellArtifactDecision({
  benchmark = "",
  pipeline = [],
  completedRoles = [],
  completed = 0,
  candidateBefore = 0,
  candidateCount = 0,
  hasGradableCandidate = false,
  verifiedCandidateQueued = false,
  won = false,
  staffingStopReason = "",
  env = process.env,
} = {}) {
  const bench = cleanId(benchmark);
  const roles = pipelineRoles(pipeline);
  const roleCount = roles.length;
  const completedCount = completedRoleCount({ completedRoles, completed, pipeline });
  const enabled = envFlag(env, "OMEGA_ORG_CELL_ARTIFACT_GATE", true);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const producedAnyCandidate = Math.max(0, Math.floor(Number(candidateCount) || 0)) > Math.max(0, Math.floor(Number(candidateBefore) || 0));
  const pipelineComplete = roleCount > 0 && completedCount >= roleCount;
  const stoppedAtPipeline = /pipeline-complete|already-won|verified-candidate|candidate-after-required-roles/i.test(String(staffingStopReason || ""));

  const base = {
    protocol: TASK_CELL_ARTIFACT_POLICY_PROTOCOL,
    enabled,
    benchmark: bench,
    heavy,
    roles,
    completed: completedCount,
    roleCount,
    candidateBefore: Math.max(0, Math.floor(Number(candidateBefore) || 0)),
    candidateCount: Math.max(0, Math.floor(Number(candidateCount) || 0)),
    producedAnyCandidate,
    hasGradableCandidate: !!hasGradableCandidate,
    verifiedCandidateQueued: !!verifiedCandidateQueued,
    won: !!won,
    role: "integration_surgeon",
    artifactName: artifactName(bench),
  };

  if (!enabled) return { ...base, needsFinalizer: false, yieldToOracle: false, reason: "artifact-gate-disabled" };
  if (won) return { ...base, needsFinalizer: false, yieldToOracle: true, reason: "already-won" };
  if (!heavy) return { ...base, needsFinalizer: false, yieldToOracle: false, reason: "light-benchmark-no-artifact-gate" };
  if (hasGradableCandidate || verifiedCandidateQueued) {
    return { ...base, needsFinalizer: false, yieldToOracle: true, reason: "committee-has-gradable-artifact" };
  }
  if (!pipelineComplete && !stoppedAtPipeline) {
    return { ...base, needsFinalizer: false, yieldToOracle: false, reason: "committee-still-running" };
  }

  return {
    ...base,
    needsFinalizer: true,
    yieldToOracle: true,
    reason: producedAnyCandidate ? "committee-produced-nongradable-candidate" : "committee-complete-without-candidate",
  };
}

export function renderTaskCellArtifactInstruction(decision, { pipeline = [], roleOutcomes = [] } = {}) {
  if (!decision || decision.protocol !== TASK_CELL_ARTIFACT_POLICY_PROTOCOL) return "";
  const bench = cleanId(decision.benchmark);
  const roles = pipelineRoles(pipeline).length ? pipelineRoles(pipeline) : decision.roles || [];
  const outcomes = (Array.isArray(roleOutcomes) ? roleOutcomes : []).slice(-16).map((r) => {
    const role = cleanId(r && r.role) || "role";
    const status = r && r.ok ? "worked" : "no-artifact";
    const note = String((r && (r.finding || r.note || r.reason)) || "").replace(/\s+/g, " ").trim().slice(0, 180);
    return "- " + role + ": " + status + (note ? " - " + note : "");
  });
  const artifact = decision.artifactName || artifactName(bench);
  const benchLine = bench === "swe"
    ? "For SWE, output a valid unified diff patch. Prefer a small source patch over prose. If tests were not completed, still emit the best patch implied by the committee trace so the execution oracle can grade it."
    : bench === "tb2"
      ? "For TB2, output a recreate bash script or unified diff. If the shared container contains useful state, convert it into a reproducible script/diff instead of prose."
      : "Output the benchmark's exact candidate artifact shape.";
  return [
    "The task-cell committee has finished without a gradeable artifact.",
    "Integrate the whole committee's work into " + artifact + " now; do not continue open-ended diagnosis.",
    benchLine,
    roles.length ? "Committee roles: " + roles.join(" -> ") + "." : "",
    outcomes.length ? "Role outcomes:\n" + outcomes.join("\n") : "",
    "After this handoff, the runtime will yield to the execution oracle; an imperfect artifact is better than invisible work.",
  ].filter(Boolean).join("\n");
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[task-cell-artifact-policy-selftest] FAIL " + name);
    }
  };
  const pipeline = ["problem_framer", "code_localizer", "patch_surgeon", "test_runner"];
  const sweEmpty = taskCellArtifactDecision({ benchmark: "swe", pipeline, completedRoles: pipeline, candidateBefore: 0, candidateCount: 0, hasGradableCandidate: false, staffingStopReason: "pipeline-complete", env: {} });
  ok("finished SWE committee with no candidates forces finalizer", sweEmpty.needsFinalizer && sweEmpty.yieldToOracle && sweEmpty.reason === "committee-complete-without-candidate");
  const sweBad = taskCellArtifactDecision({ benchmark: "swe", pipeline, completed: 4, candidateBefore: 0, candidateCount: 1, hasGradableCandidate: false, env: {} });
  ok("nongradable heavy candidate still forces integration", sweBad.needsFinalizer && sweBad.reason === "committee-produced-nongradable-candidate");
  const swePatch = taskCellArtifactDecision({ benchmark: "swe", pipeline, completed: 4, candidateCount: 1, hasGradableCandidate: true, env: {} });
  ok("gradable patch yields without finalizer", !swePatch.needsFinalizer && swePatch.yieldToOracle);
  const tb2Mid = taskCellArtifactDecision({ benchmark: "tb2", pipeline, completed: 2, candidateCount: 0, env: {} });
  ok("incomplete heavy committee waits", !tb2Mid.needsFinalizer && !tb2Mid.yieldToOracle);
  const gaia = taskCellArtifactDecision({ benchmark: "gaia", pipeline, completed: 4, candidateCount: 0, env: {} });
  ok("light benchmark unaffected", !gaia.needsFinalizer && gaia.reason === "light-benchmark-no-artifact-gate");
  ok("render names artifact and roles", /unified diff patch/.test(renderTaskCellArtifactInstruction(sweEmpty, { pipeline })) && /problem_framer/.test(renderTaskCellArtifactInstruction(sweEmpty, { pipeline })));
  console.log("[task-cell-artifact-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
