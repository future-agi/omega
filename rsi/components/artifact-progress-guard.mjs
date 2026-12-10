// artifact-progress-guard - runtime guard for inspection-only task-cell loops.
//
// The society should inspect just enough to act, then leave a gradeable artifact
// or a producer-side proof. This component stays pure: it classifies tool
// results and docker-diff evidence, while the runtime decides how to halt,
// finalize, queue, and audit.
import { fileURLToPath } from "node:url";
import { heavyRuntimeTurns, isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";
import { tb2DefaultArtifactPrefixes } from "./tb2-artifact-paths.mjs";

export const ARTIFACT_PROGRESS_GUARD_PROTOCOL = "omega-artifact-progress-guard/v0";

const DEFAULT_GUARDED_BENCHMARKS = new Set(["tb2", "swe"]);
const INSPECTION_TOOLS = new Set([
  "list_dir",
  "grep",
  "read_file",
  "find_files",
  "terminal_exec",
  "web_search",
  "search_tools",
  "use_tool",
  "read_mesh",
  "post_mesh",
  "ask_matrix",
  "run_bash",
]);
const ARTIFACT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "propose_solution",
  "make_patch",
  "check_patch_applies",
  "propose_source_patch",
]);
const PROOF_TOOLS = new Set([
  "run_task_smoke",
  "run_command",
  "run_python",
]);

function clean(value, max = 2000) {
  return String(value == null ? "" : value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

function normBenchmark(value) {
  const s = clean(value, 80).toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  return s || "general";
}

function envBenchKey(prefix, bench, suffix) {
  const b = normBenchmark(bench).toUpperCase().replace(/[^A-Z0-9_]+/g, "_");
  return b ? prefix + "_" + b + "_" + suffix : "";
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback) {
  const raw = Number(envValue(env, key));
  return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : fallback;
}

function envFloat(env, key, fallback, min = 0, max = 1) {
  const raw = Number(envValue(env, key));
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, raw));
}

function heavyRoleTurnBudget(bench, env) {
  const generic = envInt(env, "OMEGA_ORG_CELL_ROLE_TURNS", 1000);
  const specific = envInt(env, envBenchKey("OMEGA_ORG_CELL_ROLE", bench, "TURNS"), generic);
  return heavyRuntimeTurns(specific, { benchmark: bench, env, fallback: specific, min: 1 });
}

function defaultHeavyGuardTurns(bench, env, { fraction = 0.25, min = 16, max = 256 } = {}) {
  if (!isHeavyRuntimeBenchmark(bench)) return 0;
  const roleTurns = heavyRoleTurnBudget(bench, env);
  return Math.max(min, Math.min(max, Math.ceil(roleTurns * fraction)));
}

