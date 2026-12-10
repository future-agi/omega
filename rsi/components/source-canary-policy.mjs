import { fileURLToPath } from "node:url";
import {
  HEAVY_RUNTIME_MIN_MS,
  HEAVY_RUNTIME_MIN_TURNS,
  heavyRuntimeMs,
  heavyRuntimeTurns,
  isHeavyRuntimeBenchmark,
} from "./heavy-runtime-policy.mjs";

export const SOURCE_CANARY_POLICY_PROTOCOL = "omega-source-canary-policy/v0";
export const SOURCE_CANARY_LIGHT_TASK_MS = 10 * 60 * 1000;
export const SOURCE_CANARY_ARC_TASK_MS = 4 * 60 * 1000;
export const SOURCE_CANARY_RUN_OVERHEAD_MS = 2 * 60 * 1000;
export const SOURCE_CANARY_SIGNAL_TASK_MS = 20 * 60 * 1000;
export const SOURCE_CANARY_SIGNAL_MAX_TURNS = 24;
export const SOURCE_CANARY_BENCHMARKS = ["arc", "tb2", "swe", "gaia", "finance"];

const SOURCE_CANARY_BENCHMARK_PRIORITY = ["tb2", "swe", "arc", "gaia", "finance"];
// C3b ROUND 3 (lead ruling on round 2's Q1): every self-edit gets the fitness profile. The "signal" profile (one task by
// default, bounded walls and turns, the hard and bounded probes on, and promotion on one more execution-verified pass than
// the champion) applies only when the operator forces it (OMEGA_SOURCE_CANARY_MODE=signal or OMEGA_SOURCE_CANARY_SIGNAL=1
// in the promote gate's environment); runSourceFitnessCanary records every override in the governance ledger. Round 2's
// list of readiness and proof modules that got the signal profile by their paths alone (SOURCE_CANARY_SIGNAL_FILES) is
// gone: no change picks the lenient profile, whatever it touches or says.
//
// C3b ROUND 3 (lead ruling on round 2's Q2): the canary's benchmarks come from the diff, never from the proposal's
// benchmark field or text. Every change is canaried on SOURCE_CANARY_DEFAULT_BENCHMARKS, the declared set that grades
// shared code (so is a change whose paths are unknown), and each touched file named for a benchmark (arc-*, swe-*, tb2-*,
// gaia-*, finance-*) adds that benchmark. A file named for one benchmark is still shared code: the runner loads the
// swe-* and tb2-* modules in every lane (omega-org.mjs) and every lineage worker loads arc-train-feedback.mjs, so a change
// to it alone is never judged on its own benchmark only. The canary runs on every benchmark of the union, so no file a
// change touches or names can remove a canary, only add one. This file is hard-denied: a self-edit cannot change the map,
// the default set or the profile rule. The operator can force one benchmark (OMEGA_SOURCE_CANARY_BENCH), recorded like
// the profile override.
export const SOURCE_CANARY_DEFAULT_BENCHMARKS = Object.freeze(["tb2"]);
const SOURCE_CANARY_GRADED_FILES = Object.freeze([
  ["arc", /(^|\/)arc-[^/]*$/],
  ["swe", /(^|\/)swe-[^/]*$/],
  ["tb2", /(^|\/)tb2-[^/]*$/],
  ["gaia", /(^|\/)gaia-[^/]*$/],
  ["finance", /(^|\/)finance-[^/]*$/],
]);

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envInt(env, key, fallback, min = 1) {
  const raw = envValue(env, key);
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function envFlag(env, key, fallback = false) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function benchEnvKey(prefix, benchmark, suffix) {
  const b = String(benchmark || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return b ? prefix + "_" + b + "_" + suffix : "";
}

function benchEnvInt(env, benchmark, suffix, fallback, min = 1) {
  const specific = benchEnvKey("OMEGA_SOURCE_CANARY", benchmark, suffix);
  const general = "OMEGA_SOURCE_CANARY_" + suffix;
  return envInt(env, specific, envInt(env, general, fallback, min), min);
}

export function sourceFitnessHeavyRuntimeEnv(env = process.env) {
  return {
    ...env,
    // Fitness canaries are promotion evidence. Probe/smoke flags are allowed
    // for diagnostics, but must not shrink TB2/SWE fitness windows into
    // no-candidate rows that look like real A/B evidence.
    OMEGA_ORG_HARD_PROBE: "0",
    OMEGA_ORG_BOUNDED_PROBE: "0",
    OMEGA_ORG_PROOF_PROBE: "0",
    OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "0",
    OMEGA_ORG_SMOKE: "0",
    OMEGA_SMOKE: "0",
  };
}

export function sourceFitnessCanaryRuntimeEnv(env = process.env, { proposal = null, benchmark = "arc" } = {}) {
  const base = sourceFitnessHeavyRuntimeEnv(env);
  const mode = sourceFitnessCanaryMode({ proposal, benchmark, env });
  if (mode.mode !== "signal") return base;
  return {
    ...base,
    OMEGA_ORG_HARD_PROBE: "1",
    OMEGA_ORG_BOUNDED_PROBE: "1",
    OMEGA_ORG_PROOF_PROBE: "0",
    OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1",
  };
}

export function sourceFitnessCanaryTaskMs({ benchmark = "arc", env = process.env, proposal = null } = {}) {
  const bench = String(benchmark || "").trim().toLowerCase();
  const mode = sourceFitnessCanaryMode({ proposal, benchmark: bench, env });
  if (mode.mode === "signal") {
    return benchEnvInt(env, bench, "SIGNAL_TASK_MS", SOURCE_CANARY_SIGNAL_TASK_MS, 60_000);
  }
  const fallback = isHeavyRuntimeBenchmark(bench)
    ? HEAVY_RUNTIME_MIN_MS
    : (bench === "arc" ? SOURCE_CANARY_ARC_TASK_MS : SOURCE_CANARY_LIGHT_TASK_MS);
  const raw = benchEnvInt(env, bench, "TASK_MS", fallback, 1000);
  return isHeavyRuntimeBenchmark(bench)
    ? heavyRuntimeMs(raw, { benchmark: bench, env: sourceFitnessCanaryRuntimeEnv(env, { proposal, benchmark: bench }), fallback })
    : raw;
}

export function sourceFitnessCanaryMaxTurns({ benchmark = "arc", env = process.env, proposal = null } = {}) {
  const bench = String(benchmark || "").trim().toLowerCase();
  const mode = sourceFitnessCanaryMode({ proposal, benchmark: bench, env });
  if (mode.mode === "signal") {
    return benchEnvInt(env, bench, "SIGNAL_MAX_TURNS", SOURCE_CANARY_SIGNAL_MAX_TURNS, 1);
  }
  const fallback = isHeavyRuntimeBenchmark(bench) ? HEAVY_RUNTIME_MIN_TURNS : 8;
  const raw = benchEnvInt(env, bench, "MAX_TURNS", fallback, 1);
  return isHeavyRuntimeBenchmark(bench)
    ? heavyRuntimeTurns(raw, { benchmark: bench, env: sourceFitnessCanaryRuntimeEnv(env, { proposal, benchmark: bench }), fallback })
    : raw;
}

export function sourceFitnessCanarySampleSize({ benchmark = "arc", requested = null, env = process.env, proposal = null } = {}) {
  const bench = String(benchmark || "").trim().toLowerCase();
  const mode = sourceFitnessCanaryMode({ proposal, benchmark: bench, env });
  // Heavy default 3, not 1 (2026-07-03 review fix): sample=1 made every fleet-wide promotion
  // verdict hinge on a single held-out task — a coin flip, not evidence. 3 is the cheapest
  // sample where the ≥1-new-solve / 0-regression rule can distinguish signal from noise.
  // Signal canaries are not solver-fitness claims; they prove that a source fix restores
  // ledger/readiness/proof flow. Keep them bounded and ignore the generic fleet default
  // OMEGA_FITNESS_CANARY_SAMPLE=3 unless an explicit signal sample is provided.
  if (mode.mode === "signal" && (requested == null || requested === "")) {
    return benchEnvInt(env, bench, "SIGNAL_SAMPLE", 1, 1);
  }
  const fallback = isHeavyRuntimeBenchmark(bench) ? 3 : 6;
  const envSample = envInt(env, "OMEGA_FITNESS_CANARY_SAMPLE", fallback, 1);
  const raw = requested == null || requested === "" ? envSample : Number(requested);
  const n = Number.isFinite(raw) ? Math.floor(raw) : envSample;
  return Math.max(1, n);
}

export function sourceFitnessCanaryRunTimeoutMs({ benchmark = "arc", sampleSize = 1, timeoutMs = null, env = process.env, proposal = null } = {}) {
  const mode = sourceFitnessCanaryMode({ proposal, benchmark, env });
  const perTaskMs = sourceFitnessCanaryTaskMs({ benchmark, env, proposal });
  const minRunMs = Math.max(1, Number(sampleSize) || 1) * perTaskMs + SOURCE_CANARY_RUN_OVERHEAD_MS;
  const raw = Number(timeoutMs);
  const configured = Number.isFinite(raw)
    ? raw
    : envInt(env, "OMEGA_SOURCE_CANARY_TIMEOUT_MS", minRunMs, 1000);
  if (mode.mode === "signal") return Math.max(minRunMs, configured);
  return isHeavyRuntimeBenchmark(benchmark)
    ? Math.max(minRunMs, heavyRuntimeMs(configured, { benchmark, env: sourceFitnessCanaryRuntimeEnv(env, { proposal, benchmark }), fallback: minRunMs }))
    : Math.max(minRunMs, configured);
}

function cleanTaskId(value) {
  return String(value == null ? "" : value)
    .replace(/\.json$/i, "")
    .trim()
    .replace(/[,\n\r\t]/g, "")
    .slice(0, 240);
}

function normBenchmark(value, fallback = "arc") {
  const s = String(value || fallback || "arc").trim().toLowerCase();
  if (s.includes("tb")) return "tb2";
  if (s.includes("swe")) return "swe";
  if (s.includes("arc")) return "arc";
  if (s.includes("gaia")) return "gaia";
  if (s.includes("finance")) return "finance";
  return s || "arc";
}

function knownBenchmark(value) {
  const raw = String(value == null ? "" : value).trim();
  if (!raw) return "";
  const bench = normBenchmark(raw, "");
  return SOURCE_CANARY_BENCHMARKS.includes(bench) ? bench : "";
}

// The paths a change touches, as the proposal records them (touchedFiles and the path gate's files; runSourceFitnessCanary
// adds git's view of the candidate commit to touchedFiles before it asks). Never its text.
function proposalTouchedPaths(proposal = {}) {
  const touched = Array.isArray(proposal && proposal.touchedFiles) ? proposal.touchedFiles : [];
  const pathGateFiles = Array.isArray(proposal && proposal.pathGate && proposal.pathGate.files) ? proposal.pathGate.files : [];
  return [...new Set([...touched, ...pathGateFiles].map((f) => String(f == null ? "" : f).trim()).filter(Boolean))].sort();
}

// The operator's switch for the profile, when one is set in `env`: { key, value, mode } or null.
function canaryModeOverride(env) {
  const forced = String(envValue(env, "OMEGA_SOURCE_CANARY_MODE") || "").trim().toLowerCase();
  if (forced === "signal") return { key: "OMEGA_SOURCE_CANARY_MODE", value: forced, mode: "signal" };
  if (envFlag(env, "OMEGA_SOURCE_CANARY_SIGNAL", false)) return { key: "OMEGA_SOURCE_CANARY_SIGNAL", value: String(envValue(env, "OMEGA_SOURCE_CANARY_SIGNAL")), mode: "signal" };
  if (["fitness", "normal", "solver"].includes(forced)) return { key: "OMEGA_SOURCE_CANARY_MODE", value: forced, mode: "fitness" };
  if (String(envValue(env, "OMEGA_SOURCE_CANARY_SIGNAL") || "").trim() === "0") return { key: "OMEGA_SOURCE_CANARY_SIGNAL", value: "0", mode: "fitness" };
  return null;
}

// Round 3: the fitness profile for every self-edit; the signal profile only by the operator's switch (`override` names it).
export function sourceFitnessCanaryMode({ proposal = null, benchmark = "arc", env = process.env } = {}) {
  const override = canaryModeOverride(env);
  if (override) return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, mode: override.mode, reason: "operator-override", override, benchmark: normBenchmark(benchmark) };
  return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, mode: "fitness", reason: "self-edit-fitness-profile", override: null, benchmark: normBenchmark(benchmark) };
}

