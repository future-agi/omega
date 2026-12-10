// candidate-oracle-readiness - oracle-free quality signal before pass@1 grading.
//
// This component does not grade a task and does not select by oracle feedback. It
// classifies the candidate set immediately before the execution oracle so Matrix
// can distinguish "real verified artifact" from "timeout/finalizer fallback was
// the only thing available".

import { fileURLToPath } from "node:url";
import { candidatePatchNonvacuity } from "./candidate-patch-nonvacuity.mjs";
import { tb2WorkContainerSemanticWeak } from "./tb2-work-container-quality.mjs";

export const CANDIDATE_ORACLE_READINESS_PROTOCOL = "omega-candidate-oracle-readiness/v0";

function clean(value) {
  return String(value == null ? "" : value).trim();
}

function normBenchmark(value) {
  const s = clean(value).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  return s || "general";
}

function isHeavy(benchmark) {
  const b = normBenchmark(benchmark);
  return b === "tb2" || b === "swe";
}

function candidateKind(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  if (clean(c.patch)) return "patch";
  if (clean(c.code)) return "code";
  if (clean(c.answer)) return "answer";
  if (clean(c.workContainer || c.tb2WorkContainer)) return "work-container";
  return "empty";
}

function isVerified(candidate = {}, benchmark = "general") {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const weakTb2 = c.tb2Verified === true && tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof);
  const weakSwe = normBenchmark(benchmark) === "swe" && c.sweVerified === true && clean(c.patch) && candidatePatchNonvacuity(c).ok === false;
  return (c.sweVerified === true && !weakSwe) || (c.tb2Verified === true && !weakTb2) || c.arcTrainPass === true;
}

function noteOf(candidate = {}) {
  return clean(candidate && candidate.note);
}

function noteMatches(candidate, pattern) {
  return pattern.test(noteOf(candidate));
}

export function summarizeOracleReadinessCandidates(candidates = [], options = {}) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  const benchmark = normBenchmark(options.benchmark);
  const summary = {
    total: list.length,
    gradable: 0,
    verified: 0,
    patch: 0,
    code: 0,
    answer: 0,
    workContainer: 0,
    timeoutDerived: 0,
    fallbackDerived: 0,
    finalizerDerived: 0,
    repairDerived: 0,
  };
  for (const c of list) {
    const kind = candidateKind(c);
    if (kind !== "empty") summary.gradable += 1;
    if (isVerified(c, benchmark)) summary.verified += 1;
    if (kind === "patch") summary.patch += 1;
    else if (kind === "code") summary.code += 1;
    else if (kind === "answer") summary.answer += 1;
    else if (kind === "work-container") summary.workContainer += 1;
    if (noteMatches(c, /timeout|soft-wall|member-wall/i)) summary.timeoutDerived += 1;
    if (noteMatches(c, /fallback|work-container/i)) summary.fallbackDerived += 1;
    if (noteMatches(c, /finalizer|delegate-output|delegate-finalizer/i)) summary.finalizerDerived += 1;
    if (noteMatches(c, /candidate-artifact-repair|candidate_repair_surgeon/i) || /candidate_repair_surgeon/i.test(clean(c.by))) summary.repairDerived += 1;
  }
  return summary;
}

export function restoredCandidateProducerProofState({ benchmark = "general", taskId = "", candidates = [] } = {}) {
  const b = normBenchmark(benchmark);
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  const state = {
    benchmark: b,
    taskId: clean(taskId),
    sweProducerVerified: false,
    tb2ProducerVerified: false,
    verifiedCount: 0,
  };
  for (const c of list) {
    if (isVerified(c, b)) state.verifiedCount += 1;
    if (b === "swe" && c && c.sweVerified === true && clean(c.patch) && candidatePatchNonvacuity(c).ok === true) {
      state.sweProducerVerified = true;
    }
    if (b === "tb2" && c && c.tb2Verified === true && clean(c.workContainer || c.tb2WorkContainer) && !tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof)) {
      state.tb2ProducerVerified = true;
    }
  }
  return state;
}

