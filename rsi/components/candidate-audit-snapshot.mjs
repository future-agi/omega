// candidate-audit-snapshot - bounded oracle-boundary candidate evidence.
//
// Checkpoints are for restart salvage and may be deleted after a clean oracle.
// This component creates a durable, size-bounded audit summary so proof tooling
// can inspect what the society actually submitted without depending on process
// lifetime or replaying a large artifact.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const CANDIDATE_AUDIT_SNAPSHOT_PROTOCOL = "omega-candidate-audit-snapshot/v0";

function text(value) {
  return String(value == null ? "" : value);
}

function sha256(value) {
  return createHash("sha256").update(text(value)).digest("hex");
}

function clip(value, maxChars) {
  const s = text(value).replace(/\r/g, "");
  const n = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (!n || s.length <= n) return s;
  return s.slice(0, n) + "\n...[truncated " + (s.length - n) + " chars]";
}

function basename(value) {
  const s = text(value).trim();
  if (!s) return "";
  return s.split(/[\\/]/).filter(Boolean).pop() || s;
}

function compactPathList(paths, maxItems = 8, maxChars = 120) {
  const out = [];
  const arr = Array.isArray(paths) ? paths : [];
  for (const p of arr) {
    const s = text(p).replace(/\0/g, "").trim();
    if (!s) continue;
    out.push(s.slice(0, maxChars));
    if (out.length >= maxItems) break;
  }
  return out;
}

function artifactKind(c) {
  if (!c || typeof c !== "object") return "empty";
  if (text(c.code).trim()) return "code";
  if (text(c.patch).trim()) return "patch";
  if (text(c.answer).trim()) return "answer";
  if (text(c.workContainer || c.tb2WorkContainer).trim()) return "work-container";
  return "metadata-only";
}

function artifactText(c) {
  if (!c || typeof c !== "object") return "";
  return text(c.code || c.patch || c.answer || "");
}

function candidateKey(c) {
  if (!c || typeof c !== "object") return "empty";
  const body = artifactText(c) || text(c.workContainer || c.tb2WorkContainer || c.by || "");
  return artifactKind(c) + ":" + sha256(body).slice(0, 16);
}

function summarizeWorkContainerProof(candidate) {
  const proof = candidate && typeof candidate === "object" ? candidate.workContainerArtifactProof : null;
  if (!proof || typeof proof !== "object") return null;
  const meaningfulPaths = compactPathList(proof.meaningfulPaths);
  const hiddenOraclePaths = compactPathList(proof.hiddenOraclePaths, 4);
  return {
    protocol: text(proof.protocol || "").slice(0, 80),
    ok: proof.ok === true,
    reason: text(proof.reason || "").replace(/\s+/g, " ").slice(0, 160),
    workdirBase: basename(proof.workdir || "").slice(0, 120),
    changedPathCount: Array.isArray(proof.changedPaths) ? proof.changedPaths.length : 0,
    meaningfulPathCount: Array.isArray(proof.meaningfulPaths) ? proof.meaningfulPaths.length : 0,
    hiddenOraclePathCount: Array.isArray(proof.hiddenOraclePaths) ? proof.hiddenOraclePaths.length : 0,
    meaningfulPaths,
    hiddenOraclePaths,
  };
}

function decrementKeyCount(counts, key) {
  const n = counts.get(key) || 0;
  if (n <= 0) return false;
  if (n === 1) counts.delete(key);
  else counts.set(key, n - 1);
  return true;
}

function isAcceptedCandidate(candidate, acceptedRefs, acceptedKeyCounts, hasAcceptedRefs) {
  if (candidate && typeof candidate === "object" && acceptedRefs.has(candidate)) {
    decrementKeyCount(acceptedKeyCounts, candidateKey(candidate));
    return true;
  }
  if (hasAcceptedRefs) return false;
  return decrementKeyCount(acceptedKeyCounts, candidateKey(candidate));
}

export function summarizeCandidate(candidate, options = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const kind = artifactKind(c);
  const body = artifactText(c);
  const maxExcerptChars = Math.max(0, Math.floor(Number(options.maxExcerptChars ?? 700)));
  const workContainer = text(c.workContainer || c.tb2WorkContainer || "");
  return {
    by: text(c.by || "unknown").slice(0, 120),
    note: text(c.note || "").slice(0, 160),
    kind,
    key: candidateKey(c),
    chars: body.length,
    sha256: body ? sha256(body) : "",
    excerpt: body ? clip(body, maxExcerptChars) : "",
    hasWorkContainer: !!workContainer,
    workContainerBase: workContainer ? basename(workContainer).slice(0, 160) : "",
    workContainerProof: summarizeWorkContainerProof(c),
    sweVerified: c.sweVerified === true,
    tb2Verified: c.tb2Verified === true,
    memorySeeded: c.memorySeeded === true || c.fromVerifiedMemory === true,
  };
}