/** The benchmark that grades a file, by its name (arc-*, swe-*, tb2-*, gaia-*, finance-*), or null for shared code. */
export function sourceCanaryGradingBenchmark(path) {
  const p = String(path == null ? "" : path).trim();
  const hit = SOURCE_CANARY_GRADED_FILES.find(([, pattern]) => pattern.test(p));
  return hit ? hit[0] : null;
}

/**
 * Round 3: the benchmarks a change's fitness canary runs on, from its touched paths only (the proposal's benchmark field
 * and text are not read): { benchmark (the first by priority), benchmarks, reason, paths, byFile, override }. Always the
 * default set; a benchmark-named file adds its benchmark (byFile lists what each path adds). The operator's
 * OMEGA_SOURCE_CANARY_BENCH forces one (reason "operator-override"). `activeBenchmarks` is accepted for the old signature
 * and not used: the canary does not depend on what the fleet runs.
 */
export function selectSourceFitnessCanaryBenchmark(proposal = {}, { env = process.env } = {}) {
  const paths = proposalTouchedPaths(proposal || {});
  const forced = knownBenchmark(envValue(env, "OMEGA_SOURCE_CANARY_BENCH"));
  if (forced) {
    return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, benchmark: forced, benchmarks: [forced], reason: "operator-override", paths, byFile: {},
      override: { key: "OMEGA_SOURCE_CANARY_BENCH", value: String(envValue(env, "OMEGA_SOURCE_CANARY_BENCH")), benchmark: forced } };
  }
  const byFile = {};
  const set = new Set(SOURCE_CANARY_DEFAULT_BENCHMARKS);
  for (const path of paths) {
    const graded = sourceCanaryGradingBenchmark(path);
    byFile[path] = [...new Set([...(graded ? [graded] : []), ...SOURCE_CANARY_DEFAULT_BENCHMARKS])];
    for (const b of byFile[path]) set.add(b);
  }
  const benchmarks = SOURCE_CANARY_BENCHMARK_PRIORITY.filter((b) => set.has(b));
  const named = paths.some((p) => sourceCanaryGradingBenchmark(p));
  return {
    protocol: SOURCE_CANARY_POLICY_PROTOCOL,
    benchmark: benchmarks[0],
    benchmarks,
    reason: !paths.length ? "change-paths-unknown" : named ? "change-touches-benchmark-files" : "change-touches-shared-code",
    paths,
    byFile,
    override: null,
  };
}

