// candidate-postprocess-policy - defer candidate postprocessing until team integration.
//
// Candidate postprocessing includes early certification and triangulation. During a
// task-cell committee, those steps must not consume the first draft artifact before
// the remaining roles, mesh outcomes, finalizer, and repair lane have contributed.

export const CANDIDATE_POSTPROCESS_POLICY_PROTOCOL = "omega-candidate-postprocess-policy/v0";
export const CANDIDATE_PRODUCER_PROOF_POSTPROCESS_PROTOCOL = "omega-candidate-producer-proof-postprocess/v0";

const CERTIFY_SOURCE_RE = /(?:certify|oracle|checkpoint-restore|rsi-certify|pre-oracle)/i;
const ACTIVE_COMMITTEE_PHASES = new Set([
  "planned",
  "running",
  "waves",
  "candidate-handoff",
  "producer-proof",
  "finalizing",
  "artifact-gate",
  "repairing",
]);

function envDisabled(env = {}) {
  return env.OMEGA_ORG_CANDIDATE_POSTPROCESS_POLICY === "0" ||
    env.OMEGA_ORG_DEFER_CANDIDATE_POSTPROCESS_DURING_COMMITTEE === "0";
}

function summarizeCommittee(committee) {
  if (!committee || typeof committee !== "object") return null;
  return {
    active: !!committee.active,
    phase: String(committee.phase || ""),
    benchmark: String(committee.benchmark || ""),
    taskId: String(committee.taskId || ""),
    roleCount: Number(committee.roleCount || 0),
    candidateBefore: Number(committee.candidateBefore || 0),
  };
}

function isCertificationSource(source) {
  return CERTIFY_SOURCE_RE.test(String(source || ""));
}

function producerProofEnvDisabled(env = {}) {
  return env.OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_AUTO_SMOKE === "0" ||
    env.OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE === "0";
}

function producerProofMinCandidates(env = {}) {
  const n = Number(env.OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_MIN_CANDIDATES || 1);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
}

function envInt(env = {}, key = "", fallback = 0) {
  const n = Math.floor(Number(env[key]));
  return Number.isFinite(n) ? n : fallback;
}

function sameTaskAttempt(lastAttempt = {}, benchmark = "", taskId = "") {
  return lastAttempt &&
    String(lastAttempt.benchmark || "").toLowerCase() === String(benchmark || "").toLowerCase() &&
    String(lastAttempt.taskId || "") === String(taskId || "");
}

function unproductiveStructuralAttempt(lastAttempt = {}) {
  if (!lastAttempt || lastAttempt.producerProof === true || lastAttempt.candidateQueued === true) return false;
  const text = [
    lastAttempt.reason,
    lastAttempt.finding,
    lastAttempt.strength,
    lastAttempt.signature,
  ].filter(Boolean).join(" ").toLowerCase();
  return /strength=structural|structural-public-smoke|structural|candidatequeued=false/.test(text);
}

export function candidateProducerProofBackoffDecision({
  benchmark = "",
  taskId = "",
  candidateCount = 0,
  lastAttempt = null,
  nowMs = Date.now(),
  env = {},
} = {}) {
  const b = String(benchmark || "").toLowerCase();
  const count = Number(candidateCount || 0);
  const cooldownMs = Math.max(0, envInt(env, "OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_RETRY_COOLDOWN_MS", 90_000));
  const candidateDelta = Math.max(1, envInt(env, "OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_RETRY_CANDIDATE_DELTA", 3));
  const base = {
    protocol: CANDIDATE_PRODUCER_PROOF_POSTPROCESS_PROTOCOL,
    benchmark: b,
    taskId: String(taskId || ""),
    candidateCount: count,
    cooldownMs,
    candidateDelta,
    action: "run",
    reason: "no-backoff",
  };
  if (!lastAttempt || env.OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_BACKOFF === "0") return base;
  if (!sameTaskAttempt(lastAttempt, b, taskId)) return base;
  if (!unproductiveStructuralAttempt(lastAttempt)) return base;
  const ageMs = Math.max(0, Number(nowMs || 0) - Number(lastAttempt.tsMs || 0));
  const advancedBy = count - Number(lastAttempt.candidateCount || 0);
  if (ageMs < cooldownMs && advancedBy < candidateDelta) {
    return {
      ...base,
      action: "skip",
      reason: "recent-unproductive-structural-proof",
      ageMs,
      advancedBy,
      lastCandidateCount: Number(lastAttempt.candidateCount || 0),
      lastReason: String(lastAttempt.reason || "").slice(0, 180),
    };
  }
  return { ...base, ageMs, advancedBy };
}

