// producer-proof-obligation - force heavy task cells toward execution-backed artifacts.
//
// Candidate readiness is the fail-closed pre-oracle gate. This component sits
// one step earlier: if a TB2/SWE committee has only unverified artifacts, ask a
// proof-capable role to mutate/test the real environment before certification.
import { fileURLToPath } from "node:url";
import { isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";
import { classifySwePatchTouchedPaths, isLikelyTb2ScriptArtifact } from "./candidate-submission-quality.mjs";
import { tb2WorkContainerSemanticWeak } from "./tb2-work-container-quality.mjs";
import { safeTb2ArtifactPath } from "./tb2-artifact-paths.mjs";

export const PRODUCER_PROOF_OBLIGATION_PROTOCOL = "omega-producer-proof-obligation/v0";

function clean(value, max = 4000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function normBenchmark(value) {
  const s = clean(value, 80).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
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

function envInt(env, key, fallback = 0) {
  const n = Math.floor(Number(envValue(env, key)));
  return Number.isFinite(n) ? n : fallback;
}

function roleId(value) {
  return clean(value, 120).toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

function pipelineRoles(pipeline) {
  return (Array.isArray(pipeline) ? pipeline : [])
    .map((p) => roleId(typeof p === "string" ? p : (p && (p.roleId || p.id || p.name))))
    .filter(Boolean);
}

function candidateKind(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  if (clean(c.patch)) return "patch";
  if (clean(c.code)) return "code";
  if (clean(c.answer)) return "answer";
  if (clean(c.workContainer || c.tb2WorkContainer)) return "work-container";
  return "empty";
}

export function producerProofCandidateEvidence(candidates = [], { maxCandidates = 3, maxChars = 900 } = {}) {
  const rows = [];
  for (const [index, c] of (Array.isArray(candidates) ? candidates : []).entries()) {
    if (!c || rows.length >= maxCandidates) continue;
    const kind = candidateKind(c);
    if (kind === "empty") continue;
    const body = clean(c.patch || c.code || c.answer || c.workContainer || c.tb2WorkContainer, maxChars);
    if (!body) continue;
    const by = clean(c.by || c.role || c.author || "candidate", 80);
    const note = clean(c.note || c.reason || "", 160);
    rows.push([
      "Candidate " + index + " kind=" + kind + " by=" + by + (note ? " note=" + note : "") + ":",
      body,
    ].join("\n"));
  }
  return rows;
}

function isVerified(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  const weakTb2 = c.tb2Verified === true && tb2WorkContainerSemanticWeak(c.workContainerArtifactProof || c.tb2WorkContainerArtifactProof);
  return c.sweVerified === true || (c.tb2Verified === true && !weakTb2) || c.arcTrainPass === true;
}

function shQuote(value) {
  return "'" + String(value == null ? "" : value).replace(/'/g, "'\"'\"'") + "'";
}

function wrapShellSentinelCheck(bodyLines = [], sentinel = "", label = "producer smoke") {
  const body = Array.isArray(bodyLines) ? bodyLines.join("\n") : String(bodyLines || "");
  const sentinelText = clean(sentinel, 120);
  const labelText = clean(label, 120) || "producer smoke";
  return [
    "OMEGA_SMOKE_STATUS=0",
    "OMEGA_SMOKE_OUTPUT=$(",
    body,
    ") 2>&1 || OMEGA_SMOKE_STATUS=$?",
    "if ! printf '%s\\n' \"$OMEGA_SMOKE_OUTPUT\" | grep -q " + shQuote(sentinelText) + "; then",
    "  printf '%s\\n' \"$OMEGA_SMOKE_OUTPUT\"",
    "  echo " + shQuote(labelText + " missing sentinel: " + sentinelText),
    "  if [ \"${OMEGA_SMOKE_STATUS:-0}\" -eq 0 ]; then exit 1; fi",
    "  exit \"$OMEGA_SMOKE_STATUS\"",
    "fi",
    "if [ \"${OMEGA_SMOKE_STATUS:-0}\" -ne 0 ]; then",
    "  printf '%s\\n' \"$OMEGA_SMOKE_OUTPUT\"",
    "  exit \"$OMEGA_SMOKE_STATUS\"",
    "fi",
    "printf '%s\\n' \"$OMEGA_SMOKE_OUTPUT\"",
  ].join("\n");
}

function candidateScript(candidate = {}) {
  const answer = clean(candidate && candidate.answer, 12000);
  if (!answer || !isLikelyTb2ScriptArtifact(answer)) return "";
  return answer;
}

function candidatePatch(candidate = {}) {
  return clean(candidate && candidate.patch, 500000);
}

export function patchTouchedPaths(patch = "") {
  const out = [];
  for (const line of String(patch || "").split("\n")) {
    const m = line.match(/^\+\+\+\s+b\/(.+?)\s*$/);
    if (!m) continue;
    const p = clean(m[1], 240);
    if (!p || p === "/dev/null" || p.includes("..") || p.startsWith("/")) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function shellQuote(value) {
  return "'" + String(value == null ? "" : value).replace(/'/g, "'\"'\"'") + "'";
}

function parentDirs(paths = []) {
  const out = [];
  for (const p of paths) {
    const parts = String(p || "").split("/").filter(Boolean);
    if (!parts.length) continue;
    parts.pop();
    const dir = parts.length ? "./" + parts.join("/") : ".";
    if (!out.includes(dir)) out.push(dir);
  }
  return out;
}

function pathBasename(path = "") {
  const parts = String(path || "").split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

function pathStem(path = "") {
  const base = pathBasename(path).replace(/\.[^.]+$/, "");
  return clean(base, 120).replace(/[^A-Za-z0-9_]+/g, "_");
}

function candidateTestStems(paths = []) {
  const out = [];
  for (const p of paths) {
    const stem = pathStem(p);
    if (!stem || stem === "__init__" || stem.length < 2) continue;
    for (const s of [stem, stem.replace(/^test_/, "").replace(/_test$/, "")]) {
      if (s && s.length >= 2 && !out.includes(s)) out.push(s);
    }
  }
  return out.slice(0, 8);
}

function buildPythonSmokeCommand(paths = []) {
  const dirs = parentDirs(paths).slice(0, 8);
  const compileTargets = dirs.length ? dirs.map(shellQuote).join(" ") : ".";
  const stems = candidateTestStems(paths);
  const stemArgs = stems.length ? stems.map(shellQuote).join(" ") : shellQuote("__omega_no_related_stem__");
  return [
    "set -e",
    "OMEGA_TESTS=\"\"",
    "if [ -d test ] || [ -d tests ] || [ -d testing ]; then",
    "  for stem in " + stemArgs + "; do",
    "    for root in test tests testing; do",
    "      [ -d \"$root\" ] || continue",
    "      OMEGA_FOUND=$(find \"$root\" -type f \\( -name \"test_${stem}.py\" -o -name \"${stem}_test.py\" -o -name \"test*${stem}*.py\" -o -name \"*${stem}*test*.py\" \\) 2>/dev/null | head -n 16)",
    "      if [ -n \"$OMEGA_FOUND\" ]; then OMEGA_TESTS=$(printf '%s\\n%s\\n' \"$OMEGA_TESTS\" \"$OMEGA_FOUND\"); fi",
    "    done",
    "  done",
    "  OMEGA_TESTS=$(printf '%s\\n' \"$OMEGA_TESTS\" | sed '/^$/d' | awk '!seen[$0]++' | head -n 16)",
    "  if [ -n \"$OMEGA_TESTS\" ]; then python -m pytest -q $OMEGA_TESTS; exit $?; fi",
    "fi",
    "python -m compileall -q " + compileTargets + " && echo NO_TESTS_FOUND && exit 1",
  ].join("\n");
}

function buildSweSmokeCommand(paths = []) {
  const lower = paths.map((p) => String(p || "").toLowerCase());
  const dirs = parentDirs(paths).slice(0, 8);
  if (lower.some((p) => p.endsWith(".go"))) {
    const targets = dirs.length ? dirs.map(shellQuote).join(" ") : "./...";
    return "set -e\nif [ -f go.mod ]; then go test " + targets + "; else go test ./...; fi";
  }
  if (lower.some((p) => /\.(py|pyx)$/i.test(p))) {
    return buildPythonSmokeCommand(paths);
  }
  if (lower.some((p) => /\.(js|jsx|ts|tsx|mjs|cjs)$/i.test(p))) {
    return [
      "set -e",
      "if [ -f package.json ]; then",
      "  if command -v pnpm >/dev/null 2>&1 && [ -f pnpm-lock.yaml ]; then pnpm test;",
      "  elif command -v yarn >/dev/null 2>&1 && [ -f yarn.lock ]; then yarn test;",
      "  else npm test;",
      "  fi",
      "else",
      "  echo NO_TESTS_FOUND && exit 1;",
      "fi",
    ].join("\n");
  }
  return [
    "set -e",
    "if [ -f go.mod ]; then go test ./...;",
    "elif [ -f package.json ]; then npm test;",
    "elif [ -d tests ] || [ -f pytest.ini ] || [ -f pyproject.toml ]; then python -m pytest -q;",
    "else echo NO_TESTS_FOUND && exit 1;",
    "fi",
  ].join("\n");
}

function compactPathStatus(status = {}) {
  const s = status && typeof status === "object" ? status : {};
  return {
    ok: s.ok === true ? true : (s.ok === false ? false : null),
    reason: clean(s.reason || "", 180),
    pathCount: Number(s.pathCount ?? (Array.isArray(s.paths) ? s.paths.length : 0)) || 0,
    existingCount: Number(s.existingCount ?? (Array.isArray(s.existing) ? s.existing.length : 0)) || 0,
    missingCount: Number(s.missingCount ?? (Array.isArray(s.missing) ? s.missing.length : 0)) || 0,
    missing: Array.isArray(s.missing) ? s.missing.slice(0, 6).map((p) => clean(p, 180)) : [],
  };
}

function compactSwePatchShape(status = {}) {
  const s = status && typeof status === "object" ? status : {};
  return {
    pathCount: Number(s.pathCount ?? (Array.isArray(s.paths) ? s.paths.length : 0)) || 0,
    sourceCount: Number(s.sourceCount ?? (Array.isArray(s.sourcePaths) ? s.sourcePaths.length : 0)) || 0,
    testCount: Number(s.testCount ?? (Array.isArray(s.testPaths) ? s.testPaths.length : 0)) || 0,
    otherCount: Number(s.otherCount ?? (Array.isArray(s.otherPaths) ? s.otherPaths.length : 0)) || 0,
    testOnly: s.testOnly === true,
    sourcePaths: Array.isArray(s.sourcePaths) ? s.sourcePaths.slice(0, 6).map((p) => clean(p, 180)) : [],
    testPaths: Array.isArray(s.testPaths) ? s.testPaths.slice(0, 6).map((p) => clean(p, 180)) : [],
  };
}

export function buildSweAutoSmokeProofCommand(candidates = [], options = {}) {
  const list = Array.isArray(candidates) ? candidates : [];
  const rejected = [];
  for (let index = list.length - 1; index >= 0; index--) {
    const c = list[index];
    const patch = candidatePatch(c);
    if (!patch) continue;
    const paths = patchTouchedPaths(patch);
    let pathStatus = null;
    if (typeof options.patchPathStatus === "function") {
      try {
        pathStatus = options.patchPathStatus(c, { patch, paths, index });
      } catch (e) {
        pathStatus = { ok: null, reason: "path-status-error: " + clean(e && e.message ? e.message : e, 160), paths };
      }
      if (pathStatus && pathStatus.ok === false) {
        rejected.push({
          candidateIndex: index,
          by: clean(c && c.by, 80),
          pathStatus: compactPathStatus(pathStatus),
        });
        continue;
      }
    }
    const patchShape = classifySwePatchTouchedPaths(paths);
    if (patchShape.testOnly) {
      rejected.push({
        candidateIndex: index,
        by: clean(c && c.by, 80),
        reason: "swe-test-only-patch-not-proof-candidate",
        patchShape: compactSwePatchShape(patchShape),
      });
      continue;
    }
    const command = buildSweSmokeCommand(paths);
    return {
      protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
      ok: true,
      candidateIndex: index,
      by: clean(c && c.by, 80),
      pathCount: paths.length,
      paths: paths.slice(0, 12),
      pathStatus: pathStatus ? compactPathStatus(pathStatus) : null,
      patchShape: compactSwePatchShape(patchShape),
      patch,
      command,
      reason: pathStatus && pathStatus.ok === true
        ? "swe-patch-public-test-command-from-grounded-touched-paths"
        : (paths.length ? "swe-patch-public-test-command-from-touched-paths" : "swe-patch-public-test-command-generic"),
    };
  }
  return {
    protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
    ok: false,
    reason: rejected.length ? "swe-patch-candidates-rejected-for-auto-smoke" : "no-swe-patch-candidate-for-auto-smoke",
    rejected: rejected.slice(0, 6),
  };
}

function touchedAppPaths(script = "") {
  const out = [];
  const re = /(?:cat|tee|printf|echo|install|cp|mv|touch|chmod)\b[^\n;&|]*(?:>\s*)?((?:\/app|\/git|\/var\/www|\/etc\/nginx|\/etc\/apache2|\/etc\/lighttpd|\/etc\/caddy)\/[A-Za-z0-9_.\/-]+)/g;
  for (const m of String(script || "").matchAll(re)) {
    const p = safeTb2ArtifactPath(clean(m[1], 240).replace(/[)"'`;]+$/g, ""));
    if (p && !out.includes(p)) out.push(p);
  }
  for (const m of String(script || "").matchAll(/(?:^|[^A-Za-z0-9_])open\(\s*['"]((?:\/app|\/git|\/var\/www|\/etc\/nginx|\/etc\/apache2|\/etc\/lighttpd|\/etc\/caddy)\/[^'"]+)['"]/g)) {
    const p = safeTb2ArtifactPath(clean(m[1], 240));
    if (p && !out.includes(p)) out.push(p);
  }
  return out;
}

function normalizeTb2GeneratedArtifactPath(path = "") {
  let p = clean(path, 240).replace(/\\/g, "/").replace(/^["']|["']$/g, "");
  if (!p || p.includes("\0")) return "";
  if (/^(?:https?:|data:|file:)/i.test(p)) return "";
  if (p.startsWith("./")) p = p.slice(2);
  if (!p.startsWith("/")) {
    if (p.startsWith("/") || p.startsWith("-")) return "";
    p = "/app/" + p;
  }
  if (!/\.(?:ppm|png|jpe?g|bmp|gif|txt|out|json|csv|html)$/i.test(p)) return "";
  return safeTb2ArtifactPath(p) || "";
}

function inferTb2ScriptGeneratedArtifactPaths(script = "") {
  const text = clean(script, 60000);
  const out = [];
  const add = (raw) => {
    const p = normalizeTb2GeneratedArtifactPath(raw);
    if (p && !out.includes(p)) out.push(p);
  };
  for (const m of text.matchAll(/\b(?:fopen|freopen|open|ofstream|FileWriter|writeFileSync|createWriteStream)\s*\(\s*["']([^"']+)["']/gi)) add(m[1]);
  for (const m of text.matchAll(/(?:^|[\s;&|])[^#\n;&|]*?>\s*["']?((?:(?:\/app|\/git|\/var\/www|\/etc\/nginx|\/etc\/apache2|\/etc\/lighttpd|\/etc\/caddy)\/|\.\/)?[A-Za-z0-9_.\/-]+\.(?:ppm|png|jpe?g|bmp|gif|txt|out|json|csv|html))["']?/gim)) add(m[1]);
  for (const m of text.matchAll(/\b(?:-o|--output|--out|--outfile)\s+["']?((?:(?:\/app|\/git|\/var\/www|\/etc\/nginx|\/etc\/apache2|\/etc\/lighttpd|\/etc\/caddy)\/|\.\/)?[A-Za-z0-9_.\/-]+\.(?:ppm|png|jpe?g|bmp|gif|txt|out|json|csv|html))["']?/gim)) add(m[1]);
  return out.slice(0, 8);
}

function candidateWorkContainerName(candidate = {}) {
  const c = candidate && typeof candidate === "object" ? candidate : {};
  return clean(c.workContainer || c.tb2WorkContainer, 240);
}

function candidateWorkContainerProof(candidate = {}, options = {}, index = -1) {
  const proof = candidate && typeof candidate.workContainerArtifactProof === "object"
    ? candidate.workContainerArtifactProof
    : null;
  if (!proof || proof.ok !== true || !Array.isArray(proof.meaningfulPaths)) return null;
  return proof;
}

function computedWorkContainerProof(candidate = {}, options = {}, index = -1) {
  const container = candidateWorkContainerName(candidate);
  if (container && options && typeof options.workContainerArtifactProof === "function") {
    try {
      const proof = options.workContainerArtifactProof(candidate, { container, index });
      if (proof && proof.ok === true && Array.isArray(proof.meaningfulPaths)) return proof;
      return null;
    } catch {
      return null;
    }
  }
  const direct = candidateWorkContainerProof(candidate, options, index);
  if (direct) return direct;
  return null;
}

function attachableScriptWorkContainer(candidate = {}, options = {}, index = -1) {
  const container = candidateWorkContainerName(candidate);
  if (!container) return null;
  const direct = candidateWorkContainerProof(candidate, options, index);
  if (direct) return { container, proof: direct, reason: "candidate-proof" };
  if (options && typeof options.workContainerArtifactProof === "function") {
    let proof;
    try {
      proof = options.workContainerArtifactProof(candidate, { container, index, source: "script-replay" });
    } catch {
      // Proof probe threw — the official grader (tests/test.sh) is the source of truth, so keep the
      // live container rather than silently sending the oracle to grade the prose answer.
      return { container, proof: null, reason: "unchecked" };
    }
    if (proof && proof.ok === true && Array.isArray(proof.meaningfulPaths)) {
      return { container, proof, reason: "runtime-proof" };
    }
    // null proof == the runtime callback found NO live container (stale/dead binding) — drop it.
    if (proof === null) return null;
    // Alive container the heuristic just could not prove meaningful changes for. Do NOT drop it:
    // the artifact-progress heuristic has false negatives, and the official grader still decides.
    // Dropping here is what zeroed out wins (oracle fell through to grading the prose `answer`).
    return { container, proof, reason: "unproven" };
  }
  return { container, proof: null, reason: "unchecked" };
}

function safeTb2ProducerPaths(paths = []) {
  const out = [];
  for (const raw of Array.isArray(paths) ? paths : []) {
    const p = safeTb2ArtifactPath(clean(raw, 240));
    if (!p) continue;
    if (/(?:^|\/)(?:tests|logs\/verifier)(?:\/|$)|(?:^|\/)(?:solution|solve)\.sh$|\/solution\//i.test(p)) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

function tb2ImageProducerPaths(paths = []) {
  return safeTb2ProducerPaths(paths).filter((p) => /\.(?:ppm|png|jpe?g|bmp|gif)$/i.test(p));
}

function tb2OptionalProducerPath(path = "") {
  const base = clean(path, 240).split("/").pop().toLowerCase();
  return /^(?:std(?:out|err)|test_(?:out|err)|.*(?:log|trace|debug|stderr|stdout).*)\.(?:txt|log|out|err)?$/i.test(base) ||
    /^(?:std(?:out|err)|test_(?:out|err))$/i.test(base);
}

function buildTb2ArtifactPreflightCheck(paths = [], contentPaths = []) {
  const selected = safeTb2ProducerPaths(paths);
  const content = new Set(safeTb2ProducerPaths(contentPaths));
  if (!selected.length) return "";
  const lines = ["OMEGA_ARTIFACT_PRECHECK=0"];
  for (const p of selected) {
    lines.push("if [ ! -e " + shQuote(p) + " ]; then echo " + shQuote("missing artifact path: " + p) + " >&2; OMEGA_ARTIFACT_PRECHECK=1; fi");
  }
  for (const p of selected) {
    if (!content.has(p)) continue;
    lines.push("if [ -f " + shQuote(p) + " ] && [ ! -s " + shQuote(p) + " ]; then echo " + shQuote("empty required artifact path: " + p) + " >&2; OMEGA_ARTIFACT_PRECHECK=1; fi");
  }
  lines.push('if [ "${OMEGA_ARTIFACT_PRECHECK:-0}" -ne 0 ]; then exit 1; fi');
  return lines.join("\n");
}

function tb2ProducerPathRank(path = "") {
  const p = clean(path, 240);
  const base = p.split("/").pop().toLowerCase();
  if (/\.(?:ppm|png|jpe?g|bmp|gif)$/i.test(base)) return 0;
  if (/^(?:mystery|main|solution|answer)\.(?:c|cc|cpp|py|js|ts|go|rs|java|sh)$/i.test(base)) return 1;
  if (/\.(?:c|cc|cpp|h|hpp|py|js|ts|go|rs|java|sh|asm|s)$/i.test(base)) return 2;
  if (!base.includes(".") || /\.(?:bin|exe)$/i.test(base)) return 3;
  if (tb2OptionalProducerPath(p)) return 6;
  return 4;
}

function stableTb2ProducerPaths(paths = [], { limit = 6 } = {}) {
  const safe = safeTb2ProducerPaths(paths);
  return safe
    .map((path, index) => ({ path, index, rank: tb2ProducerPathRank(path) }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .slice(0, Math.max(1, Math.floor(Number(limit) || 6)))
    .map((entry) => entry.path);
}

function buildTb2ImageArtifactSmokeCheck(paths = []) {
  const selected = tb2ImageProducerPaths(paths).slice(0, 3);
  if (!selected.length) return "";
  const args = selected.map((p) => shQuote(p)).join(" ");
  const pythonBody = [
    "import sys",
    "def fail(msg): raise SystemExit(msg)",
    "def byte_at(data, i):",
    "    b = data[i]",
    "    return b if isinstance(b, int) else ord(b)",
    "def ppm_tokens(data):",
    "    out, i, n = [], 0, len(data)",
    "    while i < n and len(out) < 4:",
    "        while i < n and chr(byte_at(data, i)).isspace(): i += 1",
    "        if i < n and byte_at(data, i) == 35:",
    "            while i < n and byte_at(data, i) not in (10, 13): i += 1",
    "            continue",
    "        j = i",
    "        while j < n and not chr(byte_at(data, j)).isspace(): j += 1",
    "        if j > i: out.append(data[i:j])",
    "        i = j",
    "    return out",
    "for path in sys.argv[1:]:",
    "    data = open(path, 'rb').read()",
    "    if len(data) < 16: fail('image too small: ' + path)",
    "    lower = path.lower()",
    "    if lower.endswith('.ppm'):",
    "        toks = ppm_tokens(data)",
    "        if len(toks) < 4 or toks[0] not in (b'P3', b'P6', 'P3', 'P6'): fail('bad ppm header: ' + path)",
    "        try: width, height, maxv = int(toks[1]), int(toks[2]), int(toks[3])",
    "        except Exception: fail('bad ppm dimensions: ' + path)",
    "        if width <= 0 or height <= 0 or maxv <= 0: fail('nonpositive ppm shape: ' + path)",
    "        sample = data[-min(len(data), 8192):]",
    "    else:",
    "        sample = data[8:8 + min(max(0, len(data) - 8), 8192)]",
    "    if len(set(sample)) < 2: fail('blank image payload: ' + path)",
    "print('producer image smoke ok', len(sys.argv) - 1)",
  ].join("\n");
  const nodeBody = [
    "const fs = require('fs');",
    "const paths = process.argv.slice(2);",
    "function fail(msg) { console.error(msg); process.exit(1); }",
    "function isSpace(b) { return b === 9 || b === 10 || b === 11 || b === 12 || b === 13 || b === 32; }",
    "function ppmTokens(data) {",
    "  const out = []; let i = 0;",
    "  while (i < data.length && out.length < 4) {",
    "    while (i < data.length && isSpace(data[i])) i++;",
    "    if (i < data.length && data[i] === 35) { while (i < data.length && data[i] !== 10 && data[i] !== 13) i++; continue; }",
    "    let j = i;",
    "    while (j < data.length && !isSpace(data[j])) j++;",
    "    if (j > i) out.push(data.slice(i, j).toString());",
    "    i = j;",
    "  }",
    "  return out;",
    "}",
    "for (const path of paths) {",
    "  const data = fs.readFileSync(path);",
    "  if (data.length < 16) fail('image too small: ' + path);",
    "  const lower = path.toLowerCase();",
    "  let sample = data.slice(8, Math.min(data.length, 8200));",
    "  if (lower.endsWith('.ppm')) {",
    "    const toks = ppmTokens(data);",
    "    if (toks.length < 4 || !['P3', 'P6'].includes(toks[0])) fail('bad ppm header: ' + path);",
    "    const width = Number(toks[1]); const height = Number(toks[2]); const maxv = Number(toks[3]);",
    "    if (!(width > 0 && height > 0 && maxv > 0)) fail('bad ppm dimensions: ' + path);",
    "    sample = data.slice(Math.max(0, data.length - 8192));",
    "  }",
    "  if (new Set([...sample]).size < 2) fail('blank image payload: ' + path);",
    "}",
    "console.log('producer image smoke ok', paths.length);",
  ].join("\n");
  return wrapShellSentinelCheck([
    "if command -v python3 >/dev/null 2>&1; then",
    "python3 - " + args + " <<'OMEGA_IMAGE_SMOKE'",
    pythonBody,
    "OMEGA_IMAGE_SMOKE",
    "elif command -v python >/dev/null 2>&1 && python -c 'import sys; raise SystemExit(0 if sys.version_info[0] >= 3 else 1)' >/dev/null 2>&1; then",
    "python - " + args + " <<'OMEGA_IMAGE_SMOKE'",
    pythonBody,
    "OMEGA_IMAGE_SMOKE",
    "elif command -v node >/dev/null 2>&1; then",
    "node - " + args + " <<'OMEGA_IMAGE_SMOKE_NODE'",
    nodeBody,
    "OMEGA_IMAGE_SMOKE_NODE",
    "else",
    "for path in " + args + "; do",
    "  test -s \"$path\"",
    "  bytes=$(wc -c < \"$path\" | tr -d ' ')",
    "  test \"${bytes:-0}\" -ge 16",
    "  case \"$path\" in",
    "    *.ppm|*.PPM)",
    "      magic=$(dd if=\"$path\" bs=2 count=1 2>/dev/null || true)",
    "      case \"$magic\" in P3|P6) ;; *) echo \"bad ppm header: $path\"; exit 1 ;; esac",
    "      ;;",
    "  esac",
    "done",
    "echo 'producer image smoke ok shell'",
    "fi",
  ], "producer image smoke ok", "producer image smoke");
}

function buildTb2GeneratedOutputSmokeCheck(paths = []) {
  const selected = safeTb2ProducerPaths(paths).slice(0, 4);
  if (!selected.length) return "";
  const imageCheck = buildTb2ImageArtifactSmokeCheck(selected);
  if (imageCheck) return imageCheck;
  const args = selected.map((p) => shQuote(p)).join(" ");
  const pythonBody = [
    "import sys",
    "def fail(msg): raise SystemExit(msg)",
    "for path in sys.argv[1:]:",
    "    data = open(path, 'rb').read()",
    "    if len(data) < 1: fail('empty output: ' + path)",
    "    sample = data[:min(len(data), 8192)]",
    "    if not any(b not in (9, 10, 13, 32, 0) for b in sample): fail('blank output: ' + path)",
    "print('producer output smoke ok', len(sys.argv) - 1)",
  ].join("\n");
  return wrapShellSentinelCheck([
    "if command -v python3 >/dev/null 2>&1; then",
    "python3 - " + args + " <<'OMEGA_OUTPUT_SMOKE'",
    pythonBody,
    "OMEGA_OUTPUT_SMOKE",
    "else",
    "for path in " + args + "; do test -s \"$path\"; done",
    "echo 'producer output smoke ok shell'",
    "fi",
  ], "producer output smoke ok", "producer output smoke");
}

function pythonString(value = "") {
  return JSON.stringify(String(value == null ? "" : value));
}

function buildTb2RunnableSourceBehaviorCheck(paths = []) {
  const selected = safeTb2ProducerPaths(paths)
    .filter((p) => /\.(?:c|cc|cpp|cxx|py|js|mjs|cjs|sh|bash)$/i.test(p))
    .map((path, index) => ({
      path,
      index,
      rank: /\/gpt2\.c$/i.test(path) ? 0
        : (/\.(?:c|cc|cpp|cxx)$/i.test(path) ? 1
            : (/\.(?:py|js|mjs|cjs|sh|bash)$/i.test(path) ? 2 : 3)),
    }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .slice(0, 2)
    .map((entry) => entry.path);
  if (!selected.length) return "";
  const pythonBody = [
    "import os, pathlib, shutil, subprocess, sys",
    "paths = [" + selected.map(pythonString).join(", ") + "]",
    "def fail(msg):",
    "    raise AssertionError(msg)",
    "def decode(data):",
    "    return data.decode('utf-8', 'replace') if isinstance(data, (bytes, bytearray)) else str(data or '')",
    "def run(args, cwd='/app', timeout=30):",
    "    res = subprocess.run(args, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)",
    "    actual = decode(res.stdout) + decode(res.stderr)",
    "    assert res.returncode == 0, 'expected exit 0 actual exit=%s stdout=%r stderr=%r' % (res.returncode, decode(res.stdout)[-500:], decode(res.stderr)[-500:])",
    "    return actual",
    "def compiler(names):",
    "    for name in names:",
    "        found = shutil.which(name)",
    "        if found:",
    "            return found",
    "    return None",
    "ran = 0",
    "for raw in paths:",
    "    path = pathlib.Path(raw)",
    "    assert path.exists() and path.stat().st_size > 0, 'expected runnable source artifact: %s' % raw",
    "    lower = raw.lower()",
    "    actual = ''",
    "    if lower.endswith('.py'):",
    "        actual = run([sys.executable, raw])",
    "    elif lower.endswith(('.sh', '.bash')):",
    "        actual = run(['bash', raw])",
    "    elif lower.endswith(('.js', '.mjs', '.cjs')):",
    "        actual = run(['node', raw])",
    "    elif lower.endswith(('.c', '.cc', '.cpp', '.cxx')):",
    "        is_cpp = lower.endswith(('.cc', '.cpp', '.cxx'))",
    "        cc = compiler(['g++', 'c++', 'clang++'] if is_cpp else ['gcc', 'cc', 'clang'])",
    "        assert cc, 'expected public compiler for %s' % raw",
    "        binary = '/tmp/omega_tb2_source_smoke_' + ''.join(ch if ch.isalnum() else '_' for ch in path.stem)[:80]",
    "        compile_res = subprocess.run([cc, '-O2', '-o', binary, raw, '-lm'], cwd='/app', stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=45)",
    "        assert compile_res.returncode == 0, 'expected source compile success actual exit=%s stdout=%r stderr=%r' % (compile_res.returncode, decode(compile_res.stdout)[-500:], decode(compile_res.stderr)[-500:])",
    "        args = [binary]",
    "        if path.name.lower() == 'gpt2.c':",
    "            assert path.stat().st_size <= 5000, 'expected gpt2.c codegolf source under 5000 bytes actual=%s' % path.stat().st_size",
    "            if pathlib.Path('/app/gpt2-124M.ckpt').exists() and pathlib.Path('/app/vocab.bpe').exists():",
    "                args = [binary, '/app/gpt2-124M.ckpt', '/app/vocab.bpe', 'Hello world']",
    "        actual = run(args)",
    "        if path.name.lower() == 'gpt2.c':",
    "            assert len(actual.strip()) >= 8, 'expected GPT-2 public run output actual=%r' % actual[:120]",
    "            assert any(ch.isalpha() for ch in actual), 'expected textual GPT-2 public run output actual=%r' % actual[:120]",
    "    else:",
    "        continue",
    "    ran += 1",
    "assert ran > 0, 'expected at least one runnable public source artifact'",
    "print('omega-behavior-run-ok', ran)",
  ].join("\n");
  return wrapShellSentinelCheck([
    "if command -v python3 >/dev/null 2>&1; then",
    "python3 - <<'OMEGA_BEHAVIOR_SMOKE'",
    pythonBody,
    "OMEGA_BEHAVIOR_SMOKE",
    "elif command -v python >/dev/null 2>&1 && python -c 'import sys; raise SystemExit(0 if sys.version_info[0] >= 3 else 1)' >/dev/null 2>&1; then",
    "python - <<'OMEGA_BEHAVIOR_SMOKE'",
    pythonBody,
    "OMEGA_BEHAVIOR_SMOKE",
    "else",
    "echo 'python3 required for public source behavior smoke'",
    "exit 1",
    "fi",
  ], "omega-behavior-run-ok", "producer source behavior smoke");
}

function buildTb2WorkContainerSmokeCommand(paths = []) {
  const selected = stableTb2ProducerPaths(paths, { limit: 6 });
  if (!selected.length) return "";
  const imageCheck = buildTb2ImageArtifactSmokeCheck(selected);
  const behaviorCheck = buildTb2RunnableSourceBehaviorCheck(selected);
  const requiredContent = selected.filter((p) => !tb2OptionalProducerPath(p));
  const contentChecks = (requiredContent.length ? requiredContent : selected.slice(0, 1)).slice(0, 3);
  const script = [
    "set -e",
    behaviorCheck ? "" : "OMEGA_STRUCTURAL_SMOKE_ONLY=1",
    buildTb2ArtifactPreflightCheck(selected, contentChecks),
    behaviorCheck,
    imageCheck,
    behaviorCheck ? "" : "dd if=" + shQuote(contentChecks[0] || selected[0]) + " bs=1 count=1 2>/dev/null | wc -c | grep -q 1",
    "echo " + shQuote("producer smoke ok " + selected.length),
  ].filter(Boolean).join("\n");
  return "sh -c " + shQuote(script);
}

function inferPublicTcpPorts(script = "") {
  const text = clean(script, 20000);
  const out = [];
  const add = (raw) => {
    const n = Number(raw);
    if (!Number.isInteger(n) || n <= 0 || n > 65535) return;
    if (!out.includes(n)) out.push(n);
  };
  for (const m of text.matchAll(/hostfwd\s*=\s*tcp:[^,\s]*:(\d{1,5})(?:-|:)/gi)) add(m[1]);
  for (const m of text.matchAll(/\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})\b/gi)) add(m[1]);
  if (/\b(?:ssh|sshd|http|server|listen|qemu|hostfwd)\b/i.test(text)) {
    for (const m of text.matchAll(/\bport\s+(\d{2,5})\b/gi)) add(m[1]);
    for (const m of text.matchAll(/\b(?:PORT|port)\s*=\s*['"]?(\d{2,5})\b/g)) add(m[1]);
  }
  return out.slice(0, 4);
}

function buildTcpPortBehaviorCheck(ports = []) {
  const selected = [...new Set((Array.isArray(ports) ? ports : [])
    .map((p) => Number(p))
    .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535))]
    .slice(0, 2);
  if (!selected.length) return "";
  const body = [
    "set -e",
    "for port in " + selected.join(" ") + "; do",
    "  ok=0",
    "  i=0",
    "  while [ \"$i\" -lt 30 ]; do",
    "    i=$((i + 1))",
    "    if command -v nc >/dev/null 2>&1 && nc -z 127.0.0.1 \"$port\" >/dev/null 2>&1; then ok=1; break; fi",
    "    if bash -c \"</dev/tcp/127.0.0.1/$port\" >/dev/null 2>&1; then ok=1; break; fi",
    "    sleep 2",
    "  done",
    "  test \"$ok\" = 1",
    "  echo \"omega-port-open:$port\"",
    "done",
  ].join("\n");
  return "sh -c " + shQuote(wrapShellSentinelCheck(body, "omega-port-open:", "producer port smoke"));
}

function buildTb2ScriptSmokeChecks(script = "") {
  const behaviorChecks = [];
  const structuralChecks = [];
  const touchedPaths = touchedAppPaths(script);
  const sourceRunCheck = buildTb2RunnableSourceBehaviorCheck(touchedPaths);
  const portCheck = buildTcpPortBehaviorCheck(inferPublicTcpPorts(script));
  if (sourceRunCheck) behaviorChecks.push(sourceRunCheck);
  if (portCheck) behaviorChecks.push(portCheck);
  const outputCheck = buildTb2GeneratedOutputSmokeCheck(inferTb2ScriptGeneratedArtifactPaths(script));
  if (outputCheck) structuralChecks.push(outputCheck);
  return {
    behaviorChecks,
    structuralChecks,
    checks: [...behaviorChecks, ...structuralChecks],
  };
}

function buildTb2ScriptBehaviorChecks(script = "") {
  return buildTb2ScriptSmokeChecks(script).behaviorChecks;
}

function processCleanupShim() {
  return [
    "mkdir -p /tmp/omega-proof-bin",
    "if ! command -v pkill >/dev/null 2>&1; then cat > /tmp/omega-proof-bin/pkill <<'OMEGA_PKILL'\n#!/bin/sh\nexit 0\nOMEGA_PKILL\nchmod +x /tmp/omega-proof-bin/pkill; fi",
    "if ! command -v pgrep >/dev/null 2>&1; then cat > /tmp/omega-proof-bin/pgrep <<'OMEGA_PGREP'\n#!/bin/sh\nexit 1\nOMEGA_PGREP\nchmod +x /tmp/omega-proof-bin/pgrep; fi",
  ].join("\n");
}

function tb2AutoSmokePlanForScript(c, index) {
  const script = candidateScript(c);
  if (!script) return null;
  const paths = touchedAppPaths(script);
  const smokeChecks = buildTb2ScriptSmokeChecks(script);
  const behaviorChecks = smokeChecks.behaviorChecks;
  const structuralChecks = smokeChecks.structuralChecks;
  const checks = [...smokeChecks.checks];
  for (const p of paths.slice(0, 3)) {
    checks.push("test -s " + shQuote(p));
    if (/\.py$/i.test(p)) checks.push("python3 -m py_compile " + shQuote(p));
    else if (/\.(?:sh|bash)$/i.test(p)) checks.push("bash -n " + shQuote(p));
    else if (/\.(?:js|mjs|cjs)$/i.test(p)) checks.push("node --check " + shQuote(p));
  }
  const check = checks.length ? checks.join("\n") : "test -n \"$(find /app -maxdepth 3 -type f -mmin -10 2>/dev/null | head -1)\"";
  return {
    protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
    ok: true,
    candidateIndex: index,
    by: clean(c && c.by, 80),
    pathCount: paths.length,
    behaviorCount: behaviorChecks.length,
    structuralCount: structuralChecks.length,
    command: [
      "cat > /tmp/omega_candidate_proof.sh <<'OMEGA_CANDIDATE_PROOF'",
      script,
      "OMEGA_CANDIDATE_PROOF",
      processCleanupShim(),
      "PATH=/tmp/omega-proof-bin:$PATH bash /tmp/omega_candidate_proof.sh",
      check,
    ].join("\n"),
    reason: behaviorChecks.length
      ? "script-candidate-with-public-behavior-check"
      : (structuralChecks.length
          ? "script-candidate-with-public-output-sanity-check"
          : (paths.length ? "script-candidate-with-public-path-check" : "script-candidate-with-public-recent-file-check")),
  };
}

export function buildTb2AutoSmokeProofCommands(candidates = [], options = {}) {
  const plans = [];
  const rejected = [];
  const seenWorkContainers = new Set();
  const requireSemanticProof = envFlag(options.env || process.env, "OMEGA_TB2_WORK_CONTAINER_SEMANTIC_PROOF", true);
  const list = Array.isArray(candidates) ? candidates : [];
  for (let index = list.length - 1; index >= 0; index--) {
    const c = list[index];
    const workContainer = candidateWorkContainerName(c);
    if (workContainer && seenWorkContainers.has(workContainer)) continue;
    const proof = computedWorkContainerProof(c, options, index);
    if (!proof) continue;
    if (requireSemanticProof && tb2WorkContainerSemanticWeak(proof)) {
      rejected.push({
        candidateIndex: index,
        by: clean(c && c.by, 80),
        reason: "tb2-work-container-semantic-proof-weak",
        semanticQuality: proof.semanticQuality || null,
      });
      continue;
    }
    const paths = safeTb2ProducerPaths(proof.meaningfulPaths);
    const command = buildTb2WorkContainerSmokeCommand(paths);
    if (!command) continue;
    if (workContainer) seenWorkContainers.add(workContainer);
    plans.push({
      protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
      ok: true,
      candidateIndex: index,
      by: clean(c && c.by, 80),
      workContainer,
      pathCount: paths.length,
      paths: paths.slice(0, 12),
      workContainerArtifactProof: proof,
      command,
      reason: tb2ImageProducerPaths(paths).length
        ? "work-container-candidate-with-public-structural-image-check"
        : "work-container-candidate-with-public-path-check",
    });
  }
  for (let index = list.length - 1; index >= 0; index--) {
    const c = list[index];
    const plan = tb2AutoSmokePlanForScript(c, index);
    if (plan) {
      const attachable = attachableScriptWorkContainer(c, options, index);
      if (attachable && attachable.container) {
        plan.workContainer = attachable.container;
        plan.workContainerBinding = attachable.reason;
        if (attachable.proof) plan.workContainerArtifactProof = attachable.proof;
      } else if (candidateWorkContainerName(c)) {
        plan.droppedWorkContainer = candidateWorkContainerName(c);
        plan.workContainerBinding = "dropped-stale-or-unproven";
      }
      plans.push(plan);
    }
  }
  const limit = Math.max(1, Math.min(12, Math.floor(Number(options.limit || 0)) || 4));
  return plans.length
    ? { protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL, ok: true, plans: plans.slice(0, limit), totalPlans: plans.length, rejected: rejected.slice(0, 8), reason: "tb2-auto-smoke-plans" }
    : { protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL, ok: false, plans: [], totalPlans: 0, rejected: rejected.slice(0, 8), reason: rejected.length ? "tb2-work-container-semantic-proof-weak" : "no-tb2-script-candidate-for-auto-smoke" };
}

export function buildTb2AutoSmokeProofCommand(candidates = [], options = {}) {
  const batch = buildTb2AutoSmokeProofCommands(candidates, options);
  if (batch && batch.ok && Array.isArray(batch.plans) && batch.plans.length) return batch.plans[0];
  return { protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL, ok: false, reason: batch && batch.reason || "no-tb2-script-candidate-for-auto-smoke" };
}

export function summarizeProducerProofCandidates(candidates = []) {
  const summary = {
    total: 0,
    gradable: 0,
    verified: 0,
    patch: 0,
    code: 0,
    answer: 0,
    workContainer: 0,
  };
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c) continue;
    summary.total += 1;
    const kind = candidateKind(c);
    if (kind !== "empty") summary.gradable += 1;
    if (isVerified(c)) summary.verified += 1;
    if (kind === "patch") summary.patch += 1;
    else if (kind === "code") summary.code += 1;
    else if (kind === "answer") summary.answer += 1;
    else if (kind === "work-container") summary.workContainer += 1;
  }
  return summary;
}

function pickProofRole(benchmark, pipeline = []) {
  const roles = pipelineRoles(pipeline);
  const prefs = normBenchmark(benchmark) === "tb2"
    ? ["test_runner", "patch_surgeon", "toolsmith", "environment_operator", "reviewer", "engineer", "lead"]
    : ["test_runner", "patch_surgeon", "reviewer", "code_localizer", "engineer", "lead"];
  for (const pref of prefs) if (roles.includes(pref)) return pref;
  return roles[0] || "test_runner";
}

function requiredTool(benchmark) {
  const bench = normBenchmark(benchmark);
  if (bench === "tb2") return "run_task_smoke";
  if (bench === "swe") return "run_command";
  return "execution_check";
}

export function tb2ProofRoleWorkContainerCandidate({
  role = "",
  workContainer = "",
  proof = null,
  note = "producer-proof-live-work-container",
} = {}) {
  const container = clean(workContainer, 240);
  if (!container || !proof || proof.ok !== true) return null;
  return {
    by: clean(role || "test_runner", 80) || "test_runner",
    workContainer: container,
    tb2WorkContainer: container,
    workContainerArtifactProof: proof,
    note: clean(note, 180) || "producer-proof-live-work-container",
  };
}

function compactMultiline(value, max = 360) {
  const text = clean(value, max * 3).replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  return text.slice(0, max - 1) + "…";
}

export function summarizeProducerProofToolResult({ benchmark = "", phase = "", result = null, error = "" } = {}) {
  const bench = normBenchmark(benchmark);
  const r = result && typeof result === "object" ? result : {};
  const fields = [
    phase ? "phase=" + clean(phase, 80) : "",
    "benchmark=" + bench,
  ];
  if ("exitCode" in r) fields.push("exitCode=" + String(r.exitCode));
  if ("patchApplied" in r) fields.push("patchApplied=" + String(r.patchApplied));
  if ("verified" in r) fields.push("verified=" + String(!!r.verified));
  if ("ok" in r) fields.push("ok=" + String(!!r.ok));
  if ("candidateQueued" in r) fields.push("candidateQueued=" + String(!!r.candidateQueued));
  if ("candidateCount" in r) fields.push("candidateCount=" + String(Number(r.candidateCount || 0)));
  if ("sweVerified" in r) fields.push("sweVerified=" + String(!!r.sweVerified));
  if ("tb2Verified" in r) fields.push("tb2Verified=" + String(!!r.tb2Verified));
  if ("strong" in r) fields.push("strong=" + String(!!r.strong));
  if ("strength" in r) fields.push("strength=" + clean(r.strength, 80));
  const messages = [];
  if (error) messages.push("error=" + compactMultiline(error, 240));
  if (r.diagnostic) messages.push("diagnostic=" + compactMultiline(r.diagnostic, 700));
  if (r.failure) messages.push("failure=" + compactMultiline(r.failure, 700));
  if (r.reason) messages.push("reason=" + compactMultiline(r.reason, 240));
  if (r.next) messages.push("next=" + compactMultiline(r.next, 320));
  if (r.stderr) messages.push("stderr=" + compactMultiline(r.stderr, 420));
  if (r.stdout) messages.push("stdout=" + compactMultiline(r.stdout, 420));
  return fields.filter(Boolean).join(" ") + (messages.length ? " | " + messages.join(" | ") : "");
}

export function renderProducerProofObligationPrompt(decision = {}, ctx = {}) {
  if (!decision || decision.protocol !== PRODUCER_PROOF_OBLIGATION_PROTOCOL) return "";
  const bench = normBenchmark(decision.benchmark);
  const summary = decision.summary || {};
  const taskId = clean(decision.taskId || ctx.taskId, 160);
  const evidence = [
    "Current candidate summary: total=" + Number(summary.total || 0) +
      " gradable=" + Number(summary.gradable || 0) +
      " verified=" + Number(summary.verified || 0) +
      " patch=" + Number(summary.patch || 0) +
      " answer=" + Number(summary.answer || 0) +
      " workContainer=" + Number(summary.workContainer || 0) + ".",
  ];
  const candidateEvidence = Array.isArray(decision.candidateEvidence) && decision.candidateEvidence.length
    ? decision.candidateEvidence
    : producerProofCandidateEvidence(ctx.candidates || []);
  const candidateBlock = candidateEvidence.length ? ["Candidate artifacts available for proof:", ...candidateEvidence] : [];
  if (bench === "tb2") {
    return [
      "[PRODUCER-PROOF OBLIGATION] task=" + taskId,
      "The committee has a heavy TB2 artifact, but no producer-side execution proof yet. Do not certify prose or finalizer text.",
      ...evidence,
      ...candidateBlock,
      "If a candidate is a shell script answer, run/adapt that script in the live task container before smoke verification.",
      "Use the live task container. If the deliverable is missing, create or edit it with write_file/edit_file/terminal_exec first.",
      "Then run run_task_smoke({command:\"<public task-local check that exercises the deliverable>\", submit:true}).",
      "The smoke command must be behavioral. A bare ./program, compile-only command, file-exists check, or image-format-only check is structural and will not queue a verified candidate.",
      "For generated images/files, run the producer and assert task-specific public properties with python/node/assert/cmp/diff; header/dimensions/nonblank checks are only structural smoke and are not enough by themselves.",
      "The command must not touch /tests, /logs/verifier, solution files, or hidden grader paths.",
      "If the smoke command fails, fix the artifact and run run_task_smoke again. A passing run queues the verified work container.",
    ].join("\n");
  }
  if (bench === "swe") {
    return [
      "[PRODUCER-PROOF OBLIGATION] task=" + taskId,
      "The committee has a heavy SWE patch candidate, but no run_command-verified patch yet. Do not certify a patch that only applies.",
      ...evidence,
      ...candidateBlock,
      "Use the current team patch if present. First identify or run the relevant repo test/reproducer on the buggy code, then run the same command with the patch applied.",
      "Call run_command with a real test/build command that exercises the changed behavior. A passing real test runner with the patch applied queues the verified patch.",
      "If no patch exists, localize the issue and create a minimal patch before running run_command.",
    ].join("\n");
  }
  return [
    "[PRODUCER-PROOF OBLIGATION] task=" + taskId,
    "Produce an execution-backed proof before certification.",
    ...evidence,
    ...candidateBlock,
  ].join("\n");
}

export function renderProducerProofRetryPrompt(decision = {}, outcome = {}) {
  if (!decision || decision.protocol !== PRODUCER_PROOF_OBLIGATION_PROTOCOL) return "";
  const bench = normBenchmark(decision.benchmark);
  const tool = clean(decision.requiredTool || requiredTool(bench), 80);
  const taskId = clean(decision.taskId, 160);
  const reason = clean(outcome.reason || "previous proof attempt did not queue a verified candidate", 240);
  const finding = clean(outcome.finding || outcome.note || "", 900);
  const structuralRetry = /smoke-was-structural|strong=false|strength=structural|evidence was weak|structural-public-smoke/i.test(reason + " " + finding);
  const strictToolRetry = /did-not-call-required-tool|queued-artifact-without-producer-proof/.test(reason) || structuralRetry;
  return [
    "[PRODUCER-PROOF RETRY] task=" + taskId,
    "The previous proof attempt is not accepted: " + reason + ".",
    finding ? "Evidence: " + finding : "",
    "This step is not complete until a verified candidate is queued by " + tool + ".",
    strictToolRetry
      ? "Queued artifacts, work-container changes, and prose are not accepted as producer proof unless " + tool + " is called in this run and queues the verified candidate."
      : "",
    ...(Array.isArray(decision.candidateEvidence) && decision.candidateEvidence.length ? ["Candidate artifacts still available for proof:", ...decision.candidateEvidence] : []),
    bench === "tb2"
      ? (strictToolRetry
          ? "First proof tool call in this retry must be run_task_smoke({command:\"<behavioral public check that runs the deliverable and asserts expected public properties>\", submit:true}). If it returns strong=false or candidateQueued=false, immediately rerun with a stronger assertion; do not finish with prose."
          : "Create/edit the deliverable in the live task container if needed, then call run_task_smoke({command:\"<behavioral public check>\", submit:true}). Do not finish with prose.")
      : (strictToolRetry
          ? "First proof tool call in this retry must be run_command with a real test/build command that exercises the changed behavior. If it fails, fix the patch and call run_command again. Do not finish with prose before the proof tool."
          : "Create/edit the patch if needed, then call run_command with a real test/build command. Do not finish with prose."),
  ].filter(Boolean).join("\n");
}

export function producerProofRuntimePlan({
  benchmark = "",
  env = process.env,
  scheduledWallMs = 0,
  scheduledMaxTurns = 0,
} = {}) {
  const bench = normBenchmark(benchmark);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const explicitWall = envInt(env, "OMEGA_ORG_PRODUCER_PROOF_WALL_MS", 0);
  const explicitTurns = envInt(env, "OMEGA_ORG_PRODUCER_PROOF_TURNS", 0);
  const fallbackWall = heavy ? 180000 : 120000;
  const fallbackTurns = heavy ? 16 : 8;
  const floorWall = heavy ? 60000 : 10000;
  const floorTurns = heavy ? 4 : 1;
  // Producer proof is a bounded gate, not another full solver lane. Role
  // schedules can be hours/256 turns for hard tasks; inheriting them here turns
  // proof into a second open-ended investigation and prevents oracle closure.
  // Explicit env overrides remain available when an operator wants a longer gate.
  const plannedWall = fallbackWall;
  const plannedTurns = fallbackTurns;
  return {
    protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
    benchmark: bench,
    wallMs: Math.max(floorWall, explicitWall > 0 ? explicitWall : plannedWall),
    maxTurns: Math.max(floorTurns, explicitTurns > 0 ? explicitTurns : plannedTurns),
    attempts: Math.max(1, envInt(env, "OMEGA_ORG_PRODUCER_PROOF_ATTEMPTS", 2)),
    reason: explicitWall > 0 || explicitTurns > 0 ? "env-configured-proof-budget" : "proof-budget-decoupled-from-short-role-slice",
  };
}

export function producerProofAutoSmokeFirstDecision({
  benchmark = "",
  decision = {},
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark || decision.benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE", true);
  const needsProof = !!(decision && decision.needsProofDelegate);
  const supported = bench === "tb2" || bench === "swe";
  return {
    protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
    benchmark: bench,
    enabled,
    needsProof,
    runFirst: !!(enabled && needsProof && supported),
    requiredTool: clean(decision.requiredTool || requiredTool(bench), 80),
    phase: bench === "swe" ? "auto-swe-smoke" : "auto-smoke",
    reason: !enabled
      ? "auto-smoke-disabled"
      : (!needsProof
          ? "no-proof-delegate-needed"
          : (supported ? "deterministic-proof-before-delegate" : "no-deterministic-proof-for-benchmark")),
  };
}

export function producerProofOutcomeDecision({
  decision = {},
  run = {},
  verifiedCandidateQueued = false,
  candidateCount = 0,
} = {}) {
  const verified = !!verifiedCandidateQueued;
  const needsProof = !!(decision && decision.needsProofDelegate);
  const runOk = !!(run && run.ok);
  const runArtifactQueued = !!(run && run.artifactQueued);
  const hasProofToolCalled = !!(run && Object.prototype.hasOwnProperty.call(run, "proofToolCalled"));
  const proofToolCalled = hasProofToolCalled ? run.proofToolCalled === true : null;
  const finding = clean(run && run.finding, 1400);
  const structuralSmoke = /strong=false|strength=structural|evidence was weak|structural-public-smoke|candidateQueued=false/i.test(finding + " " + clean(run && (run.note || run.message || run.reason), 400));
  let reason = verified ? "verified-candidate-queued" : "proof-delegate-did-not-queue-verified-candidate";
  if (!verified && needsProof && proofToolCalled === false) {
    reason = "proof-delegate-did-not-call-required-tool";
  } else if (!verified && needsProof && runArtifactQueued) {
    reason = "proof-delegate-queued-artifact-without-producer-proof";
  } else if (!verified && needsProof && runOk && structuralSmoke) {
    reason = "proof-delegate-smoke-was-structural";
  }
  return {
    protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
    ok: verified,
    producerProof: verified,
    artifactQueued: verified,
    needsRetry: needsProof && !verified,
    reason,
    role: clean(decision.role || run.role || "test_runner", 120),
    requiredTool: clean(decision.requiredTool || run.requiredProofTool || requiredTool(decision.benchmark), 80),
    proofToolCalled,
    candidateCount: Number(candidateCount || run.candidateCount || 0),
    runOk,
    runArtifactQueued,
    finding,
    note: clean(run && (run.note || run.message || run.reason), 240),
  };
}

export function producerProofObligationDecision({
  benchmark = "",
  taskId = "",
  candidates = [],
  pipeline = [],
  verifiedCandidateQueued = false,
  won = false,
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_PRODUCER_PROOF_OBLIGATION", true);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const summary = summarizeProducerProofCandidates(candidates);
  const candidateEvidence = producerProofCandidateEvidence(candidates);
  const role = pickProofRole(bench, pipeline);
  const tool = requiredTool(bench);
  const base = {
    protocol: PRODUCER_PROOF_OBLIGATION_PROTOCOL,
    enabled,
    benchmark: bench,
    taskId: clean(taskId, 160),
    heavy,
    summary,
    candidateEvidence,
    role,
    requiredTool: tool,
    needsProofDelegate: false,
    reason: "",
  };
  if (!enabled) return { ...base, reason: "disabled" };
  if (!heavy) return { ...base, reason: "not-heavy-benchmark" };
  if (won) return { ...base, reason: "already-won" };
  if (verifiedCandidateQueued || summary.verified > 0) return { ...base, reason: "producer-proof-already-present" };
  if (summary.gradable === 0) return { ...base, reason: "no-gradable-candidate-yet" };
  const decision = {
    ...base,
    needsProofDelegate: true,
    reason: "heavy-candidate-lacks-producer-execution-proof",
  };
  return {
    ...decision,
    instruction: renderProducerProofObligationPrompt(decision, { taskId, candidates }),
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[producer-proof-obligation-selftest] FAIL " + name));
  const pipeline = ["problem_framer", "patch_surgeon", "test_runner", "reviewer"];
  const tb2 = producerProofObligationDecision({ benchmark: "tb2", taskId: "x", pipeline, candidates: [{ answer: "cat > /app/x <<'EOF'\n1\nEOF" }], env: {} });
  ok("tb2 unverified candidate needs proof delegate", tb2.needsProofDelegate && tb2.role === "test_runner" && tb2.requiredTool === "run_task_smoke");
  ok("tb2 prompt names run_task_smoke", /run_task_smoke/.test(tb2.instruction));
  ok("tb2 prompt includes candidate artifact", /cat > \/app\/x/.test(tb2.instruction));
  const budget = producerProofRuntimePlan({ benchmark: "tb2", scheduledWallMs: 30000, scheduledMaxTurns: 3, env: {} });
  ok("tb2 proof budget does not inherit short role slice", budget.wallMs >= 180000 && budget.maxTurns >= 16 && budget.attempts === 2);
  const capped = producerProofRuntimePlan({ benchmark: "swe", scheduledWallMs: 900000, scheduledMaxTurns: 256, env: {} });
  ok("swe proof budget does not inherit full solver lane", capped.wallMs === 180000 && capped.maxTurns === 16);
  const retry = renderProducerProofRetryPrompt(tb2, { reason: "no proof" });
  ok("retry prompt requires required tool", /run_task_smoke/.test(retry) && /not complete/.test(retry));
  const outcomeNo = producerProofOutcomeDecision({ decision: tb2, run: { ok: true, artifactQueued: true }, verifiedCandidateQueued: false, candidateCount: 2 });
  ok("unverified delegate output is not producer proof", !outcomeNo.ok && !outcomeNo.producerProof && outcomeNo.needsRetry && outcomeNo.reason === "proof-delegate-queued-artifact-without-producer-proof");
  const outcomeMissingTool = producerProofOutcomeDecision({ decision: tb2, run: { ok: false, artifactQueued: false, proofToolCalled: false }, verifiedCandidateQueued: false, candidateCount: 2 });
  ok("missing required proof tool has specific reason", outcomeMissingTool.reason === "proof-delegate-did-not-call-required-tool" && outcomeMissingTool.proofToolCalled === false);
  const strictRetry = renderProducerProofRetryPrompt(tb2, outcomeMissingTool);
  ok("strict retry makes proof tool first-class", /First proof tool call/.test(strictRetry) && /Queued artifacts/.test(strictRetry) && /run_task_smoke/.test(strictRetry));
  const structuralOutcome = producerProofOutcomeDecision({
    decision: tb2,
    run: { ok: true, proofToolCalled: true, artifactQueued: false, finding: "phase=producer-proof benchmark=tb2 exitCode=0 ok=true candidateQueued=false strong=false strength=structural | next=rerun with behavioral public assertion" },
    verifiedCandidateQueued: false,
    candidateCount: 2,
  });
  ok("structural smoke has precise retry reason", structuralOutcome.reason === "proof-delegate-smoke-was-structural" && structuralOutcome.needsRetry);
  const structuralRetry = renderProducerProofRetryPrompt(tb2, structuralOutcome);
  ok("structural retry asks for behavioral assertion", /behavioral public check/.test(structuralRetry) && /strong=false/.test(structuralRetry));
  const outcomeYes = producerProofOutcomeDecision({ decision: tb2, run: { ok: true }, verifiedCandidateQueued: true, candidateCount: 3 });
  ok("verified queued candidate is producer proof", outcomeYes.ok && outcomeYes.producerProof && !outcomeYes.needsRetry);
  const autoFirst = producerProofAutoSmokeFirstDecision({ benchmark: "tb2", decision: tb2, env: {} });
  ok("heavy proof prefers deterministic auto-smoke before delegate", autoFirst.runFirst && autoFirst.requiredTool === "run_task_smoke");
  const autoOff = producerProofAutoSmokeFirstDecision({ benchmark: "tb2", decision: tb2, env: { OMEGA_ORG_PRODUCER_PROOF_AUTO_SMOKE: "0" } });
  ok("auto-smoke-first respects disable flag", !autoOff.runFirst && autoOff.reason === "auto-smoke-disabled");
  const auto = buildTb2AutoSmokeProofCommand([{ by: "builder", answer: "cat > /app/filter.py <<'PY'\nprint(1)\nPY" }]);
  ok("auto smoke builds public command from script candidate", auto.ok && /run_task_smoke/.test("run_task_smoke") && /python3 -m py_compile/.test(auto.command));
  const qemuAuto = buildTb2AutoSmokeProofCommand([{ by: "qemu", answer: "#!/bin/bash\ncat > /app/configure_alpine.exp <<'EOF'\nspawn qemu-system-x86_64 -nic user,hostfwd=tcp::2222-:22 -nographic\nEOF\nnohup /app/configure_alpine.exp >/app/qemu.log 2>&1 &\n" }]);
  ok("auto smoke adds behavioral public port check for qemu/ssh scripts", qemuAuto.ok && qemuAuto.reason === "script-candidate-with-public-behavior-check" && qemuAuto.behaviorCount === 1 && /omega-port-open/.test(qemuAuto.command) && /2222/.test(qemuAuto.command));
  const generatedImageAuto = buildTb2AutoSmokeProofCommand([{ by: "repair", answer: "cat > /app/mystery.c <<'C'\n#include <stdio.h>\nint main(){ FILE *f=fopen(\"image.ppm\",\"wb\"); fputs(\"P3 1 1 255\\n255 0 0\\n\", f); fclose(f); return 0; }\nC\ngcc /app/mystery.c -o /app/reversed && /app/reversed\n" }]);
  ok("script auto smoke runs generated source and keeps image sanity check", generatedImageAuto.ok && generatedImageAuto.reason === "script-candidate-with-public-behavior-check" && generatedImageAuto.behaviorCount === 1 && generatedImageAuto.structuralCount === 1 && /producer image smoke ok/.test(generatedImageAuto.command) && /omega-behavior-run-ok/.test(generatedImageAuto.command) && /\/app\/image\.ppm/.test(generatedImageAuto.command));
  const gpt2Auto = buildTb2AutoSmokeProofCommand([{ by: "coder", answer: "cat > /app/gpt2.c <<'C'\n#include <stdio.h>\nint main(int argc,char**argv){puts(argc>3?argv[3]:\"Hello world\");return 0;}\nC\n" }]);
  ok("script auto smoke adds GPT-2 public compile/run behavior check", gpt2Auto.ok && gpt2Auto.reason === "script-candidate-with-public-behavior-check" && gpt2Auto.behaviorCount === 1 && /gpt2-124M\.ckpt/.test(gpt2Auto.command) && /vocab\.bpe/.test(gpt2Auto.command) && /codegolf source under 5000/.test(gpt2Auto.command) && /omega-behavior-run-ok/.test(gpt2Auto.command));
  const wcAuto = buildTb2AutoSmokeProofCommand([{ by: "runner", workContainer: "omega-tb2-work-x", workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/image.ppm", "/tmp/ignore", "/app/../bad"] } }]);
  ok("auto smoke builds public command from work-container proof", wcAuto.ok && wcAuto.by === "runner" && wcAuto.pathCount === 1 && /producer smoke ok/.test(wcAuto.command));
  ok("auto smoke preserves work-container proof for candidate audit", wcAuto.workContainerArtifactProof && wcAuto.workContainerArtifactProof.ok === true);
  ok("auto smoke carries target work-container for exact execution", wcAuto.workContainer === "omega-tb2-work-x");
  ok("auto smoke adds public image artifact sanity for image outputs", /producer image smoke ok/.test(wcAuto.command) && /bad ppm header/.test(wcAuto.command));
  ok("image smoke has portable interpreter and shell fallback", /command -v python3/.test(wcAuto.command) && /command -v node/.test(wcAuto.command) && /producer image smoke ok shell/.test(wcAuto.command));
  ok("image smoke emits structural sentinel for producer proof diagnostics", /grep -q/.test(wcAuto.command) && /producer image smoke ok/.test(wcAuto.command));
  ok("image smoke preserves failure diagnostics", /OMEGA_SMOKE_OUTPUT/.test(wcAuto.command) && /producer image smoke missing sentinel/.test(wcAuto.command) && !/\)\s*\|\s*grep -q 'producer image smoke ok'/.test(wcAuto.command));
  ok("work-container preflight explains missing artifacts", /missing artifact path: \/app\/image\.ppm/.test(wcAuto.command) && /empty required artifact path: \/app\/image\.ppm/.test(wcAuto.command));
  ok("port smoke preserves failure diagnostics", /OMEGA_SMOKE_OUTPUT/.test(qemuAuto.command) && /producer port smoke missing sentinel/.test(qemuAuto.command) && !/\)\s*\|\s*grep -q 'omega-port-open:'/.test(qemuAuto.command));
  const weakWcAuto = buildTb2AutoSmokeProofCommand([{ by: "runner", workContainer: "omega-tb2-work-weak", workContainerArtifactProof: { ok: true, semanticQuality: { ok: false, reason: "shallow-deliverable-source" }, meaningfulPaths: ["/app/image.ppm", "/app/mystery.c", "/app/disasm.txt"] } }]);
  ok("semantic-weak work-container proof is rejected before smoke", !weakWcAuto.ok && weakWcAuto.reason === "tb2-work-container-semantic-proof-weak");
  const logHeavyWcAuto = buildTb2AutoSmokeProofCommand([{ by: "runner", workContainer: "omega-tb2-work-z", workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/stdout.log", "/app/stderr.log", "/app/test_err.txt", "/app/image.ppm", "/app/mystery.c"] } }]);
  ok("auto smoke prioritizes durable artifacts before transient logs", logHeavyWcAuto.ok && logHeavyWcAuto.command.indexOf("/app/image.ppm") >= 0 && logHeavyWcAuto.command.indexOf("/app/image.ppm") < logHeavyWcAuto.command.indexOf("/app/stdout.log"));
  ok("auto smoke does not require transient logs to be non-empty", logHeavyWcAuto.ok && /missing artifact path: \/app\/stdout\.log/.test(logHeavyWcAuto.command) && !/empty required artifact path: \/app\/stdout\.log/.test(logHeavyWcAuto.command) && !/empty required artifact path: \/app\/stderr\.log/.test(logHeavyWcAuto.command));
  const serviceWcAuto = buildTb2AutoSmokeProofCommand([{ by: "runner", workContainer: "omega-tb2-work-service", workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/git/server/hooks/post-receive", "/var/www/html/index.html"] } }]);
  ok("auto smoke preserves service artifact paths", serviceWcAuto.ok && /\/git\/server\/hooks\/post-receive/.test(serviceWcAuto.command) && /\/var\/www\/html\/index\.html/.test(serviceWcAuto.command));
  const dynamicWcAuto = buildTb2AutoSmokeProofCommand([{ by: "runner", workContainer: "omega-tb2-work-y" }], {
    workContainerArtifactProof: (candidate, context) => context.container === "omega-tb2-work-y" ? { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/out.txt", "/app/solver.py"] } : { ok: false },
  });
  ok("auto smoke can ground missing work-container proof through runtime hook", dynamicWcAuto.ok && dynamicWcAuto.by === "runner" && dynamicWcAuto.pathCount === 2 && /\/app\/out\.txt/.test(dynamicWcAuto.command));
  const staleCheckpointAuto = buildTb2AutoSmokeProofCommand([{ by: "stale", workContainer: "omega-tb2-work-stale", workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/old.py"] } }], {
    workContainerArtifactProof: () => ({ ok: false, reason: "container missing" }),
  });
  ok("runtime hook rejects stale checkpoint work-container proof", !staleCheckpointAuto.ok && staleCheckpointAuto.reason === "no-tb2-script-candidate-for-auto-smoke");
  // A GONE container: the real org callback returns null when tb2WorkContainerExists(wc) is false.
  // Only that (dead binding) should be dropped.
  const staleScriptAuto = buildTb2AutoSmokeProofCommand([{ by: "stale-script", answer: "cat > /app/check.py <<'PY'\nprint('ok')\nPY", workContainer: "omega-tb2-work-stale" }], {
    workContainerArtifactProof: () => null,
  });
  ok("script auto smoke drops dead (missing) work container binding", staleScriptAuto.ok && staleScriptAuto.reason === "script-candidate-with-public-behavior-check" && !staleScriptAuto.workContainer && staleScriptAuto.droppedWorkContainer === "omega-tb2-work-stale" && staleScriptAuto.workContainerBinding === "dropped-stale-or-unproven");
  // An ALIVE container the heuristic can't prove meaningful changes for (ok:false) must be KEPT —
  // the official grader decides. Dropping it here is what zeroed out TB2 wins on 2026-07-07.
  const unprovenScriptAuto = buildTb2AutoSmokeProofCommand([{ by: "unproven-script", answer: "cat > /app/check.py <<'PY'\nprint('ok')\nPY", workContainer: "omega-tb2-work-unproven" }], {
    workContainerArtifactProof: () => ({ ok: false, meaningfulPaths: [], reason: "no-meaningful-workdir-change" }),
  });
  ok("script auto smoke keeps alive-but-unproven work container binding", unprovenScriptAuto.ok && unprovenScriptAuto.workContainer === "omega-tb2-work-unproven" && unprovenScriptAuto.workContainerBinding === "unproven" && !unprovenScriptAuto.droppedWorkContainer);
  const liveScriptBatch = buildTb2AutoSmokeProofCommands([{ by: "live-script", answer: "cat > /app/check.py <<'PY'\nprint('ok')\nPY", workContainer: "omega-tb2-work-live" }], {
    workContainerArtifactProof: () => ({ ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/check.py"] }),
    limit: 4,
  });
  const liveScriptAuto = liveScriptBatch.ok ? liveScriptBatch.plans.find((p) => /omega_candidate_proof/.test(p.command || "")) : null;
  ok("script auto smoke keeps runtime-proven work container binding", liveScriptAuto && liveScriptAuto.workContainer === "omega-tb2-work-live" && liveScriptAuto.workContainerBinding === "runtime-proof" && liveScriptAuto.workContainerArtifactProof && liveScriptAuto.workContainerArtifactProof.ok === true);
  const roleContainer = tb2ProofRoleWorkContainerCandidate({ role: "test_runner", workContainer: "omega-tb2-work-live", proof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/image.ppm"] } });
  ok("proof role live container can become auto-smoke candidate", roleContainer && roleContainer.by === "test_runner" && roleContainer.workContainer === "omega-tb2-work-live");
  const autoBatch = buildTb2AutoSmokeProofCommands([
    { by: "first", answer: "cat > /app/a.py <<'PY'\nprint(1)\nPY" },
    { by: "second", answer: "cat > /app/b.py <<'PY'\nprint(2)\nPY" },
  ], { limit: 2 });
  ok("auto smoke exposes bounded newest-first candidate plans", autoBatch.ok && autoBatch.plans.length === 2 && autoBatch.totalPlans === 2 && autoBatch.plans[0].by === "second" && autoBatch.plans[1].by === "first");
  const duplicateContainerBatch = buildTb2AutoSmokeProofCommands([
    { by: "old", workContainer: "omega-tb2-work-same", workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/old.py"] } },
    { by: "new", workContainer: "omega-tb2-work-same", workContainerArtifactProof: { ok: true, semanticQuality: { ok: true, reason: "material-deliverable-source" }, meaningfulPaths: ["/app/new.py"] } },
  ], { limit: 4 });
  ok("auto smoke de-duplicates containers and keeps newest proof", duplicateContainerBatch.ok && duplicateContainerBatch.plans.length === 1 && duplicateContainerBatch.plans[0].by === "new" && /\/app\/new\.py/.test(duplicateContainerBatch.plans[0].command));
  ok("script replay includes process cleanup shim", /omega-proof-bin\/pkill/.test(qemuAuto.command) && /omega-proof-bin\/pgrep/.test(qemuAuto.command));
  const sweAuto = buildSweAutoSmokeProofCommand([{ by: "builder", patch: "diff --git a/internal/x.go b/internal/x.go\n--- a/internal/x.go\n+++ b/internal/x.go\n@@ -1 +1 @@\n-a\n+b\n" }]);
  ok("swe auto smoke builds public go test command from patch paths", sweAuto.ok && /go test/.test(sweAuto.command) && sweAuto.patch.includes("internal/x.go"));
  const pyAuto = buildSweAutoSmokeProofCommand([{ by: "py-builder", patch: "diff --git a/lib/ansible/plugins/connection/ssh.py b/lib/ansible/plugins/connection/ssh.py\n--- a/lib/ansible/plugins/connection/ssh.py\n+++ b/lib/ansible/plugins/connection/ssh.py\n@@ -1 +1 @@\n-a\n+b\n" }]);
  ok("swe python auto smoke discovers related tests from test roots", pyAuto.ok && pyAuto.command.includes("for root in test tests testing") && pyAuto.command.includes("test_${stem}.py") && !pyAuto.command.includes("pytest -q './lib/ansible/plugins/connection'"));
  const groundedAuto = buildSweAutoSmokeProofCommand([
    { by: "good", patch: "diff --git a/server.go b/server.go\n--- a/server.go\n+++ b/server.go\n@@ -1 +1 @@\n-a\n+b\n" },
    { by: "bad", patch: "diff --git a/missing.go b/missing.go\n--- a/missing.go\n+++ b/missing.go\n@@ -1 +1 @@\n-a\n+b\n" },
  ], {
    patchPathStatus: (c) => String(c.patch || "").includes("server.go") ? { ok: true, existing: ["server.go"] } : { ok: false, missing: ["missing.go"] },
  });
  ok("swe auto smoke prefers grounded patch path", groundedAuto.ok && groundedAuto.by === "good" && groundedAuto.pathStatus.ok === true);
  const sourcePreferred = buildSweAutoSmokeProofCommand([
    { by: "source", patch: "diff --git a/internal/server/auth/middleware.go b/internal/server/auth/middleware.go\n--- a/internal/server/auth/middleware.go\n+++ b/internal/server/auth/middleware.go\n@@ -1 +1 @@\n-a\n+b\n" },
    { by: "test", patch: "diff --git a/internal/server/auth/middleware_test.go b/internal/server/auth/middleware_test.go\n--- a/internal/server/auth/middleware_test.go\n+++ b/internal/server/auth/middleware_test.go\n@@ -1 +1 @@\n-a\n+b\n" },
  ]);
  ok("swe auto smoke skips newer test-only patch when source patch exists", sourcePreferred.ok && sourcePreferred.by === "source" && sourcePreferred.patchShape.sourceCount === 1);
  const proofSummary = summarizeProducerProofToolResult({
    benchmark: "swe",
    phase: "auto-swe-smoke",
    result: { exitCode: 3, patchApplied: false, verified: false, candidateQueued: false, stderr: "[run_command] WIP patch FAILED to apply (running would use unpatched code) — fix the diff" },
  });
  ok("proof summary preserves apply failure evidence", /patchApplied=false/.test(proofSummary) && /FAILED to apply/.test(proofSummary));
  const smokeSummary = summarizeProducerProofToolResult({
    benchmark: "tb2",
    phase: "committee-candidate-auto-smoke",
    result: { exitCode: 1, ok: false, candidateQueued: false, diagnostic: "stderr=bad ppm header: /app/image.ppm", stderr: "bad ppm header: /app/image.ppm", stdout: "producer image smoke start" },
  });
  ok("proof summary preserves smoke diagnostics", /diagnostic=.*bad ppm header/.test(smokeSummary) && /stdout=producer image smoke start/.test(smokeSummary));
  const diagnosticOutcome = producerProofOutcomeDecision({ decision: tb2, run: { ok: false, finding: smokeSummary }, verifiedCandidateQueued: false, candidateCount: 2 });
  ok("proof outcome keeps enough diagnostic for repair", /bad ppm header/.test(diagnosticOutcome.finding) && diagnosticOutcome.finding.length > 120);
  const verified = producerProofObligationDecision({ benchmark: "tb2", pipeline, candidates: [{ workContainer: "omega-tb2-work-x", tb2Verified: true }], env: {} });
  ok("verified tb2 candidate does not need delegate", !verified.needsProofDelegate && verified.reason === "producer-proof-already-present");
  const swe = producerProofObligationDecision({ benchmark: "swe", pipeline, candidates: [{ patch: "diff --git a/a b/a\n@@\n+x" }], env: {} });
  ok("swe unverified patch needs run_command", swe.needsProofDelegate && swe.requiredTool === "run_command");
  const light = producerProofObligationDecision({ benchmark: "gaia", pipeline, candidates: [{ answer: "x" }], env: {} });
  ok("light benchmark unaffected", !light.needsProofDelegate && light.reason === "not-heavy-benchmark");
  const disabled = producerProofObligationDecision({ benchmark: "tb2", pipeline, candidates: [{ answer: "x" }], env: { OMEGA_ORG_PRODUCER_PROOF_OBLIGATION: "0" } });
  ok("disabled is no-op", !disabled.needsProofDelegate && disabled.reason === "disabled");
  console.log("[producer-proof-obligation-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
