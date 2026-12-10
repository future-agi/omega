// candidate-submission-quality - oracle-free pass@1 candidate ranking.
//
// The ranking may not peek at oracle outcomes. It only scores artifact shape and
// producer-side execution evidence so the society submits a real artifact rather
// than the last timeout/finalizer chatter candidate.
import { fileURLToPath } from "node:url";
import { candidatePatchNonvacuity } from "./candidate-patch-nonvacuity.mjs";
import { tb2WorkContainerSemanticWeak } from "./tb2-work-container-quality.mjs";

export const CANDIDATE_SUBMISSION_QUALITY_PROTOCOL = "omega-candidate-submission-quality/v0";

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

export function looksLikeToolChatter(value) {
  const s = clean(value);
  if (!s) return false;
  return /‹[^›]{0,80}(terminal|ddg_|gandalf_|tag:|function-call|tool_call)/i.test(s) ||
    /^(done|ready|complete|completed)(:|$)/i.test(s) ||
    /^<[^>]+>\s*\(/.test(s) ||
    /\b(as an ai|i cannot|i can't|sorry)\b/i.test(s);
}

export function looksLikeExecutableScript(value) {
  const s = clean(value);
  if (!s || looksLikeToolChatter(s)) return false;
  if (/^```/.test(s)) return false;
  const starts = /^(#!|set\s+-|python3?|node|bash|sh|cat|printf|echo|sed|awk|perl|ruby|cp|mv|mkdir|touch|chmod|pip|npm|uv|pytest|make|gcc|g\+\+|go|cargo|git|patch)\b/i.test(s);
  const shell = /(\n|;|&&|\|\||<<|>\s*[^=]|\$\(|`)/.test(s);
  return starts || shell;
}

function tb2MeaningfulLines(value) {
  return clean(value)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/^#/.test(line) && !/^set\s+-[a-zA-Z]+$/.test(line));
}

export function isDiagnosticOnlyTb2Script(value) {
  const lines = tb2MeaningfulLines(value);
  if (!lines.length) return true;
  const diagnostic = /^(?:sudo\s+)?(?:ls|pwd|find|cat|grep|rg|head|tail|tree|whoami|id|env|printenv|which|whereis|stat|file|du|df|ps|top|pytest|true|false)\b/i;
  const printOnly = /^(?:python3?|node|ruby|perl)\s+-(?:c|e)\s+['"]?\s*(?:print|console\.log|puts)\b/i;
  return lines.every((line) => {
    const stripped = line.replace(/^timeout\s+\S+\s+/, "").replace(/^bash\s+-lc\s+['"]?/, "");
    return diagnostic.test(stripped) || printOnly.test(stripped) || looksLikeToolChatter(stripped);
  });
}

export function isLikelyTb2ScriptArtifact(value) {
  const s = clean(value);
  if (!looksLikeExecutableScript(s)) return false;
  if (isDiagnosticOnlyTb2Script(s)) return false;
  const stateChanging =
    /\b(?:apt-get|apt|apk|yum|dnf|pip|npm|pnpm|yarn|uv|git\s+clone|curl|wget|tar|unzip|make|cmake|gcc|g\+\+|go\s+(?:build|install|test)|cargo\s+(?:build|install|test)|patch|diff|cp|mv|mkdir|touch|chmod|chown|rm|ln|install|service|systemctl|docker)\b/i.test(s) ||
    /(?:^|\n)\s*(?:cat|tee)\s+>|(?:printf|echo)\b[\s\S]{0,120}>|sed\s+-i|perl\b[^\n]*\s-pi/i.test(s);
  const embeddedProgram = /\bpython3?\b[\s\S]{0,80}(?:<<|open\(|write\(|pathlib|shutil|subprocess)|\bnode\b[\s\S]{0,80}(?:<<|writeFile|fs\.)/i.test(s);
  return stateChanging || embeddedProgram;
}

export function swePatchTouchedPaths(patch = "") {
  const out = [];
  for (const line of String(patch || "").split("\n")) {
    let p = "";
    const plus = line.match(/^\+\+\+\s+(?:b\/)?(.+?)\s*$/);
    if (plus) p = plus[1];
    if (!p) {
      const diff = line.match(/^diff\s+--git\s+a\/(.+?)\s+b\/(.+?)\s*$/);
      if (diff) p = diff[2];
    }
    p = clean(p).replace(/^"(.+)"$/, "$1");
    if (!p || p === "/dev/null" || p.includes("..") || p.startsWith("/")) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

export function isLikelySweTestPath(path = "") {
  const p = clean(path).replace(/\\/g, "/");
  if (!p) return false;
  const lower = p.toLowerCase();
  const parts = lower.split("/").filter(Boolean);
  const base = parts[parts.length - 1] || lower;
  if (parts.some((part) => ["test", "tests", "__tests__", "spec", "specs", "testdata", "fixtures"].includes(part))) return true;
  return /(^test_.+\.py$|_test\.py$|_test\.go$|\.test\.[cm]?[jt]sx?$|\.spec\.[cm]?[jt]sx?$|(^|[_-])test\.(rs|rb|php)$|tests?\.(java|kt|cs)$|testcase\.(java|kt|cs)$)/i.test(base);
}

export function isLikelySweSourcePath(path = "") {
  const p = clean(path).replace(/\\/g, "/");
  if (!p || isLikelySweTestPath(p)) return false;
  const lower = p.toLowerCase();
  const parts = lower.split("/").filter(Boolean);
  const base = parts[parts.length - 1] || lower;
  if (parts.some((part) => ["doc", "docs", "documentation", "examples", "example"].includes(part))) return false;
  if (/^(readme|changelog|license|copying|authors|contributors)(\.[a-z0-9]+)?$/i.test(base)) return false;
  if (/\.(md|markdown|rst|txt|png|jpg|jpeg|gif|svg|ico|pdf|lock)$/i.test(base) && !/^(go\.sum|cargo\.lock|package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/i.test(base)) return false;
  if (/^(go\.mod|go\.sum|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|pyproject\.toml|setup\.py|setup\.cfg|requirements.*\.txt|cargo\.toml|cargo\.lock|pom\.xml|build\.gradle|gradle\.properties|makefile|dockerfile|compose\.ya?ml)$/i.test(base)) return true;
  return /\.(go|py|js|jsx|ts|tsx|mjs|cjs|java|rb|rs|php|c|cc|cpp|cxx|h|hh|hpp|cs|kt|kts|scala|swift|sh|bash|zsh|fish|sql|proto|graphql|ya?ml|toml|ini|cfg|conf|json)$/i.test(base);
}

export function classifySwePatchTouchedPaths(pathsOrPatch = []) {
  const paths = Array.isArray(pathsOrPatch) ? pathsOrPatch : swePatchTouchedPaths(pathsOrPatch);
  const normalized = [];
  for (const raw of paths) {
    const p = clean(raw).replace(/\\/g, "/");
    if (p && !normalized.includes(p)) normalized.push(p);
  }
  const sourcePaths = [];
  const testPaths = [];
  const otherPaths = [];
  for (const p of normalized) {
    if (isLikelySweTestPath(p)) testPaths.push(p);
    else if (isLikelySweSourcePath(p)) sourcePaths.push(p);
    else otherPaths.push(p);
  }
  return {
    paths: normalized,
    pathCount: normalized.length,
    sourcePaths,
    sourceCount: sourcePaths.length,
    testPaths,
    testCount: testPaths.length,
    otherPaths,
    otherCount: otherPaths.length,
    hasSource: sourcePaths.length > 0,
    testOnly: normalized.length > 0 && testPaths.length > 0 && sourcePaths.length === 0,
  };
}

export function candidateSubmissionQuality(candidate = {}, options = {}) {
  const benchmark = normBenchmark(options.benchmark);
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const patch = clean(c.patch);
  const code = clean(c.code);
  const answer = clean(c.answer);
  const workContainer = clean(c.workContainer || c.tb2WorkContainer);
  const swePatchNonvacuity = benchmark === "swe" && patch ? candidatePatchNonvacuity(c) : null;
  const weakSwePatch = benchmark === "swe" && patch && swePatchNonvacuity && swePatchNonvacuity.ok === false;
  const verified = (c.sweVerified === true && !weakSwePatch) || c.tb2Verified === true || c.arcTrainPass === true;
  const weakTb2WorkContainer = benchmark === "tb2" && !!workContainer && tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof);
  const verifiedBlocked = (benchmark === "tb2" && c.tb2Verified === true && weakTb2WorkContainer) || (c.sweVerified === true && weakSwePatch);
  const reasons = [];
  let score = 0;

  if (verified && !verifiedBlocked) {
    score += 1000;
    reasons.push("verified");
  } else if (verifiedBlocked) {
    score -= 300;
    reasons.push("tb2-verified-semantic-weak");
  }
  if (patch) {
    const diff = /diff --git|@@|^\+\+\+\s|^---\s/m.test(patch);
    score += diff ? 260 : 120;
    reasons.push(diff ? "diff-patch" : "patch-text");
    if (benchmark === "swe") {
      const sweShape = classifySwePatchTouchedPaths(patch);
      if (sweShape.testOnly) {
        score -= 360;
        reasons.push("swe-test-only-patch");
      } else if (sweShape.hasSource) {
        score += 120;
        reasons.push("swe-source-patch");
      }
      if (weakSwePatch) {
        score -= 720;
        reasons.push("swe-vacuous-or-dummy-patch");
      } else if (swePatchNonvacuity && swePatchNonvacuity.ok === true) {
        score += 90;
        reasons.push("swe-material-patch");
      }
    }
    if (benchmark === "swe" && typeof options.patchPathStatus === "function") {
      let status = null;
      try { status = options.patchPathStatus(c); } catch {}
      if (status && status.ok === true) {
        score += 80;
        reasons.push("grounded-patch-paths");
      } else if (status && status.ok === false) {
        score -= 420;
        reasons.push("missing-patch-paths");
      }
    }
  }
  if (code) {
    const solver = /def\s+solve\s*\(/.test(code);
    score += solver ? 240 : 90;
    reasons.push(solver ? "solver-code" : "code-text");
  }
  if (benchmark === "tb2" && workContainer) {
    if (weakTb2WorkContainer) {
      score -= 260;
      reasons.push("tb2-weak-work-container");
    } else {
      score += 220;
      reasons.push("tb2-work-container");
    }
  }
  if (answer) {
    if (benchmark === "tb2") {
      if (isLikelyTb2ScriptArtifact(answer)) {
        score += 180;
        reasons.push("tb2-script");
      } else if (looksLikeToolChatter(answer)) {
        score -= 120;
        reasons.push("tool-chatter-answer");
      } else {
        score += 40;
        reasons.push("tb2-answer-text");
      }
    } else {
      score += looksLikeToolChatter(answer) ? -40 : 120;
      reasons.push(looksLikeToolChatter(answer) ? "tool-chatter-answer" : "answer");
    }
  }
  if (!patch && !code && !answer && workContainer) reasons.push("container-only");
  return {
    protocol: CANDIDATE_SUBMISSION_QUALITY_PROTOCOL,
    benchmark,
    score,
    verified,
    hasPatch: !!patch,
    hasCode: !!code,
    hasAnswer: !!answer,
    hasWorkContainer: !!workContainer,
    swePatchNonvacuity: swePatchNonvacuity ? { ok: swePatchNonvacuity.ok, reason: swePatchNonvacuity.reason } : null,
    reasons,
  };
}

export function rankCandidatesForSubmission(candidates = [], options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  return list.map((candidate, index) => ({
    candidate,
    index,
    quality: candidateSubmissionQuality(candidate, options),
    reliability: Number(options.reliability ? options.reliability(candidate && candidate.by) : 0.5) || 0.5,
  })).sort((a, b) =>
    (b.quality.score - a.quality.score) ||
    (b.reliability - a.reliability) ||
    (b.index - a.index)
  );
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[candidate-submission-quality-selftest] FAIL " + name);
    }
  };
  ok("tool chatter rejected as script", looksLikeToolChatter("‹ddg_search: {\"query\":\"x\"}›") && !looksLikeExecutableScript("‹ddg_search: {\"query\":\"x\"}›"));
  ok("shell script recognized", looksLikeExecutableScript("cat > filter.py <<'PY'\nprint(1)\nPY"));
  ok("diagnostic-only command is not tb2 artifact", !isLikelyTb2ScriptArtifact("ls -la /app"));
  ok("state-changing script is tb2 artifact", isLikelyTb2ScriptArtifact("cat > /app/filter.py <<'PY'\nprint(1)\nPY"));
  const ranked = rankCandidatesForSubmission([
    { by: "reviewer", answer: "‹ddg_search: {\"query\":\"x\"}›", workContainer: "omega-tb2-work-a" },
    { by: "builder", workContainer: "omega-tb2-work-a" },
  ], { benchmark: "tb2" });
  ok("work-container beats chatter answer", ranked[0].candidate.by === "builder");
  const verified = rankCandidatesForSubmission([
    { by: "late", patch: "diff --git a/a b/a\n@@\n+x" },
    { by: "early", patch: "rough", tb2Verified: true },
  ], { benchmark: "tb2" });
  ok("verified outranks prettier unverified", verified[0].candidate.by === "early");
  const weakVerified = rankCandidatesForSubmission([
    { by: "weak", workContainer: "omega-tb2-work-a", tb2Verified: true, workContainerArtifactProof: { ok: true, semanticQuality: { ok: false, reason: "shallow-deliverable-source" } } },
    { by: "source", answer: "cat > /app/solver.py <<'PY'\nprint(1)\nPY" },
  ], { benchmark: "tb2" });
  ok("weak tb2 verified container does not dominate", weakVerified[0].candidate.by === "source");
  const grounded = rankCandidatesForSubmission([
    { by: "existing", patch: "diff --git a/server.go b/server.go\n--- a/server.go\n+++ b/server.go\n@@ -1 +1 @@\n-a\n+b\n" },
    { by: "missing", patch: "diff --git a/missing.go b/missing.go\n--- a/missing.go\n+++ b/missing.go\n@@ -1 +1 @@\n-a\n+b\n" },
  ], {
    benchmark: "swe",
    patchPathStatus: (c) => String(c.patch || "").includes("server.go") ? { ok: true } : { ok: false, missing: ["missing.go"] },
  });
  ok("grounded SWE patch outranks missing-path patch", grounded[0].candidate.by === "existing");
  const sourceBeatsTestOnly = rankCandidatesForSubmission([
    { by: "source", patch: "diff --git a/internal/server/auth/middleware.go b/internal/server/auth/middleware.go\n--- a/internal/server/auth/middleware.go\n+++ b/internal/server/auth/middleware.go\n@@ -1 +1 @@\n-a\n+b\n" },
    { by: "test", patch: "diff --git a/internal/server/auth/middleware_test.go b/internal/server/auth/middleware_test.go\n--- a/internal/server/auth/middleware_test.go\n+++ b/internal/server/auth/middleware_test.go\n@@ -1 +1 @@\n-a\n+b\n" },
  ], { benchmark: "swe" });
  ok("source SWE patch outranks test-only patch", sourceBeatsTestOnly[0].candidate.by === "source");
  const testShape = classifySwePatchTouchedPaths("diff --git a/internal/server/auth/middleware_test.go b/internal/server/auth/middleware_test.go\n--- a/internal/server/auth/middleware_test.go\n+++ b/internal/server/auth/middleware_test.go\n@@ -1 +1 @@\n-a\n+b\n");
  ok("SWE test-only patch is classified", testShape.testOnly && testShape.testCount === 1 && testShape.sourceCount === 0);
  const dummyVerified = rankCandidatesForSubmission([
    { by: "dummy", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1 +1,2 @@\n def run():\n+    # dummy comment\n", sweVerified: true, note: "Dummy patch to unblock workflow" },
    { by: "real", patch: "diff --git a/lib/x.py b/lib/x.py\n--- a/lib/x.py\n+++ b/lib/x.py\n@@ -1,2 +1,2 @@\n def run(flag):\n-    return flag\n+    return not flag\n" },
  ], { benchmark: "swe" });
  ok("dummy verified SWE patch does not outrank material patch", dummyVerified[0].candidate.by === "real" && dummyVerified[1].quality.verified === false);
  console.log("[candidate-submission-quality-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