export function candidatePostprocessDecision({ source = "candidate", benchmark = "", candidateCount = 0, committee = null, env = {} } = {}) {
  const committeeSummary = summarizeCommittee(committee);
  if (envDisabled(env)) {
    return {
      protocol: CANDIDATE_POSTPROCESS_POLICY_PROTOCOL,
      action: "run",
      reason: "policy-disabled",
      source: String(source || "candidate"),
      benchmark: String(benchmark || ""),
      candidateCount: Number(candidateCount || 0),
      committee: committeeSummary,
    };
  }
  if (!Number(candidateCount || 0)) {
    return {
      protocol: CANDIDATE_POSTPROCESS_POLICY_PROTOCOL,
      action: "run",
      reason: "no-candidates-existing-runtime-handles-skip",
      source: String(source || "candidate"),
      benchmark: String(benchmark || ""),
      candidateCount: 0,
      committee: committeeSummary,
    };
  }
  if (committeeSummary && committeeSummary.active && ACTIVE_COMMITTEE_PHASES.has(committeeSummary.phase) && !isCertificationSource(source)) {
    return {
      protocol: CANDIDATE_POSTPROCESS_POLICY_PROTOCOL,
      action: "defer",
      reason: "committee-active",
      source: String(source || "candidate"),
      benchmark: String(benchmark || ""),
      candidateCount: Number(candidateCount || 0),
      committee: committeeSummary,
    };
  }
  return {
    protocol: CANDIDATE_POSTPROCESS_POLICY_PROTOCOL,
    action: "run",
    reason: isCertificationSource(source) ? "certification-source" : "no-active-committee",
    source: String(source || "candidate"),
    benchmark: String(benchmark || ""),
    candidateCount: Number(candidateCount || 0),
    committee: committeeSummary,
  };
}