export function normalizeSourceFitnessCanaryTasks(tasks = [], { benchmark = "arc", limit = Infinity } = {}) {
  const out = [];
  const seen = new Set();
  const cap = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : Infinity;
  for (const row of Array.isArray(tasks) ? tasks : []) {
    if (out.length >= cap) break;
    const b = normBenchmark(row && (row.benchmark || row.bench), benchmark);
    const task = cleanTaskId(row && (row.task || row.taskId || row.id));
    if (!task) continue;
    const key = b + ":" + task;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ benchmark: b, task });
  }
  return out;
}

export function sourceFitnessCanaryPinnedTaskEnv(tasks = [], { benchmark = "arc", sampleSize = null } = {}) {
  const normalized = normalizeSourceFitnessCanaryTasks(tasks, { benchmark, limit: sampleSize == null ? Infinity : sampleSize });
  const benches = [...new Set(normalized.map((t) => t.benchmark))];
  if (!normalized.length) {
    return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, pinned: false, tasks: [], env: {}, argv: [], reason: "no attempted tasks to pin" };
  }
  if (benches.length !== 1) {
    return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, pinned: false, tasks: normalized, env: {}, argv: [], reason: "mixed benchmarks cannot be pinned into one lane" };
  }
  const bench = benches[0];
  const ids = normalized.map((t) => t.task);
  if (bench === "tb2") {
    return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, pinned: true, benchmark: bench, tasks: normalized, env: { OMEGA_TB2_ONLY: ids.join(",") }, argv: [], reason: "tb2 pinned by OMEGA_TB2_ONLY" };
  }
  if (bench === "swe") {
    return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, pinned: true, benchmark: bench, tasks: normalized, env: { SWE_INSTANCE_IDS: ids.join(",") }, argv: [], reason: "swe pinned by SWE_INSTANCE_IDS" };
  }
  if (bench === "arc") {
    return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, pinned: true, benchmark: bench, tasks: normalized, env: { OMEGA_ARC_ONLY: ids.join(",") }, argv: ids.length === 1 ? ["--task", ids[0]] : [], reason: ids.length === 1 ? "arc pinned by --task" : "arc pinned by OMEGA_ARC_ONLY" };
  }
  return { protocol: SOURCE_CANARY_POLICY_PROTOCOL, pinned: false, benchmark: bench, tasks: normalized, env: {}, argv: [], reason: "benchmark has no pinning adapter" };
}