export function candidateOracleReadiness({
  benchmark = "general",
  candidates = [],
  selectedCandidates = [],
  env = {},
} = {}) {
  const b = normBenchmark(benchmark);
  const all = summarizeOracleReadinessCandidates(candidates, { benchmark: b });
  const selected = summarizeOracleReadinessCandidates(selectedCandidates, { benchmark: b });
  const heavy = isHeavy(b);
  const failClosed = env.OMEGA_ORG_CANDIDATE_ORACLE_READINESS_FAIL_CLOSED === "1";
  let status = "ready";
  let reason = "gradeable-candidate-present";
  if (selected.verified > 0) {
    status = "verified";
    reason = "selected-candidate-has-producer-execution-proof";
  } else if (selected.gradable === 0) {
    status = "malformed";
    reason = "no-selected-gradable-candidate";
  } else if (heavy && selected.repairDerived > 0 && all.timeoutDerived > 0 && all.verified === 0) {
    status = "repair-from-timeout-artifacts";
    reason = "selected-repair-derived-from-unverified-timeout-artifacts";
  } else if (heavy && all.timeoutDerived > 0 && all.verified === 0) {
    status = "timeout-unverified";
    reason = "only-unverified-timeout-or-fallback-heavy-artifacts";
  } else if (heavy && all.verified === 0) {
    status = "unverified-heavy-artifact";
    reason = "heavy-benchmark-candidate-has-no-producer-execution-proof";
  }
  const action = failClosed && heavy && status !== "verified" && status !== "repair-from-timeout-artifacts" ? "block" : (status === "verified" || status === "ready" ? "grade" : "warn");
  const feedback = status === "verified"
    ? "Producer-side execution proof exists; continue to oracle."
    : b === "swe"
    ? "Before proposing the final patch, a role should run run_command with the patch applied and a real test runner passing."
    : b === "tb2"
    ? "Before relying on repair/finalizer artifacts, a role should mutate the live work container or produce a recreate script early enough for verification."
    : "Candidate is gradeable but lacks producer-side execution proof.";
  return {
    protocol: CANDIDATE_ORACLE_READINESS_PROTOCOL,
    benchmark: b,
    action,
    status,
    reason,
    all,
    selected,
    feedback,
  };
}