export function candidateProducerProofPostprocessDecision({
  source = "candidate",
  benchmark = "",
  candidateCount = 0,
  lastCandidateCount = 0,
  committee = null,
  producerVerified = false,
  won = false,
  inFlight = false,
  env = {},
} = {}) {
  const b = String(benchmark || "").toLowerCase();
  const committeeSummary = summarizeCommittee(committee);
  const count = Number(candidateCount || 0);
  const lastCount = Number(lastCandidateCount || 0);
  const minCandidates = producerProofMinCandidates(env);
  const base = {
    protocol: CANDIDATE_PRODUCER_PROOF_POSTPROCESS_PROTOCOL,
    source: String(source || "candidate"),
    benchmark: b,
    candidateCount: count,
    lastCandidateCount: lastCount,
    minCandidates,
    committee: committeeSummary,
  };
  if (producerProofEnvDisabled(env)) return { ...base, action: "skip", reason: "policy-disabled" };
  if (!(b === "tb2" || b === "swe")) return { ...base, action: "skip", reason: "unsupported-benchmark" };
  if (!committeeSummary || !committeeSummary.active || !ACTIVE_COMMITTEE_PHASES.has(committeeSummary.phase)) {
    return { ...base, action: "skip", reason: "no-active-committee" };
  }
  if (producerVerified) return { ...base, action: "skip", reason: "producer-proof-already-present" };
  if (won) return { ...base, action: "skip", reason: "task-already-won" };
  if (inFlight) return { ...base, action: "skip", reason: "producer-proof-in-flight" };
  if (count < minCandidates) return { ...base, action: "skip", reason: "not-enough-candidates" };
  if (count <= lastCount) return { ...base, action: "skip", reason: "candidate-count-not-advanced" };
  return { ...base, action: "run", reason: "committee-candidate-proof-ready" };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[candidate-postprocess-policy-selftest] FAIL " + name);
    }
  };
  const committee = { active: true, phase: "running", benchmark: "tb2", taskId: "hard", roleCount: 8, candidateBefore: 0 };
  ok("adapter candidate defers during committee", candidatePostprocessDecision({ source: "adapter-candidate", benchmark: "tb2", candidateCount: 1, committee }).action === "defer");
  ok("propose_solution defers during committee", candidatePostprocessDecision({ source: "propose_solution", benchmark: "swe", candidateCount: 2, committee }).action === "defer");
  ok("committee certification runs", candidatePostprocessDecision({ source: "cell-committee-certify", benchmark: "tb2", candidateCount: 8, committee }).action === "run");
  ok("disabled policy runs", candidatePostprocessDecision({ source: "adapter-candidate", benchmark: "tb2", candidateCount: 1, committee, env: { OMEGA_ORG_CANDIDATE_POSTPROCESS_POLICY: "0" } }).action === "run");
  ok("no committee runs", candidatePostprocessDecision({ source: "adapter-candidate", benchmark: "tb2", candidateCount: 1 }).action === "run");
  ok("finished committee runs", candidatePostprocessDecision({ source: "adapter-candidate", benchmark: "tb2", candidateCount: 1, committee: { ...committee, phase: "certifying" } }).action === "run");
  ok("producer proof runs during committee", candidateProducerProofPostprocessDecision({ source: "adapter-candidate", benchmark: "tb2", candidateCount: 1, committee }).action === "run");
  ok("producer proof respects min candidates", candidateProducerProofPostprocessDecision({ source: "adapter-candidate", benchmark: "tb2", candidateCount: 1, committee, env: { OMEGA_ORG_COMMITTEE_PRODUCER_PROOF_MIN_CANDIDATES: "2" } }).reason === "not-enough-candidates");
  ok("producer proof skips unchanged count", candidateProducerProofPostprocessDecision({ source: "adapter-candidate", benchmark: "swe", candidateCount: 3, lastCandidateCount: 3, committee }).reason === "candidate-count-not-advanced");
  ok("producer proof unsupported arc", candidateProducerProofPostprocessDecision({ source: "adapter-candidate", benchmark: "arc", candidateCount: 1, committee }).reason === "unsupported-benchmark");
  const lastStructural = {
    benchmark: "tb2",
    taskId: "hard",
    candidateCount: 8,
    tsMs: 1000,
    producerProof: false,
    candidateQueued: false,
    finding: "phase=committee-candidate-auto-smoke benchmark=tb2 strength=structural candidateQueued=false stderr=missing artifact",
  };
  ok("producer proof backs off repeated structural failure", candidateProducerProofBackoffDecision({ benchmark: "tb2", taskId: "hard", candidateCount: 9, lastAttempt: lastStructural, nowMs: 20_000 }).reason === "recent-unproductive-structural-proof");
  ok("producer proof backoff releases after candidate delta", candidateProducerProofBackoffDecision({ benchmark: "tb2", taskId: "hard", candidateCount: 11, lastAttempt: lastStructural, nowMs: 20_000 }).action === "run");
  ok("producer proof backoff releases after cooldown", candidateProducerProofBackoffDecision({ benchmark: "tb2", taskId: "hard", candidateCount: 9, lastAttempt: lastStructural, nowMs: 200_000 }).action === "run");
  ok("producer proof backoff ignores other tasks", candidateProducerProofBackoffDecision({ benchmark: "tb2", taskId: "other", candidateCount: 9, lastAttempt: lastStructural, nowMs: 20_000 }).action === "run");
  console.log("[candidate-postprocess-policy-selftest] " + pass + " pass / " + fail + " fail");
  if (fail) process.exitCode = 1;
}

if (process.argv.includes("--selftest")) runSelftest();