function canaryRealRows(rows = []) {
  return (Array.isArray(rows) ? rows : []).filter((row) => {
    if (!row || row.canaryNoData === true) return false;
    return String(row.oracle || "").toLowerCase() !== "skip";
  });
}

function canaryPassRows(rows = []) {
  return canaryRealRows(rows).filter((row) => row.solved === true || String(row.oracle || "").toLowerCase() === "pass");
}

export function sourceFitnessCanaryVerdict({
  proposal = {},
  benchmark = "arc",
  selection = {},
  candidateRows = [],
  championRows = [],
  env = process.env,
} = {}) {
  const mode = sourceFitnessCanaryMode({ proposal, benchmark, env });
  const candidateRealRows = canaryRealRows(candidateRows);
  const championRealRows = canaryRealRows(championRows);
  const candidatePassRows = canaryPassRows(candidateRows);
  const championPassRows = canaryPassRows(championRows);
  const base = {
    ...(selection || {}),
    sourceCanaryMode: mode.mode,
    sourceCanaryModeReason: mode.reason,
    candidateRealRows: candidateRealRows.length,
    championRealRows: championRealRows.length,
    candidatePassRows: candidatePassRows.length,
    championPassRows: championPassRows.length,
    signalPromote: false,
  };
  if (base.promote === true || base.verdict === "reject-regression" || mode.mode !== "signal") return base;
  const signalDelta = candidateRealRows.length - championRealRows.length;
  const passDelta = candidatePassRows.length - championPassRows.length;
  if (candidateRealRows.length > 0 && signalDelta >= 0 && passDelta > 0) {
    return {
      ...base,
      promote: true,
      verdict: "promote-signal",
      signalPromote: true,
      signalDelta,
      passDelta,
      reason: "signal canary: candidate added " + passDelta + " execution-verified pass(es)"
        + " while producing " + candidateRealRows.length + " real oracle row(s)",
    };
  }
  return {
    ...base,
    signalDelta,
    passDelta,
    promote: false,
    verdict: base.verdict || "hold",
    reason: String(base.reason || "fitness canary held") + "; signal canary requires at least one additional execution-verified pass",
  };
}