// A producer that cannot establish a gradeable, verified heavy artifact has
// exhausted its attempt. That is a zero-reward solver outcome, not unavailable
// benchmark infrastructure. Keeping `skipped:false` prevents readiness gating
// from laundering an agent failure into an unscored retry.
export function candidateReadinessBlockedVerdict(readiness = {}) {
  return {
    ok: false,
    skipped: false,
    reason: "candidate-readiness blocked oracle: " + String(readiness.reason || readiness.status || "unverified heavy artifact").slice(0, 180),
    candidateReadiness: readiness,
    officialAligned: false,
    officialMetric: "pre-oracle-candidate-readiness-fail",
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[candidate-oracle-readiness-selftest] FAIL " + name);
    }
  };

  const verified = candidateOracleReadiness({
    benchmark: "swe",
    candidates: [{ by: "engineer", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1,2 +1,2 @@\n def run(flag):\n-    return flag\n+    return not flag\n", sweVerified: true }],
    selectedCandidates: [{ by: "engineer", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1,2 +1,2 @@\n def run(flag):\n-    return flag\n+    return not flag\n", sweVerified: true }],
  });
  ok("verified candidate grades", verified.status === "verified" && verified.action === "grade");

  const restoredSwe = restoredCandidateProducerProofState({
    benchmark: "swe",
    taskId: "swe-1",
    candidates: [{ by: "engineer", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1,2 +1,2 @@\n def run(flag):\n-    return flag\n+    return not flag\n", sweVerified: true }],
  });
  ok("restored SWE producer proof marker survives checkpoint", restoredSwe.sweProducerVerified && restoredSwe.verifiedCount === 1);

  const dummySweVerified = candidateOracleReadiness({
    benchmark: "swe",
    candidates: [{ by: "engineer", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1 +1,2 @@\n def run():\n+    # dummy comment\n", sweVerified: true, note: "Dummy patch to unblock workflow" }],
    selectedCandidates: [{ by: "engineer", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1 +1,2 @@\n def run():\n+    # dummy comment\n", sweVerified: true, note: "Dummy patch to unblock workflow" }],
    env: { OMEGA_ORG_CANDIDATE_ORACLE_READINESS_FAIL_CLOSED: "1" },
  });
  ok("dummy sweVerified patch is not readiness verified", dummySweVerified.status === "unverified-heavy-artifact" && dummySweVerified.action === "block");

  const restoredDummy = restoredCandidateProducerProofState({
    benchmark: "swe",
    taskId: "swe-1",
    candidates: [{ patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1 +1,2 @@\n def run():\n+    # dummy comment\n", sweVerified: true, note: "Dummy patch to unblock workflow" }],
  });
  ok("restored dummy SWE proof does not restore marker", !restoredDummy.sweProducerVerified && restoredDummy.verifiedCount === 0);

  const restoredTb2 = restoredCandidateProducerProofState({
    benchmark: "tb2",
    taskId: "tb2-1",
    candidates: [{ workContainer: "omega-tb2-work-x", tb2Verified: true, workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, weak: false } } }],
  });
  ok("restored TB2 producer proof marker survives checkpoint", restoredTb2.tb2ProducerVerified && restoredTb2.verifiedCount === 1);

  const restoredWeakTb2 = restoredCandidateProducerProofState({
    benchmark: "tb2",
    taskId: "tb2-1",
    candidates: [{ workContainer: "omega-tb2-work-x", tb2Verified: true, workContainerArtifactProof: { ok: true, semanticQuality: { ok: false, weak: true, reason: "shallow-deliverable-source" } } }],
  });
  ok("restored weak TB2 proof does not restore marker", !restoredWeakTb2.tb2ProducerVerified && restoredWeakTb2.verifiedCount === 0);

  const timeoutRepair = candidateOracleReadiness({
    benchmark: "tb2",
    candidates: [
      { by: "reviewer", answer: "cat > /app/x <<'EOF'\nEOF", note: "delegate-finalizer:delegate-soft-timeout" },
      { by: "candidate_repair_surgeon", answer: "cat > /app/x <<'EOF'\nEOF", note: "candidate-artifact-repair:cell-committee-certify" },
    ],
    selectedCandidates: [{ by: "candidate_repair_surgeon", answer: "cat > /app/x <<'EOF'\nEOF", note: "candidate-artifact-repair:cell-committee-certify" }],
  });
  ok("timeout repair warns", timeoutRepair.status === "repair-from-timeout-artifacts" && timeoutRepair.action === "warn");

  const timeoutRepairFailClosed = candidateOracleReadiness({
    benchmark: "tb2",
    candidates: [
      { by: "reviewer", answer: "cat > /app/x <<'EOF'\nEOF", note: "delegate-finalizer:delegate-soft-timeout" },
      { by: "candidate_repair_surgeon", answer: "cat > /app/x <<'EOF'\nEOF", note: "candidate-artifact-repair:cell-committee-certify" },
    ],
    selectedCandidates: [{ by: "candidate_repair_surgeon", answer: "cat > /app/x <<'EOF'\nEOF", note: "candidate-artifact-repair:cell-committee-certify" }],
    env: { OMEGA_ORG_CANDIDATE_ORACLE_READINESS_FAIL_CLOSED: "1" },
  });
  ok("timeout repair does not block even in fail closed", timeoutRepairFailClosed.status === "repair-from-timeout-artifacts" && timeoutRepairFailClosed.action === "warn");

  const failClosed = candidateOracleReadiness({
    benchmark: "tb2",
    candidates: [{ by: "reviewer", workContainer: "omega-tb2-work", note: "delegate-soft-timeout-work-container" }],
    selectedCandidates: [{ by: "reviewer", workContainer: "omega-tb2-work", note: "delegate-soft-timeout-work-container" }],
    env: { OMEGA_ORG_CANDIDATE_ORACLE_READINESS_FAIL_CLOSED: "1" },
  });
  ok("optional fail closed blocks heavy unverified", failClosed.action === "block");
  const blockedVerdict = candidateReadinessBlockedVerdict(failClosed);
  ok("blocked heavy readiness is a fail, never a skip", blockedVerdict.ok === false && blockedVerdict.skipped === false && blockedVerdict.officialAligned === false && blockedVerdict.officialMetric === "pre-oracle-candidate-readiness-fail");

  const light = candidateOracleReadiness({
    benchmark: "gaia",
    candidates: [{ by: "answerer", answer: "42" }],
    selectedCandidates: [{ by: "answerer", answer: "42" }],
  });
  ok("light answer grades", light.status === "ready" && light.action === "grade");

  console.log("[candidate-oracle-readiness-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