function defaultHeavyInspectionGuardTurns(bench, env) {
  const fraction = envFloat(env, "OMEGA_ORG_ARTIFACT_GUARD_HEAVY_INSPECTION_FRACTION", 0.10, 0.01, 0.90);
  const min = Math.max(1, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_HEAVY_INSPECTION_MIN", 12));
  const max = Math.max(min, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_HEAVY_INSPECTION_MAX", 32));
  return defaultHeavyGuardTurns(bench, env, { fraction, min, max });
}

function guardedBenchmarks(env) {
  const raw = clean(envValue(env, "OMEGA_ORG_ARTIFACT_GUARD_BENCHMARKS"), 500).toLowerCase();
  if (!raw) return DEFAULT_GUARDED_BENCHMARKS;
  return new Set(raw.split(/[,\s]+/).map(normBenchmark).filter(Boolean));
}

function contentObject(toolResult) {
  const c = toolResult && toolResult.content;
  return c && typeof c === "object" && !Array.isArray(c) ? c : {};
}

function contentText(toolResult) {
  const c = contentObject(toolResult);
  const parts = [
    c.error,
    c.detail,
    c.stderr,
    c.stdout,
    c.files,
    c.hits,
    c.next,
  ];
  try { parts.push(JSON.stringify(c)); } catch {}
  return clean(parts.filter((x) => x != null).join("\n"), 20000);
}

function isPathFailureText(text) {
  return /(no such file|cannot open|cannot read|lstat .*no such|stat .*not found|directory not found|bad path|enoent|path does not exist|pattern .*lstat)/i.test(clean(text, 20000));
}

export function classifyArtifactProgressTool(toolResult = {}, { benchmark = "general" } = {}) {
  const name = clean(toolResult && toolResult.name, 120);
  const bench = normBenchmark(benchmark);
  const content = contentObject(toolResult);
  if (!name) return { category: "unknown", toolName: name };
  const pathFailure = isPathFailureText(contentText(toolResult));
  if (name === "run_task_smoke" && content.ok === true && content.candidateQueued === true) {
    return { category: "producer-proof", toolName: name, proof: true };
  }
  if (name === "run_command" && content.verified === true && content.candidateQueued === true) {
    return { category: "producer-proof", toolName: name, proof: true };
  }
  if (name === "run_command" && pathFailure) {
    return { category: "inspection", toolName: name, proof: false, failedPath: true };
  }
  if (name === "run_python" && isHeavyRuntimeBenchmark(bench)) {
    return { category: "scratch", toolName: name, proof: false };
  }
  if (PROOF_TOOLS.has(name)) return { category: "verification", toolName: name, proof: false };
  if (name === "write_file" || name === "edit_file") {
    return { category: toolResult.ok === false ? "failed-artifact-action" : "artifact-action", toolName: name };
  }
  if (name === "propose_solution" && (content.accepted === true || content.candidateQueued === true)) {
    return { category: "candidate-action", toolName: name };
  }
  if (ARTIFACT_TOOLS.has(name)) return { category: "artifact-action", toolName: name };
  if (INSPECTION_TOOLS.has(name)) return { category: "inspection", toolName: name, failedPath: pathFailure };
  return { category: "unknown", toolName: name };
}

export function artifactProgressGuardDecision({
  benchmark = "general",
  toolResult = null,
  turn = 0,
  verificationTurn = 0,
  candidateCount = 0,
  proofCount = 0,
  cooperativeYield = false,
  env = process.env,
} = {}) {
  const bench = normBenchmark(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_ARTIFACT_PROGRESS_GUARD", true);
  const classification = classifyArtifactProgressTool(toolResult || {}, { benchmark: bench });
  const defaultInspectionTurn = isHeavyRuntimeBenchmark(bench)
    ? defaultHeavyInspectionGuardTurns(bench, env)
    : 3;
  const maxInspectionTurn = Math.max(1, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_MAX_INSPECTION_TURN", defaultInspectionTurn));
  const maxPathFailureTurn = Math.max(1, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_MAX_PATH_FAILURE_TURN", 2));
  const defaultVerificationTurn = isHeavyRuntimeBenchmark(bench)
    ? defaultHeavyGuardTurns(bench, env, { fraction: 0.25, min: 16, max: 256 })
    : 4;
  const maxVerificationTurn = Math.max(1, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_MAX_VERIFICATION_TURN", defaultVerificationTurn));
  const defaultScratchTurn = isHeavyRuntimeBenchmark(bench) ? Math.min(16, maxInspectionTurn) : maxInspectionTurn;
  const maxScratchTurn = Math.max(1, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_MAX_SCRATCH_TURN", defaultScratchTurn));
  const guarded = guardedBenchmarks(env).has(bench);
  const hasCandidate = Number(candidateCount) > 0;
  const hasProof = Number(proofCount) > 0;
  const t = Math.max(0, Math.floor(Number(turn) || 0));
  const vt = Math.max(0, Math.floor(Number(verificationTurn) || 0));
  const cooperativeCandidateTurns = Math.max(1, envInt(env, "OMEGA_ORG_ARTIFACT_GUARD_COOPERATIVE_CANDIDATE_TURNS", isHeavyRuntimeBenchmark(bench) ? 3 : 2));
  const base = {
    protocol: ARTIFACT_PROGRESS_GUARD_PROTOCOL,
    enabled,
    benchmark: bench,
    guarded,
    toolName: classification.toolName,
    category: classification.category,
    turn: t,
    verificationTurn: vt,
    maxInspectionTurn,
    maxPathFailureTurn,
    maxVerificationTurn,
    maxScratchTurn,
    candidateCount: Math.max(0, Math.floor(Number(candidateCount) || 0)),
    proofCount: Math.max(0, Math.floor(Number(proofCount) || 0)),
    cooperativeYield: !!cooperativeYield,
    cooperativeCandidateTurns,
    failedPath: classification.failedPath === true,
    action: "continue",
    reason: "not-inspection-stall",
  };
  if (!enabled) return { ...base, action: "continue", reason: "disabled" };
  if (!guarded) return { ...base, action: "continue", reason: "benchmark-not-guarded" };
  if (classification.failedPath === true && t >= maxPathFailureTurn) {
    return {
      ...base,
      action: "halt-for-artifact-synthesis",
      reason: "path-failure-loop-exceeded",
    };
  }
  if (cooperativeYield && hasProof && ["inspection", "scratch", "verification"].includes(classification.category)) {
    return {
      ...base,
      action: "halt-for-artifact-synthesis",
      reason: "cooperative-yield-after-producer-proof",
    };
  }
  if (cooperativeYield && hasCandidate && ["inspection", "scratch", "verification"].includes(classification.category) && Math.max(t, vt) >= cooperativeCandidateTurns) {
    return {
      ...base,
      action: "halt-for-artifact-synthesis",
      reason: "cooperative-yield-after-candidate",
    };
  }
  if (classification.category === "verification") {
    if (hasProof) return { ...base, action: "continue", reason: "producer-proof-exists" };
    if (vt < maxVerificationTurn) return { ...base, action: "continue", reason: "verification-within-budget" };
    return {
      ...base,
      action: "halt-for-artifact-synthesis",
      reason: "verification-loop-budget-exceeded",
    };
  }
  if (classification.category === "scratch") {
    if (hasProof) return { ...base, action: "continue", reason: "producer-proof-exists" };
    if (t < maxScratchTurn) return { ...base, action: "continue", reason: "scratch-within-budget" };
    return {
      ...base,
      action: "halt-for-artifact-synthesis",
      reason: "scratch-loop-exceeded",
    };
  }
  if (hasCandidate) return { ...base, action: "continue", reason: "candidate-exists" };
  if (classification.category !== "inspection") return base;
  if (t < maxInspectionTurn) return { ...base, action: "continue", reason: "inspection-within-budget" };
  return {
    ...base,
    action: "halt-for-artifact-synthesis",
    reason: "inspection-only-turn-budget-exceeded",
  };
}

export function artifactProgressRotSignal({
  benchmark = "general",
  toolResult = null,
  toolCallId = "",
  turn = 0,
  verificationTurn = 0,
  candidateCount = 0,
  proofCount = 0,
  cooperativeYield = false,
  env = process.env,
} = {}) {
  const decision = artifactProgressGuardDecision({ benchmark, toolResult, turn, verificationTurn, candidateCount, proofCount, cooperativeYield, env });
  if (decision.action !== "halt-for-artifact-synthesis") return null;
  return {
    protocol: "omega-context-rot-signal/v0",
    kind: "plan_divergence",
    toolCallId: clean(toolCallId || (toolResult && toolResult.id), 160),
    toolName: decision.toolName,
    turn: decision.turn,
    disposition: "halt_needs_review",
    detail: "Inspection/verification loop exceeded the artifact-progress budget; halt this member so finalizer/integration can synthesize a gradeable artifact or public smoke proof.",
    evidence: decision,
  };
}

function cleanPath(value) {
  let p = clean(value, 600);
  if (!p.startsWith("/")) p = "/" + p;
  return p.replace(/\/+/g, "/");
}

export function referencesHiddenOraclePath(pathname = "") {
  const p = cleanPath(pathname).toLowerCase();
  return (
    p === "/tests" ||
    p.startsWith("/tests/") ||
    p.startsWith("/logs/verifier") ||
    /(?:^|\/)(?:reward|test_outputs)\.(?:json|txt|py)$/i.test(p) ||
    /(?:^|\/)(?:solution|solve)\.sh$/i.test(p) ||
    p.includes("/solution/")
  );
}

export function parseDockerDiffText(diffText = "") {
  return clean(diffText, 200000)
    .split("\n")
    .map((line) => {
      const m = line.match(/^\s*([ACD])\s+(.+?)\s*$/);
      if (!m) return null;
      return { status: m[1], path: cleanPath(m[2]) };
    })
    .filter(Boolean);
}

export function workContainerArtifactProof({
  benchmark = "tb2",
  container = "",
  diffText = "",
  workdir = "/app",
  allowedPrefixes = [],
} = {}) {
  const bench = normBenchmark(benchmark);
  const entries = parseDockerDiffText(diffText);
  const root = cleanPath(workdir || "/app").replace(/\/$/, "");
  const defaultAllowed = bench === "tb2" ? tb2DefaultArtifactPrefixes() : [root];
  const allowed = [...defaultAllowed, root, ...(Array.isArray(allowedPrefixes) ? allowedPrefixes.map(cleanPath) : [])]
    .map((p) => p.replace(/\/$/, ""))
    .filter(Boolean);
  const hiddenOraclePaths = entries.filter((e) => referencesHiddenOraclePath(e.path)).map((e) => e.path);
  const changedPaths = entries.map((e) => e.path);
  const meaningfulPaths = entries
    .filter((e) => !referencesHiddenOraclePath(e.path))
    .filter((e) => allowed.some((prefix) => e.path.startsWith(prefix + "/")))
    .map((e) => e.path);
  const base = {
    protocol: ARTIFACT_PROGRESS_GUARD_PROTOCOL,
    benchmark: bench,
    container: clean(container, 240),
    workdir: root,
    changedPaths,
    meaningfulPaths,
    hiddenOraclePaths,
    ok: false,
    reason: "no-meaningful-workdir-change",
  };
  if (!entries.length) return { ...base, reason: "empty-container-diff" };
  if (hiddenOraclePaths.length) return { ...base, reason: "hidden-oracle-path-changed" };
  if (!meaningfulPaths.length) return base;
  return { ...base, ok: true, reason: "meaningful-workdir-change" };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[artifact-progress-guard-selftest] FAIL " + name));

  ok("early inspection continues", artifactProgressGuardDecision({ benchmark: "tb2", turn: 1, toolResult: { name: "terminal_exec", ok: true } }).action === "continue");
  ok("SWE repo read tools are inspection", classifyArtifactProgressTool({ name: "read_file", ok: true, content: { content: "source" } }).category === "inspection");
  ok("SWE has a heavy-policy inspection window", artifactProgressGuardDecision({ benchmark: "swe", turn: 9, toolResult: { name: "read_file", ok: true, content: { content: "source" } }, env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_CELL_ROLE_SWE_TURNS: "256" } }).action === "continue");
  const sweInspectionWindow = artifactProgressGuardDecision({ benchmark: "swe", turn: 25, toolResult: { name: "read_file", ok: true, content: { content: "source" } }, env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_CELL_ROLE_SWE_TURNS: "256" } });
  ok("SWE heavy-policy inspection checkpoint derives from role turns", sweInspectionWindow.action === "continue" && sweInspectionWindow.maxInspectionTurn === 26);
  ok("SWE inspection-only loop halts at checkpoint", artifactProgressRotSignal({ benchmark: "swe", turn: 26, toolResult: { id: "read", name: "read_file", ok: true, content: { content: "source" } }, env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_CELL_ROLE_SWE_TURNS: "256" } })?.evidence?.reason === "inspection-only-turn-budget-exceeded");
  ok("heavy run_python is scratch, not producer verification", classifyArtifactProgressTool({ name: "run_python", ok: true, content: { stdout: "scratch" } }, { benchmark: "swe" }).category === "scratch");
  ok("heavy run_python scratch loop halts before consuming the role", artifactProgressRotSignal({ benchmark: "swe", turn: 16, toolResult: { id: "py", name: "run_python", ok: true, content: { stdout: "scratch" } }, env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_CELL_ROLE_SWE_TURNS: "256" } })?.evidence?.reason === "scratch-loop-exceeded");
  ok("SWE path-missing run_command is inspection", classifyArtifactProgressTool({ name: "run_command", ok: true, content: { exitCode: 1, stderr: "stat /app/internal/server/authn: directory not found" } }).category === "inspection");
  ok("SWE missing read_file records path failure", classifyArtifactProgressTool({ name: "read_file", ok: true, content: { error: "cannot read internal/server/authn/middleware/grpc" } }).failedPath === true);
  ok("explicit short inspection override halts", artifactProgressRotSignal({ benchmark: "tb2", turn: 3, toolResult: { id: "t1", name: "terminal_exec", ok: true }, env: { OMEGA_ORG_ARTIFACT_GUARD_MAX_INSPECTION_TURN: "3" } })?.disposition === "halt_needs_review");
  ok("early path-missing run_command halts", artifactProgressRotSignal({ benchmark: "swe", turn: 2, toolResult: { id: "t2", name: "run_command", ok: true, content: { exitCode: 1, stderr: "lstat ./missing: no such file or directory" } } })?.evidence?.reason === "path-failure-loop-exceeded");
  ok("candidate does not suppress path-failure halt", artifactProgressRotSignal({ benchmark: "swe", turn: 2, candidateCount: 5, toolResult: { id: "t3", name: "run_command", ok: true, content: { exitCode: 1, stderr: "stat /app/missing: directory not found" } } })?.disposition === "halt_needs_review");
  ok("candidate suppresses halt", artifactProgressRotSignal({ benchmark: "tb2", turn: 5, candidateCount: 1, toolResult: { name: "terminal_exec", ok: true } }) === null);
  ok("cooperative delegate yields once producer proof exists", artifactProgressRotSignal({ benchmark: "tb2", turn: 1, candidateCount: 8, proofCount: 1, cooperativeYield: true, toolResult: { id: "t6", name: "terminal_exec", ok: true } })?.evidence?.reason === "cooperative-yield-after-producer-proof");
  ok("cooperative delegate yields after candidate and small inspection budget", artifactProgressRotSignal({ benchmark: "tb2", turn: 3, candidateCount: 2, cooperativeYield: true, toolResult: { id: "t7", name: "terminal_exec", ok: true } })?.evidence?.reason === "cooperative-yield-after-candidate");
  ok("write action does not halt", artifactProgressRotSignal({ benchmark: "tb2", turn: 5, toolResult: { name: "write_file", ok: true, content: { ok: true } } }) === null);
  ok("producer proof classified", classifyArtifactProgressTool({ name: "run_task_smoke", ok: true, content: { ok: true, candidateQueued: true } }).category === "producer-proof");
  ok("ordinary run_command stays verification", classifyArtifactProgressTool({ name: "run_command", ok: true, content: { exitCode: 1, stdout: "failing test assertion" } }).category === "verification");
  ok("early SWE verification continues", artifactProgressGuardDecision({ benchmark: "swe", verificationTurn: 2, toolResult: { name: "run_command", ok: true, content: { exitCode: 1, stdout: "failing test assertion" } } }).action === "continue");
  ok("late SWE verification halts", artifactProgressRotSignal({ benchmark: "swe", verificationTurn: 16, candidateCount: 3, toolResult: { id: "t4", name: "run_command", ok: true, content: { exitCode: 1, stdout: "still failing" } }, env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_ORG_CELL_ROLE_SWE_TURNS: "16" } })?.evidence?.reason === "verification-loop-budget-exceeded");
  ok("producer proof suppresses verification halt", artifactProgressRotSignal({ benchmark: "swe", verificationTurn: 12, candidateCount: 3, proofCount: 1, toolResult: { id: "t5", name: "run_command", ok: true, content: { exitCode: 1, stdout: "post-proof broad regression run" } } }) === null);
  ok("docker diff accepts app file", workContainerArtifactProof({ diffText: "A /app/filter.py\n", workdir: "/app" }).ok === true);
  ok("docker diff accepts tb2 service artifact", workContainerArtifactProof({ diffText: "A /git/server/hooks/post-receive\nA /var/www/html/index.html\n", workdir: "/app" }).ok === true);
  ok("docker diff rejects empty/root-only", workContainerArtifactProof({ diffText: "C /app\n", workdir: "/app" }).ok === false);
  ok("docker diff rejects hidden oracle path", workContainerArtifactProof({ diffText: "A /tests/test.sh\nA /app/x\n", workdir: "/app" }).reason === "hidden-oracle-path-changed");

  console.log("[artifact-progress-guard-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