export function buildCandidateAuditSnapshot({
  benchmark = "",
  taskId = "",
  candidates = [],
  acceptedCandidates = [],
  oracle = null,
  source = "oracle",
  maxCandidates = 24,
  maxExcerptChars = 700,
} = {}) {
  const all = Array.isArray(candidates) ? candidates : [];
  const accepted = Array.isArray(acceptedCandidates) ? acceptedCandidates : [];
  const acceptedObjects = accepted.filter((c) => c && typeof c === "object");
  const acceptedRefs = new WeakSet(acceptedObjects);
  const hasAcceptedRefs = acceptedObjects.length > 0;
  const acceptedKeyCounts = new Map();
  for (const c of accepted) {
    const key = candidateKey(c);
    acceptedKeyCounts.set(key, (acceptedKeyCounts.get(key) || 0) + 1);
  }
  const items = all.slice(0, Math.max(0, Math.floor(Number(maxCandidates) || 0))).map((c, index) => {
    const summary = summarizeCandidate(c, { maxExcerptChars });
    return { index, acceptedForOracle: isAcceptedCandidate(c, acceptedRefs, acceptedKeyCounts, hasAcceptedRefs), ...summary };
  });
  const kinds = {};
  for (const item of items) kinds[item.kind] = (kinds[item.kind] || 0) + 1;
  return {
    protocol: CANDIDATE_AUDIT_SNAPSHOT_PROTOCOL,
    source: text(source || "oracle").slice(0, 80),
    benchmark: text(benchmark).slice(0, 40),
    taskId: text(taskId).slice(0, 200),
    candidateCount: all.length,
    acceptedCount: accepted.length,
    omittedCount: Math.max(0, all.length - items.length),
    oracle: oracle ? {
      ok: oracle.ok === true,
      skipped: oracle.skipped === true,
      by: text(oracle.by || "").slice(0, 120),
      reason: text(oracle.reason || "").replace(/\s+/g, " ").slice(0, 500),
    } : null,
    kinds,
    candidates: items,
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[candidate-audit-snapshot-selftest] FAIL " + name);
    }
  };
  const patch = { by: "patch_surgeon", patch: "diff --git a/a b/a\n+fixed", note: "n" };
  const script = {
    by: "toolsmith",
    answer: "python build.py",
    workContainer: "/tmp/tb2/run-1",
    workContainerArtifactProof: {
      protocol: "omega-artifact-progress-guard/v0",
      ok: true,
      reason: "meaningful-workdir-change",
      workdir: "/app",
      changedPaths: ["/app/image.ppm", "/app/debug.log", "/tmp/noise"],
      meaningfulPaths: ["/app/image.ppm", "/app/debug.log"],
      hiddenOraclePaths: [],
    },
  };
  const snap = buildCandidateAuditSnapshot({
    benchmark: "tb2",
    taskId: "hard",
    candidates: [patch, script],
    acceptedCandidates: [script],
    oracle: { ok: false, reason: "failed tests" },
    maxExcerptChars: 8,
  });
  ok("protocol present", snap.protocol === CANDIDATE_AUDIT_SNAPSHOT_PROTOCOL);
  ok("counts candidates and accepted", snap.candidateCount === 2 && snap.acceptedCount === 1);
  ok("marks accepted candidate", snap.candidates[0].acceptedForOracle === false && snap.candidates[1].acceptedForOracle === true);
  ok("hashes and clips artifact", snap.candidates[0].sha256.length === 64 && snap.candidates[0].excerpt.includes("truncated"));
  ok("records work container basename only", snap.candidates[1].workContainerBase === "run-1");
  ok("records bounded work-container proof", snap.candidates[1].workContainerProof.ok === true && snap.candidates[1].workContainerProof.meaningfulPaths.includes("/app/image.ppm"));
  const shared0 = { by: "a", workContainer: "/tmp/tb2/shared" };
  const shared1 = { by: "b", workContainer: "/tmp/tb2/shared" };
  const shared = buildCandidateAuditSnapshot({ candidates: [shared0, shared1], acceptedCandidates: [shared1] });
  ok("shared work-container marks only accepted object", shared.candidates[0].acceptedForOracle === false && shared.candidates[1].acceptedForOracle === true);
  console.log("[candidate-audit-snapshot-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
