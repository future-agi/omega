// candidate-artifact-repair - pre-oracle committee artifact synthesis.
//
// This component is deliberately oracle-free: it may combine public task text,
// role evidence, and already-submitted candidate artifacts into one stronger
// submission before pass@1 commitment, but it must not use oracle outcomes as
// a second attempt.
import { fileURLToPath } from "node:url";
import { isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";
import { tb2WorkContainerSemanticWeak } from "./tb2-work-container-quality.mjs";

export const CANDIDATE_ARTIFACT_REPAIR_PROTOCOL = "omega-candidate-artifact-repair/v0";

function clean(value, max = 1200) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim().slice(0, max);
}

function multiline(value, max = 4000) {
  return String(value == null ? "" : value).replace(/\r/g, "").trim().slice(0, max);
}

function normBenchmark(value) {
  const s = clean(value, 80).toLowerCase();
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

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback, min = 1, max = 64) {
  const n = Math.floor(Number(envValue(env, key)));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function candidateKind(candidate = {}) {
  if (candidate.patch != null && String(candidate.patch).trim()) return "patch";
  if (candidate.code != null && String(candidate.code).trim()) return "code";
  if (candidate.answer != null && String(candidate.answer).trim()) return "answer";
  if (candidate.workContainer || candidate.tb2WorkContainer) return "work-container";
  return "empty";
}

function isVerified(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const weakTb2 = c.tb2Verified === true && tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof);
  return c.sweVerified === true || (c.tb2Verified === true && !weakTb2) || c.arcTrainPass === true;
}

function candidateProof(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  return c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof || null;
}

function semanticQualityOf(candidate = {}) {
  const proof = candidateProof(candidate);
  return proof && typeof proof.semanticQuality === "object" ? proof.semanticQuality : null;
}

function semanticWeak(candidate = {}) {
  return tb2WorkContainerSemanticWeak(candidateProof(candidate));
}

function formatFileFacts(proof = null, maxFacts = 4) {
  const facts = proof && Array.isArray(proof.fileFacts) ? proof.fileFacts : [];
  return facts.slice(0, Math.max(0, maxFacts)).map((fact) => {
    const path = clean(fact && fact.path, 180);
    const bytes = Number(fact && fact.bytes);
    const lines = Number(fact && fact.lines);
    const sample = clean(fact && fact.sample, 420);
    return "- " + path
      + (Number.isFinite(bytes) ? " bytes=" + bytes : "")
      + (Number.isFinite(lines) ? " lines=" + lines : "")
      + (sample ? " sample=" + sample : "");
  });
}

function semanticRepairLines(candidates = []) {
  return (Array.isArray(candidates) ? candidates : []).map((candidate, index) => {
    const quality = semanticQualityOf(candidate);
    if (!quality || !semanticWeak(candidate)) return "";
    const proof = candidateProof(candidate);
    const by = clean(candidate && candidate.by, 80) || "member";
    const facts = formatFileFacts(proof, 3);
    return [
      "- candidate " + (index + 1) + " by " + by
        + ": reason=" + clean(quality.reason, 160)
        + " output=" + (Number(quality.outputCount) || 0)
        + " analysis=" + (Number(quality.analysisCount) || 0)
        + " durableSource=" + (Number(quality.durableSourceCount) || 0)
        + " materialSource=" + (Number(quality.materialSourceCount) || 0)
        + " shallowSource=" + (Number(quality.shallowSourceCount) || 0),
      facts.length ? facts.join("\n") : "",
    ].filter(Boolean).join("\n");
  }).filter(Boolean);
}

function candidateText(candidate = {}) {
  const kind = candidateKind(candidate);
  if (kind === "patch") return String(candidate.patch || "");
  if (kind === "code") return String(candidate.code || "");
  if (kind === "answer") return String(candidate.answer || "");
  if (kind === "work-container") {
    const proof = candidateProof(candidate);
    const quality = semanticQualityOf(candidate);
    const facts = formatFileFacts(proof, 4);
    return [
      "live work container: " + clean(candidate.workContainer || candidate.tb2WorkContainer, 240),
      quality ? "semanticQuality: ok=" + String(quality.ok === true)
        + " weak=" + String(semanticWeak(candidate))
        + " reason=" + clean(quality.reason, 160)
        + " outputCount=" + (Number(quality.outputCount) || 0)
        + " analysisCount=" + (Number(quality.analysisCount) || 0)
        + " durableSourceCount=" + (Number(quality.durableSourceCount) || 0)
        + " materialSourceCount=" + (Number(quality.materialSourceCount) || 0)
        + " shallowSourceCount=" + (Number(quality.shallowSourceCount) || 0) : "",
      facts.length ? "fileFacts:\n" + facts.join("\n") : "",
    ].filter(Boolean).join("\n");
  }
  return "";
}

