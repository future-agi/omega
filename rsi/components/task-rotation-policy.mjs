// task-rotation-policy - bounded task-cell rotation for one global society.
//
// Pure policy only. The runtime owns task execution, oracle calls, ledgers, and
// process restarts. This component answers: should a benchmark cell get a short
// one-wave attempt, should it cool down after a verdict, and which runtime
// guards keep one hard cell from camping the whole society.

import { fileURLToPath } from "node:url";
import {
  HEAVY_RUNTIME_MIN_MESSAGES,
  HEAVY_RUNTIME_MIN_MS,
  HEAVY_RUNTIME_MIN_TURNS,
  heavyRuntimeMessages,
  heavyRuntimeMs,
  heavyRuntimeTurns,
  isHeavyRuntimeBenchmark,
  allowSmallHeavyRuntimeWalls,
  heavyRuntimeProbeEnabled,
} from "./heavy-runtime-policy.mjs";

export const TASK_ROTATION_POLICY_PROTOCOL = "omega-task-rotation-policy/v0";

const BENCHMARKS_DEFAULT = ["arc", "tb2", "swe", "gaia", "finance"];
const HEAVY_RUNTIME_WALL_MS = HEAVY_RUNTIME_MIN_MS;
const HEAVY_MAX_TURNS = HEAVY_RUNTIME_MIN_TURNS;
const HEAVY_MAX_MESSAGES = HEAVY_RUNTIME_MIN_MESSAGES;
// 2026-07-03: raised 64 -> 256. Eight swe roles hit exactly turn 63 (~6 min each) and
// none reached propose_solution — the cap discarded fast, productive runs. Turn-yield is
// a fairness lever, not a cost lever; the walls bound time. Override per bench with
// OMEGA_ORG_ROTATION_<BENCH>_YIELD_TURNS.
const HEAVY_ROLE_YIELD_TURNS = 256;

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function envInt(env, key, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = envValue(env, key);
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function benchEnvKey(prefix, benchmark, suffix) {
  const b = String(benchmark || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return b ? prefix + "_" + b + "_" + suffix : "";
}

function parseBenchmarks(raw) {
  const text = String(raw == null || raw === "" ? BENCHMARKS_DEFAULT.join(",") : raw).trim().toLowerCase();
  if (!text || text === "*" || text === "all") return ["*"];
  return [...new Set(text.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))];
}

function benchmarkAllowed(benchmark, benches) {
  const b = String(benchmark || "").trim().toLowerCase();
  if (!b || b === "matrix" || b === "free") return false;
  return benches.includes("*") || benches.includes(b);
}

export function taskRotationKey(task) {
  if (!task || typeof task !== "object") return "";
  const benchmark = String(task.benchmark || "").trim().toLowerCase();
  const id = task.id || task.taskId || task.name || (task._file ? String(task._file).replace(/\.json$/i, "") : "");
  return benchmark && id ? benchmark + ":" + String(id) : "";
}

export function taskRotationEnabled({ matrixV2 = false, benchmark = "", env = process.env } = {}) {
  if (!matrixV2) return false;
  if (!envFlag(env, "OMEGA_ORG_TASK_ROTATION", true)) return false;
  return benchmarkAllowed(benchmark, parseBenchmarks(envValue(env, "OMEGA_ORG_TASK_ROTATION_BENCHMARKS")));
}

export function rotatingOneWaveEnabled({ matrixV2 = false, benchmark = "", env = process.env } = {}) {
  if (!taskRotationEnabled({ matrixV2, benchmark, env })) return false;
  if (!envFlag(env, "OMEGA_ORG_ROTATION_ONE_WAVE", true)) return false;
  return benchmarkAllowed(benchmark, parseBenchmarks(envValue(env, "OMEGA_ORG_ROTATION_ONE_WAVE_BENCHMARKS")));
}

function benchInt(env, benchmark, suffix, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const specific = benchEnvKey("OMEGA_ORG_ROTATION", benchmark, suffix);
  return envInt(env, specific, envInt(env, "OMEGA_ORG_ROTATION_" + suffix, fallback, min, max), min, max);
}

export function rotationTimingDefaults({ benchmark = "", env = process.env } = {}) {
  const bench = String(benchmark || "").trim().toLowerCase();
  const heavy = isHeavyRuntimeBenchmark(bench);
  const defaultMemberWallMs = heavy ? HEAVY_RUNTIME_WALL_MS : (bench === "arc" ? 480000 : 300000);
  const defaultTaskCellWallMs = heavy ? HEAVY_RUNTIME_WALL_MS : (bench === "arc" ? 600000 : 450000);
  const defaultFinalizeMs = heavy ? HEAVY_RUNTIME_WALL_MS : (bench === "arc" ? 120000 : 90000);
  const defaultMaxTurns = heavy ? HEAVY_MAX_TURNS : (bench === "arc" ? 24 : 16);
  const defaultRounds = 1;
  const defaultMessages = heavy ? HEAVY_MAX_MESSAGES : (bench === "arc" ? 128 : 80);
  const memberWallMs = benchInt(env, bench, "MEMBER_WALL_MS", defaultMemberWallMs, 1000);
  const taskCellWallMs = benchInt(env, bench, "TASK_CELL_WALL_MS", defaultTaskCellWallMs, 1000);
  const finalizeMs = benchInt(env, bench, "FINALIZE_MS", defaultFinalizeMs, 1000);
  const maxTurns = benchInt(env, bench, "MAX_TURNS", defaultMaxTurns, 1, 10000);
  const societyMaxMessages = benchInt(env, bench, "SOCIETY_MAX_MESSAGES", defaultMessages, 8, 10000);

  let computedMemberWallMs = heavy ? heavyRuntimeMs(memberWallMs, { benchmark: bench, env, fallback: defaultMemberWallMs }) : memberWallMs;
  let computedTaskCellWallMs = heavy ? heavyRuntimeMs(taskCellWallMs, { benchmark: bench, env, fallback: defaultTaskCellWallMs }) : taskCellWallMs;
  let computedFinalizeMs = heavy ? heavyRuntimeMs(finalizeMs, { benchmark: bench, env, fallback: defaultFinalizeMs }) : finalizeMs;
  let computedMaxTurns = heavy ? heavyRuntimeTurns(maxTurns, { benchmark: bench, env, fallback: defaultMaxTurns }) : maxTurns;
  let computedMaxMessages = heavy ? heavyRuntimeMessages(societyMaxMessages, { benchmark: bench, env, fallback: defaultMessages, min: 8 }) : societyMaxMessages;

  if (heavy && allowSmallHeavyRuntimeWalls(env) && !heavyRuntimeProbeEnabled(env)) {
    if (computedMemberWallMs >= 10000 && computedMemberWallMs < 900000) computedMemberWallMs = 900000;
    if (computedTaskCellWallMs >= 10000 && computedTaskCellWallMs < 900000) computedTaskCellWallMs = 900000;
    if (computedFinalizeMs >= 10000 && computedFinalizeMs < 900000) computedFinalizeMs = 900000;
    if (computedMaxTurns < 256) computedMaxTurns = 256;
    if (computedMaxMessages < 1000) computedMaxMessages = 1000;
  }

  return {
    protocol: TASK_ROTATION_POLICY_PROTOCOL,
    benchmark: bench,
    memberWallMs: computedMemberWallMs,
    taskCellWallMs: computedTaskCellWallMs,
    finalizeMs: computedFinalizeMs,
    maxTurns: computedMaxTurns,
    societyMaxRounds: benchInt(env, bench, "SOCIETY_MAX_ROUNDS", defaultRounds, 1, 20),
    societyMaxMessages: computedMaxMessages,
  };
}

export function rotationTaskCellWallMs({ matrixV2 = false, benchmark = "", env = process.env } = {}) {
  if (!rotatingOneWaveEnabled({ matrixV2, benchmark, env })) return 0;
  return rotationTimingDefaults({ benchmark, env }).taskCellWallMs;
}

export function rotationMemberTurnCap({ matrixV2 = false, benchmark = "", env = process.env, baseMaxTurns = 1000 } = {}) {
  const base = Math.max(1, Math.floor(Number(baseMaxTurns) || 1));
  if (!rotatingOneWaveEnabled({ matrixV2, benchmark, env })) return base;
  if (!envFlag(env, "OMEGA_ORG_ROTATION_TURN_YIELD", true)) return base;
  const bench = String(benchmark || "").trim().toLowerCase();
  const heavy = isHeavyRuntimeBenchmark(bench);
  const fallback = heavy ? HEAVY_ROLE_YIELD_TURNS : (bench === "arc" ? 24 : 32);
  const cap = benchInt(env, bench, "YIELD_TURNS", fallback, 1, 10000);
  return Math.max(1, Math.min(base, cap));
}

export function rotationRuntimeGuards({ matrixV2 = false, benchmark = "", env = process.env } = {}) {
  const rotationOneWave = rotatingOneWaveEnabled({ matrixV2, benchmark, env });
  return {
    protocol: TASK_ROTATION_POLICY_PROTOCOL,
    enabled: taskRotationEnabled({ matrixV2, benchmark, env }),
    rotationOneWave,
    disableInCellReproduction: rotationOneWave && envFlag(env, "OMEGA_ORG_ROTATION_DISABLE_IN_CELL_REPRODUCTION", true),
  };
}

export function rotationRuntimeFailurePolicy({ matrixV2 = false, benchmark = "", env = process.env } = {}) {
  const rotationOneWave = rotatingOneWaveEnabled({ matrixV2, benchmark, env });
  if (!rotationOneWave) {
    return {
      protocol: TASK_ROTATION_POLICY_PROTOCOL,
      enabled: false,
      finalizerTimeoutAction: "runtime-default",
      candidateTriangulationAction: "runtime-default",
      memberWallNoCandidateAction: "runtime-default",
      memberWallExitAfterLedger: false,
      memberWallImmediateExit: false,
    };
  }
  return {
    protocol: TASK_ROTATION_POLICY_PROTOCOL,
    enabled: true,
    finalizerTimeoutAction: String(envValue(env, "OMEGA_ORG_ROTATION_FINALIZER_TIMEOUT_ACTION") || "skip-after-salvage"),
    candidateTriangulationAction: String(envValue(env, "OMEGA_ORG_ROTATION_CANDIDATE_TRIANGULATION_ACTION") || "skip"),
    memberWallNoCandidateAction: String(envValue(env, "OMEGA_ORG_ROTATION_MEMBER_WALL_NO_CANDIDATE_ACTION") || "skip-after-salvage"),
    memberWallExitAfterLedger: envFlag(env, "OMEGA_ORG_ROTATION_MEMBER_WALL_EXIT_AFTER_LEDGER", true),
    memberWallImmediateExit: envFlag(env, "OMEGA_ORG_ROTATION_MEMBER_WALL_IMMEDIATE_EXIT", false),
  };
}

export function taskAttemptRotationDecision({
  task,
  pass = false,
  skipped = false,
  freshCoverage = false,
  attemptsSpent = 1,
  skipsSpent = 0,
  oracleReason = "",
  env = process.env,
} = {}) {
  const key = taskRotationKey(task);
  const benchmark = String(task && task.benchmark || "").trim().toLowerCase();
  const attempts = Math.max(1, Number(attemptsSpent) || 1);
  const skips = Math.max(0, Number(skipsSpent) || 0);
  const maxAttempts = benchInt(env, benchmark, "MAX_ATTEMPTS", isHeavyRuntimeBenchmark(benchmark) ? 3 : 2, 1, 100);
  // Skips are infra verdicts, exempt from max-attempts — but NOT unbounded: a task whose
  // grading keeps skipping must eventually retire instead of camping the rotation forever
  // (2026-07-03: filter-js-from-html looped 6 OOM-skips at ~50 min each).
  let maxSkips = benchInt(env, benchmark, "MAX_SKIPS", 5, 1, 100);
  if (oracleReason) {
    const lower = oracleReason.toLowerCase();
    if (
      lower.includes("oomkilled") ||
      lower.includes("oom") ||
      lower.includes("out of memory") ||
      lower.includes("harness unavailable") ||
      lower.includes("infra unavailable") ||
      lower.includes("infra failure") ||
      lower.includes("produced no output.json") ||
      lower.includes("driver crashed") ||
      lower.includes("eval infra")
    ) {
      maxSkips = 1;
    }
  }
  const failCooldown = benchInt(env, benchmark, "FAIL_COOLDOWN_PASSES", isHeavyRuntimeBenchmark(benchmark) ? 2 : 1, 0, 1000);
  const skipCooldown = benchInt(env, benchmark, "SKIP_COOLDOWN_PASSES", 1, 0, 1000);
  if (pass) {
    return { protocol: TASK_ROTATION_POLICY_PROTOCOL, action: "drop", key, reason: "oracle-pass", attemptsSpent: attempts, maxAttempts, cooldownPasses: 0 };
  }
  if (attempts >= maxAttempts && !skipped) {
    return { protocol: TASK_ROTATION_POLICY_PROTOCOL, action: "drop", key, reason: "max-attempts-after-fail", attemptsSpent: attempts, maxAttempts, cooldownPasses: 0, oracleReason: String(oracleReason || "").slice(0, 200), freshCoverage: !!freshCoverage };
  }
  if (skipped && skips >= maxSkips) {
    return { protocol: TASK_ROTATION_POLICY_PROTOCOL, action: "drop", key, reason: "max-skips-infra", attemptsSpent: attempts, skipsSpent: skips, maxAttempts, maxSkips, cooldownPasses: 0, oracleReason: String(oracleReason || "").slice(0, 200), freshCoverage: !!freshCoverage };
  }
  // Repeated skips back off harder each time (pass-count cooldown; the durable
  // task-attempt-store adds a wall-clock backoff that survives process restarts).
  const cooldownPasses = skipped ? Math.min(1000, skipCooldown * Math.max(1, skips)) : failCooldown;
  if (cooldownPasses <= 0) {
    return { protocol: TASK_ROTATION_POLICY_PROTOCOL, action: "drop", key, reason: skipped ? "skip-no-cooldown" : "fail-no-cooldown", attemptsSpent: attempts, maxAttempts, cooldownPasses: 0, oracleReason: String(oracleReason || "").slice(0, 200), freshCoverage: !!freshCoverage };
  }
  return {
    protocol: TASK_ROTATION_POLICY_PROTOCOL,
    action: "cooldown",
    key,
    reason: skipped ? "oracle-skip-rotate" : "oracle-fail-rotate",
    attemptsSpent: attempts,
    maxAttempts,
    cooldownPasses,
    oracleReason: String(oracleReason || "").slice(0, 200),
    freshCoverage: !!freshCoverage,
  };
}

export function shouldDeferForCooldown({ task, passNum = 0, cooldownUntilByKey } = {}) {
  const key = taskRotationKey(task);
  const untilPass = cooldownUntilByKey && key ? Number(cooldownUntilByKey.get(key) || 0) : 0;
  const current = Number(passNum) || 0;
  return { defer: !!(untilPass && current < untilPass), key, untilPass };
}

export function applyRotationCooldown(cooldownUntilByKey, decision, passNum = 0) {
  if (!cooldownUntilByKey || !decision || !decision.key) return { applied: false, reason: "missing-map-or-key" };
  if (decision.action !== "cooldown") {
    cooldownUntilByKey.delete(decision.key);
    return { applied: false, reason: "not-cooldown", key: decision.key };
  }
  const untilPass = (Number(passNum) || 0) + Math.max(0, Number(decision.cooldownPasses) || 0);
  cooldownUntilByKey.set(decision.key, untilPass);
  return { applied: true, key: decision.key, untilPass };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[task-rotation-policy-selftest] FAIL " + name); } };
  ok("key uses benchmark id", taskRotationKey({ benchmark: "tb2", id: "abc" }) === "tb2:abc");
  ok("requires matrix v2", taskRotationEnabled({ matrixV2: false, benchmark: "tb2", env: {} }) === false);
  ok("default enables tb2", taskRotationEnabled({ matrixV2: true, benchmark: "tb2", env: {} }) === true);
  ok("allowlist blocks finance", taskRotationEnabled({ matrixV2: true, benchmark: "finance", env: { OMEGA_ORG_TASK_ROTATION_BENCHMARKS: "tb2,swe" } }) === false);
  ok("one wave defaults on", rotatingOneWaveEnabled({ matrixV2: true, benchmark: "swe", env: {} }) === true);
  ok("heavy timing gives six hour member wall", rotationTimingDefaults({ benchmark: "swe", env: {} }).memberWallMs === HEAVY_RUNTIME_WALL_MS);
  ok("heavy timing gives six hour task-cell wall", rotationTaskCellWallMs({ matrixV2: true, benchmark: "tb2", env: {} }) === HEAVY_RUNTIME_WALL_MS);
  ok("heavy timing does not cap turns/messages", rotationTimingDefaults({ benchmark: "swe", env: {} }).maxTurns >= 1000 && rotationTimingDefaults({ benchmark: "swe", env: {} }).societyMaxMessages >= 10000);
  ok("heavy turn-yield is separate from hour-scale walls", rotationMemberTurnCap({ matrixV2: true, benchmark: "swe", env: {}, baseMaxTurns: 1000 }) === HEAVY_ROLE_YIELD_TURNS && rotationTimingDefaults({ benchmark: "swe", env: {} }).memberWallMs === HEAVY_RUNTIME_WALL_MS);
  ok("heavy turn-yield can be raised without changing walls", rotationMemberTurnCap({ matrixV2: true, benchmark: "tb2", env: { OMEGA_ORG_ROTATION_TB2_YIELD_TURNS: "256" }, baseMaxTurns: 1000 }) === 256);
  ok("turn-yield off keeps full base turns", rotationMemberTurnCap({ matrixV2: true, benchmark: "swe", env: { OMEGA_ORG_ROTATION_TURN_YIELD: "0" }, baseMaxTurns: 1000 }) === 1000);
  ok("bench override timing is still floor-protected", rotationTimingDefaults({ benchmark: "tb2", env: { OMEGA_ORG_ROTATION_TB2_MEMBER_WALL_MS: "1234" } }).memberWallMs === HEAVY_RUNTIME_WALL_MS);
  ok("bench override task-cell wall is still floor-protected", rotationTaskCellWallMs({ matrixV2: true, benchmark: "tb2", env: { OMEGA_ORG_ROTATION_TB2_TASK_CELL_WALL_MS: "4567" } }) === HEAVY_RUNTIME_WALL_MS);
  ok("small heavy walls require explicit opt-in", rotationTimingDefaults({ benchmark: "tb2", env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1", OMEGA_ORG_ROTATION_TB2_MEMBER_WALL_MS: "1234" } }).memberWallMs === 1234);
  const hardProbeTiming = rotationTimingDefaults({ benchmark: "tb2", env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_ORG_ROTATION_TB2_MEMBER_WALL_MS: "30000", OMEGA_ORG_ROTATION_TB2_TASK_CELL_WALL_MS: "45000", OMEGA_ORG_ROTATION_TB2_FINALIZE_MS: "20000", OMEGA_ORG_ROTATION_TB2_MAX_TURNS: "16", OMEGA_ORG_ROTATION_TB2_SOCIETY_MAX_MESSAGES: "80" } });
  ok("hard probe timing honors explicit bounded heavy walls", hardProbeTiming.memberWallMs === 30000 && hardProbeTiming.taskCellWallMs === 45000 && hardProbeTiming.finalizeMs === 20000);
  ok("hard probe timing honors explicit bounded heavy turns/messages", hardProbeTiming.maxTurns === 16 && hardProbeTiming.societyMaxMessages === 80);
  ok("runtime guards disable in-cell reproduction", rotationRuntimeGuards({ matrixV2: true, benchmark: "arc", env: {} }).disableInCellReproduction === true);
  ok("failure policy skips triangulation", rotationRuntimeFailurePolicy({ matrixV2: true, benchmark: "arc", env: {} }).candidateTriangulationAction === "skip");
  const failDecision = taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, attemptsSpent: 1, env: {} });
  ok("fail cools down", failDecision.action === "cooldown" && failDecision.cooldownPasses === 2);
  const dropDecision = taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, attemptsSpent: 3, env: {} });
  ok("max attempts drops", dropDecision.action === "drop");
  const skipOnce = taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, skipped: true, attemptsSpent: 1, skipsSpent: 1, env: {} });
  ok("first skip cools down", skipOnce.action === "cooldown" && skipOnce.cooldownPasses === 1);
  const skipThrice = taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, skipped: true, attemptsSpent: 1, skipsSpent: 3, env: {} });
  ok("repeated skips back off harder", skipThrice.action === "cooldown" && skipThrice.cooldownPasses === 3);
  const skipCap = taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, skipped: true, attemptsSpent: 1, skipsSpent: 5, env: {} });
  ok("skip cap retires the task", skipCap.action === "drop" && skipCap.reason === "max-skips-infra");
  const oomSkip = taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, skipped: true, attemptsSpent: 1, skipsSpent: 1, oracleReason: "container OOMKilled during oracle grading", env: {} });
  ok("OOMKilled skip immediately drops the task", oomSkip.action === "drop" && oomSkip.reason === "max-skips-infra");
  const evalInfraSkip = taskAttemptRotationDecision({ task: { benchmark: "swe", id: "a" }, pass: false, skipped: true, attemptsSpent: 1, skipsSpent: 1, oracleReason: "SWE eval infra unavailable (NOT a fail)", env: {} });
  ok("eval infra skip immediately drops the task", evalInfraSkip.action === "drop" && evalInfraSkip.reason === "max-skips-infra");
  ok("skips never trip max-attempts drop", taskAttemptRotationDecision({ task: { benchmark: "tb2", id: "a" }, pass: false, skipped: true, attemptsSpent: 9, skipsSpent: 1, env: {} }).action === "cooldown");
  ok("heavy yield default raised to 256", rotationMemberTurnCap({ matrixV2: true, benchmark: "swe", env: {}, baseMaxTurns: 1000 }) === 256);
  const cooldown = new Map();
  ok("apply cooldown", applyRotationCooldown(cooldown, failDecision, 4).untilPass === 6);
  ok("defer during cooldown", shouldDeferForCooldown({ task: { benchmark: "tb2", id: "a" }, passNum: 5, cooldownUntilByKey: cooldown }).defer === true);
  ok("no defer after cooldown", shouldDeferForCooldown({ task: { benchmark: "tb2", id: "a" }, passNum: 6, cooldownUntilByKey: cooldown }).defer === false);
  console.log("[task-rotation-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