export const SOURCE_SMOKE_CANARY_DEFAULT_MS = 15 * 60 * 1000;
export function sourceSmokeCanaryTimeoutMs({ timeoutMs = null, env = process.env } = {}) {
  // NO heavy floor here (2026-07-03 review fix): the smoke canary runs ONE stub-provider task
  // with maxTurns=2 / 60s budgets (historically ~30-120s) — flooring its OUTER timeout to the
  // 6h swe wall meant a hung candidate blocked the whole promotion path (a synchronous run())
  // for 6 hours. Explicit values are honored as-is; default 15 min is ~8x the worst healthy run.
  const raw = Number(timeoutMs);
  if (Number.isFinite(raw) && raw > 0) return Math.max(30_000, raw);
  return envInt(env, "OMEGA_SOURCE_SMOKE_CANARY_TIMEOUT_MS", SOURCE_SMOKE_CANARY_DEFAULT_MS, 30_000);
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("[source-canary-policy-selftest] FAIL " + name);
    }
  };
  ok("heavy task canary is six hour minimum", sourceFitnessCanaryTaskMs({ benchmark: "swe", env: {} }) >= HEAVY_RUNTIME_MIN_MS);
  ok("heavy max turns is large", sourceFitnessCanaryMaxTurns({ benchmark: "tb2", env: {} }) >= HEAVY_RUNTIME_MIN_TURNS);
  ok("heavy task canary ignores hard-probe shrink", sourceFitnessCanaryTaskMs({ benchmark: "tb2", env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_SOURCE_CANARY_TB2_TASK_MS: "120000" } }) >= HEAVY_RUNTIME_MIN_MS);
  ok("heavy canary turns ignore hard-probe shrink", sourceFitnessCanaryMaxTurns({ benchmark: "tb2", env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_SOURCE_CANARY_TB2_MAX_TURNS: "12" } }) >= HEAVY_RUNTIME_MIN_TURNS);
  ok("heavy sample defaults to three (sample-1 verdicts are coin flips)", sourceFitnessCanarySampleSize({ benchmark: "swe", env: {} }) === 3);
  ok("light sample defaults above one", sourceFitnessCanarySampleSize({ benchmark: "arc", env: {} }) === 6);
  ok("heavy run timeout covers sample window", sourceFitnessCanaryRunTimeoutMs({ benchmark: "tb2", sampleSize: 2, env: {} }) >= 2 * HEAVY_RUNTIME_MIN_MS);
  ok("heavy run timeout ignores tiny explicit probe timeout", sourceFitnessCanaryRunTimeoutMs({ benchmark: "tb2", sampleSize: 1, env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_SOURCE_CANARY_TB2_TASK_MS: "120000", OMEGA_SOURCE_CANARY_TIMEOUT_MS: "300000" } }) >= HEAVY_RUNTIME_MIN_MS);
  ok("smoke timeout honors explicit value (no 6h floor on a 2-turn stub run)", sourceSmokeCanaryTimeoutMs({ timeoutMs: 120000, env: {} }) === 120000);
  ok("smoke timeout default is minutes not hours", sourceSmokeCanaryTimeoutMs({ env: {} }) === SOURCE_SMOKE_CANARY_DEFAULT_MS && SOURCE_SMOKE_CANARY_DEFAULT_MS < HEAVY_RUNTIME_MIN_MS);
  const tb2Pin = sourceFitnessCanaryPinnedTaskEnv([{ benchmark: "tb2", task: "path-tracing-reverse" }], { benchmark: "tb2" });
  ok("tb2 paired canary pins exact task ids", tb2Pin.pinned === true && tb2Pin.env.OMEGA_TB2_ONLY === "path-tracing-reverse");
  const swePin = sourceFitnessCanaryPinnedTaskEnv([{ benchmark: "swe", task: "instance_a" }, { benchmark: "swe", task: "instance_b" }], { benchmark: "swe" });
  ok("swe paired canary pins exact instance ids", swePin.pinned === true && swePin.env.SWE_INSTANCE_IDS === "instance_a,instance_b");
  const arcPin = sourceFitnessCanaryPinnedTaskEnv([{ benchmark: "arc", task: "0934a4d8.json" }], { benchmark: "arc" });
  ok("arc paired canary strips json suffix and emits task argv", arcPin.pinned === true && arcPin.argv.join(" ") === "--task 0934a4d8");
  const mixed = sourceFitnessCanaryPinnedTaskEnv([{ benchmark: "arc", task: "a" }, { benchmark: "tb2", task: "b" }]);
  ok("mixed benchmark pins fail closed", mixed.pinned === false && /mixed/.test(mixed.reason));
  const tb2Proposal = {
    benchmark: "matrix",
    task: "matrix-autoissue-41158df9d3574763",
    rationale: "Resolve the tb2 skip storm in candidate oracle readiness.",
    touchedFiles: ["rsi/components/candidate-submission-quality.mjs"],
  };
  const signal = { OMEGA_SOURCE_CANARY_MODE: "signal" };
  // Round 3: the benchmarks come from the touched files; the proposal's benchmark field and text are not read.
  ok("shared code canaries on the declared default set, whatever the text says", selectSourceFitnessCanaryBenchmark({ ...tb2Proposal, rationale: "Tighten the ARC finalizer." }, { env: {} }).benchmarks.join() === SOURCE_CANARY_DEFAULT_BENCHMARKS.join());
  ok("round 3: the proposal's benchmark field is not read", selectSourceFitnessCanaryBenchmark({ benchmark: "gaia", touchedFiles: ["rsi/components/arc-candidate-quality.mjs"] }, { env: {} }).benchmarks.join() === "tb2,arc");
  ok("round 3: a change to one benchmark-named file alone still canaries on the default set", selectSourceFitnessCanaryBenchmark({ touchedFiles: ["rsi/components/arc-train-feedback.mjs"] }, { env: {} }).benchmarks.join() === "tb2,arc");
  ok("a change touching an arc file and shared code canaries on both", selectSourceFitnessCanaryBenchmark({ touchedFiles: ["rsi/components/arc-train-feedback.mjs", "rsi/runtime/omega-org/society-genome-runtime.mjs"] }, { env: {} }).benchmarks.join() === "tb2,arc");
  ok("a change with no recorded path canaries on the default set", selectSourceFitnessCanaryBenchmark({ rationale: "Fix the GAIA browser." }, { env: {} }).reason === "change-paths-unknown");
  ok("operator override may select inactive benchmark", selectSourceFitnessCanaryBenchmark({}, { activeBenchmarks: ["swe"], env: { OMEGA_SOURCE_CANARY_BENCH: "tb2" } }).benchmark === "tb2");
  ok("round 3: a change touching only a readiness module gets the fitness profile", sourceFitnessCanaryMode({ proposal: tb2Proposal, benchmark: "tb2", env: {} }).mode === "fitness");
  ok("ruling 89 (b): the same text on a change touching the solver gets the fitness profile", sourceFitnessCanaryMode({ proposal: { ...tb2Proposal, touchedFiles: ["rsi/runtime/omega-org/society-genome-runtime.mjs"] }, benchmark: "tb2", env: {} }).mode === "fitness");
  ok("round 3: the signal profile only by the operator's switch, named", sourceFitnessCanaryMode({ proposal: tb2Proposal, benchmark: "tb2", env: signal }).override.key === "OMEGA_SOURCE_CANARY_MODE");
  ok("a change with no recorded path gets the fitness profile", sourceFitnessCanaryMode({ proposal: { rationale: "Resolve the tb2 skip storm." }, benchmark: "tb2", env: {} }).mode === "fitness");
  ok("signal canary keeps heavy wall bounded", sourceFitnessCanaryTaskMs({ proposal: tb2Proposal, benchmark: "tb2", env: signal }) === SOURCE_CANARY_SIGNAL_TASK_MS);
  ok("signal canary keeps heavy turn count bounded", sourceFitnessCanaryMaxTurns({ proposal: tb2Proposal, benchmark: "tb2", env: signal }) === SOURCE_CANARY_SIGNAL_MAX_TURNS);
  ok("signal canary samples one task by default", sourceFitnessCanarySampleSize({ proposal: tb2Proposal, benchmark: "tb2", env: signal }) === 1);
  ok("signal canary ignores generic fleet sample", sourceFitnessCanarySampleSize({ proposal: tb2Proposal, benchmark: "tb2", env: { ...signal, OMEGA_FITNESS_CANARY_SAMPLE: "3" } }) === 1);
  ok("signal canary honors explicit signal sample", sourceFitnessCanarySampleSize({ proposal: tb2Proposal, benchmark: "tb2", env: { ...signal, OMEGA_SOURCE_CANARY_TB2_SIGNAL_SAMPLE: "2" } }) === 2);
  ok("signal canary runtime env allows bounded heavy probe", sourceFitnessCanaryRuntimeEnv(signal, { proposal: tb2Proposal, benchmark: "tb2" }).OMEGA_ORG_HARD_PROBE === "1");
  const finderOnlyProposal = {
    benchmark: "matrix",
    rationale: "Reject finder-only TB2 work-container artifacts that only locate files without producing a material deliverable.",
    touchedFiles: ["rsi/components/tb2-work-container-quality.mjs"],
  };
  ok("round 3: a tb2 work-container quality patch gets the fitness profile, on tb2", sourceFitnessCanaryMode({ proposal: finderOnlyProposal, benchmark: "tb2", env: {} }).mode === "fitness" && selectSourceFitnessCanaryBenchmark(finderOnlyProposal, { env: {} }).benchmarks.join() === "tb2");
  const signalVerdict = sourceFitnessCanaryVerdict({
    proposal: tb2Proposal,
    benchmark: "tb2",
    selection: { promote: false, verdict: "insufficient", reason: "candidate-only evidence" },
    candidateRows: [{ benchmark: "tb2", task: "x", oracle: "fail", solved: false }],
    championRows: [{ benchmark: "tb2", task: "x", oracle: "skip", canaryNoData: true, solved: false }],
    env: signal,
  });
  ok("signal verdict does not reward a failed oracle row", signalVerdict.promote === false);
  const passingSignalVerdict = sourceFitnessCanaryVerdict({
    proposal: tb2Proposal,
    benchmark: "tb2",
    selection: { promote: false, verdict: "insufficient", reason: "candidate-only evidence" },
    candidateRows: [{ benchmark: "tb2", task: "x", oracle: "pass", solved: true }],
    championRows: [{ benchmark: "tb2", task: "x", oracle: "skip", canaryNoData: true, solved: false }],
    env: signal,
  });
  ok("signal verdict requires a new execution-verified pass", passingSignalVerdict.promote === true && passingSignalVerdict.verdict === "promote-signal");
  const ordinaryVerdict = sourceFitnessCanaryVerdict({
    proposal: { benchmark: "matrix", rationale: "shared source cleanup" },
    benchmark: "tb2",
    selection: { promote: false, verdict: "insufficient", reason: "candidate-only evidence" },
    candidateRows: [{ benchmark: "tb2", task: "x", oracle: "fail", solved: false }],
    championRows: [{ benchmark: "tb2", task: "x", oracle: "skip", canaryNoData: true, solved: false }],
    env: {},
  });
  ok("ordinary solver canary does not use signal promotion", ordinaryVerdict.promote === false && ordinaryVerdict.sourceCanaryMode === "fitness");
  const rejectVerdict = sourceFitnessCanaryVerdict({
    proposal: tb2Proposal,
    benchmark: "tb2",
    selection: { promote: false, verdict: "reject-regression", reason: "candidate regressed" },
    candidateRows: [{ benchmark: "tb2", task: "x", oracle: "fail", solved: false }],
    championRows: [{ benchmark: "tb2", task: "x", oracle: "pass", solved: true }],
    env: signal,
  });
  ok("signal verdict never overrides regression reject", rejectVerdict.promote === false && rejectVerdict.verdict === "reject-regression");
  console.log("[source-canary-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