function candidateRejectReason(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const quality = semanticQualityOf(c) || c.semanticQuality;
  const pieces = [
    clean(c.admissionReason || c.rejectReason || c.reason, 260),
    quality ? "semantic proof weak: " + clean(quality.reason, 220) : "",
    clean(c.applyStatus && (c.applyStatus.detail || c.applyStatus.reason), 320),
    clean(c.qualityStatus && c.qualityStatus.reason, 180),
    clean(c.pathStatus && c.pathStatus.reason, 180),
  ].filter(Boolean);
  return [...new Set(pieces)].join(" | ").slice(0, 900);
}

function roleOutcomeLines(roleOutcomes = []) {
  return (Array.isArray(roleOutcomes) ? roleOutcomes : []).slice(-16).map((r) => {
    const role = clean(r && r.role, 80) || "role";
    const status = r && r.ok ? "worked" : "incomplete";
    const artifact = r && r.artifactQueued ? " artifact=queued" : "";
    const finding = clean((r && (r.finding || r.note || r.reason)) || "", 420);
    return "- " + role + ": " + status + artifact + (finding ? " - " + finding : "");
  });
}

function proofFailureLines(roleOutcomes = []) {
  return (Array.isArray(roleOutcomes) ? roleOutcomes : []).slice(-24).map((r) => {
    if (!r || r.ok || r.producerProof === true || r.artifactQueued === true) return "";
    const signal = clean(r.finding || r.note || r.reason, 700);
    if (!signal) return "";
    if (!/(proof|verified|run_command|run_task_smoke|patchApplied|FAILED to apply|exitCode|stderr|smoke|test)/i.test(signal + " " + clean(r.requiredTool || "", 80))) return "";
    const role = clean(r.role, 80) || "producer-proof";
    const tool = clean(r.requiredTool, 80);
    return "- " + role + (tool ? " via " + tool : "") + ": " + signal;
  }).filter(Boolean);
}

export function summarizeCandidateArtifacts(candidates = [], { maxCandidates = 8, maxCharsPerCandidate = 900, disposition = "accepted" } = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  return list.slice(-Math.max(1, maxCandidates)).map((candidate, index) => {
    const kind = candidateKind(candidate);
    const by = clean(candidate && candidate.by, 80) || "member";
    const note = clean(candidate && candidate.note, 140);
    const rejectReason = disposition === "rejected" ? candidateRejectReason(candidate) : "";
    const text = multiline(candidateText(candidate), maxCharsPerCandidate);
    return {
      ordinal: index + 1,
      by,
      kind,
      disposition,
      note,
      rejectReason,
      chars: text.length,
      text,
    };
  }).filter((row) => row.kind !== "empty" && row.text);
}

function artifactInstruction(benchmark) {
  if (benchmark === "arc") return "Output one Python code block containing a complete def solve(grid).";
  if (benchmark === "swe") return "Output one minimal unified diff patch in a diff code block.";
  if (benchmark === "tb2") return "Output one complete recreate bash script in a bash code block or one unified diff patch in a diff code block. For work-container tasks, the artifact must create material task-local source/behavior, not only logs, disassembly, copied output, or skeleton files.";
  if (benchmark === "gaia" || benchmark === "finance") return "Output one final answer line with the minimum evidence/calculation needed to audit it.";
  return "Output one benchmark-gradeable artifact.";
}

function hasPriorRepair(candidates = []) {
  return (Array.isArray(candidates) ? candidates : []).some((c) => /candidate-artifact-repair/i.test(String(c && c.note || "")) || /candidate_repair_surgeon/i.test(String(c && c.by || "")));
}

function hasVerifiedCandidate(candidates = []) {
  return (Array.isArray(candidates) ? candidates : []).some((c) => isVerified(c));
}

export function candidateArtifactRepairDecision({
  benchmark = "",
  candidates = [],
  rejectedCandidates = [],
  roleOutcomes = [],
  taskBrief = "",
  meshTail = "",
  source = "pre-oracle",
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR", true);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const minCandidates = envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_MIN", heavy ? 2 : 3, 1, 16);
  const summaries = summarizeCandidateArtifacts(candidates, {
    maxCandidates: envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_MAX_CANDIDATES", 8, 1, 16),
    maxCharsPerCandidate: envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_CANDIDATE_CHARS", 900, 120, 4000),
    disposition: "accepted",
  });
  const rejectedSummaries = summarizeCandidateArtifacts(rejectedCandidates, {
    maxCandidates: envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_MAX_REJECTED", 8, 1, 24),
    maxCharsPerCandidate: envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_REJECTED_CHARS", 1100, 120, 5000),
    disposition: "rejected",
  });
  const repairInputs = [...summaries, ...rejectedSummaries];
  const repairable = ["arc", "tb2", "swe", "gaia", "finance", "general"].includes(bench);
  const alreadyRepaired = hasPriorRepair(candidates);
  const alreadyVerified = hasVerifiedCandidate(candidates);
  const proofFailures = proofFailureLines(roleOutcomes);
  const semanticWeakInputs = bench === "tb2" ? semanticRepairLines(candidates) : [];
  const semanticWeakCount = semanticWeakInputs.length;
  const hasSemanticWeakProofFailure = bench === "tb2" && (Array.isArray(roleOutcomes) ? roleOutcomes : [])
    .some((r) => /tb2-work-container-semantic-proof-weak|semantic-proof-weak/i.test(String((r && (r.finding || r.note || r.reason)) || "")));
  const semanticRepairReady = bench === "tb2" && (semanticWeakCount >= Math.min(minCandidates, 2) || (semanticWeakCount > 0 && hasSemanticWeakProofFailure));
  const proofFailureRepairReady = envFlag(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_ON_PROOF_FAILURE", true)
    && heavy
    && proofFailures.length > 0
    && repairInputs.length > 0;
  const shouldRepair = enabled && repairable && !alreadyVerified && !alreadyRepaired && (repairInputs.length >= minCandidates || semanticRepairReady || proofFailureRepairReady);
  return {
    protocol: CANDIDATE_ARTIFACT_REPAIR_PROTOCOL,
    enabled,
    benchmark: bench,
    source: clean(source, 120) || "pre-oracle",
    role: "candidate_repair_surgeon",
    heavy,
    repairable,
    shouldRepair,
    reason: !enabled
      ? "disabled"
      : alreadyVerified
        ? "verified-candidate-present"
        : alreadyRepaired
          ? "already-repaired"
          : !repairable
            ? "benchmark-not-repairable"
            : semanticRepairReady
              ? "semantic-weak-work-container-repair"
              : proofFailureRepairReady
                ? "producer-proof-failure-repair"
              : repairInputs.length < minCandidates
                ? "insufficient-candidates"
                : summaries.length
                  ? "multi-candidate-pre-oracle-repair"
                  : "rejected-artifact-pre-oracle-repair",
    candidateCount: Array.isArray(candidates) ? candidates.length : 0,
    rejectedCandidateCount: Array.isArray(rejectedCandidates) ? rejectedCandidates.length : 0,
    semanticWeakCount,
    semanticWeakInputs,
    hasSemanticWeakProofFailure,
    proofFailureRepairReady,
    summarizedCandidates: summaries,
    rejectedArtifacts: rejectedSummaries,
    repairInputCount: repairInputs.length,
    roleEvidence: roleOutcomeLines(roleOutcomes),
    proofFailures,
    taskBrief: multiline(taskBrief, envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_TASK_CHARS", 4500, 500, 12000)),
    meshTail: multiline(meshTail, envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_REPAIR_MESH_CHARS", 1600, 0, 8000)),
    artifactInstruction: artifactInstruction(bench),
  };
}

export function candidateArtifactEarlyRepairDecision({
  benchmark = "",
  candidates = [],
  rejectedCandidates = [],
  roleOutcomes = [],
  completed = 0,
  waveOrdinal = 0,
  lastRepairRejectedCount = 0,
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_EARLY_REPAIR", true);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const candidateCount = Array.isArray(candidates) ? candidates.length : 0;
  const rejectedCandidateCount = Array.isArray(rejectedCandidates) ? rejectedCandidates.length : 0;
  const roleEvidenceCount = (Array.isArray(roleOutcomes) ? roleOutcomes : [])
    .filter((r) => r && (r.ok || r.artifactQueued || r.finding || r.note || r.reason))
    .length;
  const completedCount = Math.max(Number(completed) || 0, roleEvidenceCount);
  const minRejected = envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_EARLY_REPAIR_MIN_REJECTED", heavy ? 2 : 3, 1, 16);
  const minRoles = envInt(env, "OMEGA_ORG_CANDIDATE_ARTIFACT_EARLY_REPAIR_MIN_ROLES", heavy ? 1 : 2, 1, 32);
  const alreadyRepaired = hasPriorRepair(candidates);
  const alreadyVerified = hasVerifiedCandidate(candidates);
  const noNewRejected = rejectedCandidateCount <= Math.max(0, Number(lastRepairRejectedCount) || 0);
  const shouldRepair = enabled
    && heavy
    && candidateCount === 0
    && !alreadyVerified
    && !alreadyRepaired
    && rejectedCandidateCount >= minRejected
    && completedCount >= minRoles
    && !noNewRejected;
  return {
    protocol: CANDIDATE_ARTIFACT_REPAIR_PROTOCOL,
    enabled,
    benchmark: bench,
    heavy,
    shouldRepair,
    reason: !enabled
      ? "disabled"
      : !heavy
        ? "not-heavy-runtime"
        : candidateCount > 0
          ? "candidate-present"
          : alreadyVerified
            ? "verified-candidate-present"
            : alreadyRepaired
              ? "already-repaired"
              : rejectedCandidateCount < minRejected
                ? "insufficient-rejected-artifacts"
                : completedCount < minRoles
                  ? "insufficient-role-evidence"
                  : noNewRejected
                    ? "no-new-rejected-artifacts"
                    : "early-rejected-artifact-repair",
    candidateCount,
    rejectedCandidateCount,
    lastRepairRejectedCount: Math.max(0, Number(lastRepairRejectedCount) || 0),
    completed: completedCount,
    roleEvidenceCount,
    minRejected,
    minRoles,
    waveOrdinal: Math.max(0, Number(waveOrdinal) || 0),
  };
}

export function candidateArtifactRepairSpec(plan = {}) {
  if (!plan || plan.protocol !== CANDIDATE_ARTIFACT_REPAIR_PROTOCOL || !plan.shouldRepair) return { instructions: "", prompt: "" };
  const candidateBlocks = (plan.summarizedCandidates || []).map((c) => [
    "Accepted candidate " + c.ordinal + " by " + c.by + " kind=" + c.kind + (c.note ? " note=" + c.note : ""),
    "```text",
    c.text,
    "```",
  ].join("\n"));
  const rejectedBlocks = (plan.rejectedArtifacts || []).map((c) => [
    "Rejected draft " + c.ordinal + " by " + c.by + " kind=" + c.kind + (c.note ? " note=" + c.note : ""),
    c.rejectReason ? "Rejected because: " + c.rejectReason : "Rejected before oracle by candidate admission.",
    "```text",
    c.text,
    "```",
  ].join("\n"));
  const roleEvidence = (plan.roleEvidence || []).length ? "ROLE EVIDENCE:\n" + plan.roleEvidence.join("\n") : "";
  const proofFailures = (plan.proofFailures || []).length ? [
    "PRODUCER PROOF FAILURES TO REPAIR:",
    ...plan.proofFailures,
    plan.benchmark === "swe"
      ? "If a patch failed to apply, regenerate the diff against the repository paths and current context shown in the candidates; do not copy the failed hunk unchanged."
      : "If a smoke proof failed, change the artifact so a public task-local check can pass; do not only restate the previous answer.",
  ].join("\n") : "";
  const semanticWeakness = (plan.semanticWeakInputs || []).length ? [
    "TB2 SEMANTIC WEAKNESS TO REPAIR:",
    "The previous work-container artifacts were rejected before oracle because they were not material deliverables.",
    "Do not submit only an image/output file, disassembly, copied logs, or a skeleton source file.",
    "Produce a complete recreate script or patch that builds material task-local source/behavior and verifies a public task-local check.",
    ...plan.semanticWeakInputs,
  ].join("\n") : "";
  const meshTail = plan.meshTail ? "RECENT TEAM CONTEXT:\n" + plan.meshTail : "";
  const instructions = [
    "You are the committee submission repair organ.",
    "Use only the public task text, role evidence, and candidate artifacts in the prompt.",
    "Do not use oracle results, answer keys, hidden tests, or benchmark-private solution files.",
    "Synthesize one stronger final submission; do not output analysis, ranking, or multiple alternatives.",
    plan.artifactInstruction,
  ].join(" ");
  const prompt = [
    "PRE-ORACLE CANDIDATE REPAIR (" + CANDIDATE_ARTIFACT_REPAIR_PROTOCOL + ")",
    "Goal: combine the best parts of the committee's drafts into one pass@1 submission before certification.",
    "Preserve every explicit task requirement, especially no-change/preservation constraints, interfaces, filenames, units, and output shape.",
    "Prefer targeted transformations over broad rewrites when the task asks to preserve clean inputs.",
    "",
    "TASK:",
    plan.taskBrief,
    roleEvidence,
    proofFailures,
    semanticWeakness,
    meshTail,
    candidateBlocks.length ? "ACCEPTED CANDIDATE ARTIFACTS:" : "",
    candidateBlocks.join("\n\n"),
    rejectedBlocks.length ? "REJECTED DRAFT ARTIFACTS (not gradeable yet; repair format/context before re-submitting):" : "",
    rejectedBlocks.join("\n\n"),
    "",
    "Now output the single repaired artifact in the required shape.",
  ].filter(Boolean).join("\n");
  return { instructions, prompt };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[candidate-artifact-repair-selftest] FAIL " + name);
    }
  };
  const cands = [
    { by: "problem_framer", answer: "```bash\ncat > /app/filter.py <<'PY'\nprint('a')\nPY\n```", note: "delegate-finalizer" },
    { by: "patch_surgeon", answer: "cat > /app/filter.py <<'PY'\nprint('b')\nPY", note: "delegate-finalizer" },
  ];
  const plan = candidateArtifactRepairDecision({ benchmark: "tb2", candidates: cands, taskBrief: "Remove scripts but leave clean HTML unchanged.", roleOutcomes: [{ role: "reviewer", ok: true, finding: "normalization risk" }], env: {} });
  ok("multi-candidate TB2 plans repair", plan.shouldRepair && plan.reason === "multi-candidate-pre-oracle-repair");
  const spec = candidateArtifactRepairSpec(plan);
  ok("spec carries preservation constraint", /Preserve every explicit task requirement/.test(spec.prompt) && /leave clean HTML unchanged/.test(spec.prompt));
  ok("spec is oracle-free", !/oracle results.*use/i.test(spec.prompt) && /Do not use oracle results/.test(spec.instructions));
  const repairAfterProofFailure = candidateArtifactRepairDecision({
    benchmark: "swe",
    candidates: [{ patch: "diff --git a/internal/x.go b/internal/x.go\n--- a/internal/x.go\n+++ b/internal/x.go\n@@ -1 +1 @@\n-a\n+b\n" }, { patch: "diff --git a/internal/y.go b/internal/y.go\n--- a/internal/y.go\n+++ b/internal/y.go\n@@ -1 +1 @@\n-a\n+b\n" }],
    roleOutcomes: [{ role: "test_runner", ok: false, producerProof: false, requiredTool: "run_command", finding: "phase=auto-swe-smoke exitCode=3 patchApplied=false verified=false candidateQueued=false | stderr=[run_command] WIP patch FAILED to apply (running would use unpatched code) — fix the diff" }],
    env: {},
  });
  const repairAfterProofFailureSpec = candidateArtifactRepairSpec(repairAfterProofFailure);
  ok("spec carries proof failure evidence", /PRODUCER PROOF FAILURES TO REPAIR/.test(repairAfterProofFailureSpec.prompt) && /patchApplied=false/.test(repairAfterProofFailureSpec.prompt));
  const singleSweProofFailure = candidateArtifactRepairDecision({
    benchmark: "swe",
    candidates: [{ patch: "diff --git a/internal/x.go b/internal/x.go\n--- a/internal/x.go\n+++ b/internal/x.go\n@@ -1 +1 @@\n-a\n+b\n" }],
    roleOutcomes: [{ role: "test_runner", ok: false, producerProof: false, requiredTool: "run_command", finding: "phase=auto-swe-smoke exitCode=1 patchApplied=true verified=false candidateQueued=false | stderr=pytest failed one public regression" }],
    env: {},
  });
  ok("single SWE candidate repairs after producer proof failure", singleSweProofFailure.shouldRepair && singleSweProofFailure.reason === "producer-proof-failure-repair" && singleSweProofFailure.proofFailureRepairReady);
  const repairAfterTb2SmokeFailure = candidateArtifactRepairDecision({
    benchmark: "tb2",
    candidates: cands,
    roleOutcomes: [{ role: "test_runner", ok: false, producerProof: false, requiredTool: "run_task_smoke", finding: "phase=committee-candidate-auto-smoke benchmark=tb2 exitCode=1 ok=false candidateQueued=false | diagnostic=stderr=bad ppm header: /app/image.ppm | stdout=producer image smoke start" }],
    env: {},
  });
  const repairAfterTb2SmokeFailureSpec = candidateArtifactRepairSpec(repairAfterTb2SmokeFailure);
  ok("spec carries TB2 smoke diagnostic evidence", /PRODUCER PROOF FAILURES TO REPAIR/.test(repairAfterTb2SmokeFailureSpec.prompt) && /bad ppm header/.test(repairAfterTb2SmokeFailureSpec.prompt));
  const singleTb2SmokeFailure = candidateArtifactRepairDecision({
    benchmark: "tb2",
    candidates: [cands[0]],
    roleOutcomes: [{ role: "test_runner", ok: false, producerProof: false, requiredTool: "run_task_smoke", finding: "phase=committee-candidate-auto-smoke benchmark=tb2 exitCode=1 ok=false candidateQueued=false | diagnostic=stderr=bad ppm header: /app/image.ppm" }],
    env: {},
  });
  ok("single TB2 candidate repairs after producer proof failure", singleTb2SmokeFailure.shouldRepair && singleTb2SmokeFailure.reason === "producer-proof-failure-repair" && singleTb2SmokeFailure.proofFailures.length === 1);
  const weakTb2Candidates = [
    {
      by: "test_runner",
      workContainer: "omega-tb2-work-path",
      workContainerArtifactProof: {
        ok: true,
        meaningfulPaths: ["/app/image.ppm", "/app/mystery.c", "/app/disasm.txt"],
        semanticQuality: {
          ok: false,
          weak: true,
          reason: "shallow-deliverable-source",
          outputCount: 1,
          analysisCount: 1,
          durableSourceCount: 1,
          materialSourceCount: 0,
          shallowSourceCount: 1,
        },
        fileFacts: [
          { path: "/app/mystery.c", bytes: 108, lines: 7, sample: "int main() { return 0; }" },
          { path: "/app/disasm.txt", bytes: 76787, lines: 1525, sample: "Disassembly of section .text" },
        ],
      },
    },
    {
      by: "toolsmith",
      workContainer: "omega-tb2-work-path",
      workContainerArtifactProof: {
        ok: true,
        meaningfulPaths: ["/app/image.ppm"],
        semanticQuality: {
          ok: false,
          weak: true,
          reason: "output-without-material-deliverable",
          outputCount: 1,
          materialSourceCount: 0,
        },
        fileFacts: [{ path: "/app/image.ppm", bytes: 4096, lines: 300, sample: "P3 80 60 255" }],
      },
    },
  ];
  const weakTb2Plan = candidateArtifactRepairDecision({
    benchmark: "tb2",
    candidates: weakTb2Candidates,
    roleOutcomes: [{ role: "test_runner", ok: false, requiredTool: "run_task_smoke", finding: "phase=auto-smoke-first | error=tb2-work-container-semantic-proof-weak" }],
    env: {},
  });
  const weakTb2Spec = candidateArtifactRepairSpec(weakTb2Plan);
  ok("semantic-weak TB2 containers trigger repair", weakTb2Plan.shouldRepair && weakTb2Plan.reason === "semantic-weak-work-container-repair" && weakTb2Plan.semanticWeakCount === 2);
  ok("semantic-weak prompt carries material obligation", /TB2 SEMANTIC WEAKNESS TO REPAIR/.test(weakTb2Spec.prompt) && /shallow-deliverable-source/.test(weakTb2Spec.prompt) && /material task-local source/.test(weakTb2Spec.prompt));
  const singleWeakTb2Plan = candidateArtifactRepairDecision({
    benchmark: "tb2",
    candidates: [weakTb2Candidates[0]],
    roleOutcomes: [{ role: "test_runner", ok: false, requiredTool: "run_task_smoke", finding: "phase=committee-candidate-auto-smoke | reason=tb2-work-container-semantic-proof-weak" }],
    env: {},
  });
  ok("single semantic-weak TB2 candidate repairs after proof failure", singleWeakTb2Plan.shouldRepair && singleWeakTb2Plan.reason === "semantic-weak-work-container-repair" && singleWeakTb2Plan.semanticWeakCount === 1 && singleWeakTb2Plan.hasSemanticWeakProofFailure);
  const singleWeakTb2NoProofFailure = candidateArtifactRepairDecision({
    benchmark: "tb2",
    candidates: [weakTb2Candidates[0]],
    roleOutcomes: [],
    env: {},
  });
  ok("single semantic-weak TB2 candidate waits without proof failure", !singleWeakTb2NoProofFailure.shouldRepair && singleWeakTb2NoProofFailure.reason === "insufficient-candidates");
  const rejectedOnly = candidateArtifactRepairDecision({
    benchmark: "swe",
    candidates: [],
    rejectedCandidates: [
      { by: "a", patch: "diff --git a/app.py b/app.py\n@@ bad\n", admissionReason: "swe patch apply failed", applyStatus: { detail: "error: corrupt patch at line 4" } },
      { by: "b", patch: "diff --git a/app.py b/app.py\n@@ stale\n", admissionReason: "swe patch apply failed", applyStatus: { detail: "error: patch does not apply" } },
    ],
    env: {},
  });
  const rejectedOnlySpec = candidateArtifactRepairSpec(rejectedOnly);
  ok("rejected-only drafts can trigger repair", rejectedOnly.shouldRepair && rejectedOnly.reason === "rejected-artifact-pre-oracle-repair" && /REJECTED DRAFT ARTIFACTS/.test(rejectedOnlySpec.prompt));
  ok("rejected reason is visible to repair", /corrupt patch/.test(rejectedOnlySpec.prompt) && /patch does not apply/.test(rejectedOnlySpec.prompt));
  ok("verified heavy candidate skips repair", candidateArtifactRepairDecision({ benchmark: "swe", candidates: [{ patch: "diff --git a/a b/a", sweVerified: true }, { patch: "diff --git a/b b/b" }], env: {} }).reason === "verified-candidate-present");
  ok("prior repair suppresses repeat", !candidateArtifactRepairDecision({ benchmark: "tb2", candidates: [...cands, { by: "candidate_repair_surgeon", answer: "x", note: "candidate-artifact-repair" }], env: {} }).shouldRepair);
  ok("single heavy candidate waits", candidateArtifactRepairDecision({ benchmark: "swe", candidates: [{ patch: "diff --git a/a b/a" }], env: {} }).reason === "insufficient-candidates");
  const earlyRepair = candidateArtifactEarlyRepairDecision({
    benchmark: "swe",
    candidates: [],
    rejectedCandidates: rejectedOnly.rejectedArtifacts || [
      { by: "a", patch: "diff --git a/app.py b/app.py\n@@ bad\n" },
      { by: "b", patch: "diff --git a/app.py b/app.py\n@@ stale\n" },
    ],
    roleOutcomes: [{ role: "patch_surgeon", ok: true, finding: "patch failed admission" }],
    completed: 1,
    waveOrdinal: 1,
    lastRepairRejectedCount: 0,
    env: {},
  });
  ok("early repair fires on new rejected heavy drafts", earlyRepair.shouldRepair && earlyRepair.reason === "early-rejected-artifact-repair");
  ok("early repair waits after same rejected drafts", candidateArtifactEarlyRepairDecision({
    benchmark: "swe",
    candidates: [],
    rejectedCandidates: [{ patch: "x" }, { patch: "y" }],
    roleOutcomes: [{ role: "patch_surgeon", ok: true, finding: "patch failed admission" }],
    lastRepairRejectedCount: 2,
    env: {},
  }).reason === "no-new-rejected-artifacts");
  ok("early repair skips when candidate exists", candidateArtifactEarlyRepairDecision({
    benchmark: "tb2",
    candidates: [{ answer: "```bash\necho ok\n```" }],
    rejectedCandidates: [{ answer: "bad" }, { answer: "stale" }],
    roleOutcomes: [{ role: "toolsmith", ok: true, finding: "candidate exists" }],
    env: {},
  }).reason === "candidate-present");
  console.log("[candidate-artifact-repair-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
