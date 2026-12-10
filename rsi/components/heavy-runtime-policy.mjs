import { fileURLToPath } from "node:url";

export const HEAVY_RUNTIME_POLICY_PROTOCOL = "omega-heavy-runtime-policy/v0";
export const HEAVY_RUNTIME_MIN_MS = 6 * 60 * 60 * 1000;
export const HEAVY_RUNTIME_MIN_TURNS = 1000;
export const HEAVY_RUNTIME_MIN_MESSAGES = 10000;

export function isHeavyRuntimeBenchmark(benchmark) {
  const b = String(benchmark || "").trim().toLowerCase();
  return b === "swe" || b === "tb2";
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = false) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

export function allowSmallHeavyRuntimeWalls(env = process.env) {
  return envFlag(env, "OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS", false)
    || envFlag(env, "OMEGA_ORG_SMOKE", false)
    || envFlag(env, "OMEGA_SMOKE", false);
}

export function heavyRuntimeProbeEnabled(env = process.env) {
  return envFlag(env, "OMEGA_ORG_HARD_PROBE", false)
    || envFlag(env, "OMEGA_ORG_BOUNDED_PROBE", false)
    || envFlag(env, "OMEGA_ORG_PROOF_PROBE", false);
}

export function heavyRuntimeMs(value, { benchmark = "swe", env = process.env, fallback = HEAVY_RUNTIME_MIN_MS, min = 1000 } = {}) {
  const raw = Number(value);
  const base = Number.isFinite(raw) ? raw : Number(fallback);
  const isSmoke = envFlag(env, "OMEGA_ORG_SMOKE", false) || envFlag(env, "OMEGA_SMOKE", false);
  let heavyFloor = HEAVY_RUNTIME_MIN_MS;
  if (isSmoke) {
    heavyFloor = 15000;
  } else if (heavyRuntimeProbeEnabled(env)) {
    heavyFloor = Number(min) || 0;
  } else if (allowSmallHeavyRuntimeWalls(env)) {
    heavyFloor = base < 10000 ? 1000 : 900000;
  }
  const floor = isHeavyRuntimeBenchmark(benchmark)
    ? Math.max(Number(min) || 0, heavyFloor)
    : Number(min) || 0;
  return Math.max(floor, Number.isFinite(base) ? Math.floor(base) : HEAVY_RUNTIME_MIN_MS);
}

export function heavyRuntimeTurns(value, { benchmark = "swe", env = process.env, fallback = HEAVY_RUNTIME_MIN_TURNS, min = 1 } = {}) {
  const raw = Number(value);
  const base = Number.isFinite(raw) ? raw : Number(fallback);
  const heavyTurnsFloor = heavyRuntimeProbeEnabled(env)
    ? (Number(min) || 0)
    : (allowSmallHeavyRuntimeWalls(env) ? 256 : HEAVY_RUNTIME_MIN_TURNS);
  const floor = isHeavyRuntimeBenchmark(benchmark)
    ? Math.max(Number(min) || 0, heavyTurnsFloor)
    : Number(min) || 0;
  return Math.max(floor, Number.isFinite(base) ? Math.floor(base) : HEAVY_RUNTIME_MIN_TURNS);
}

export function heavyRuntimeMessages(value, { benchmark = "swe", env = process.env, fallback = HEAVY_RUNTIME_MIN_MESSAGES, min = 1 } = {}) {
  const raw = Number(value);
  const base = Number.isFinite(raw) ? raw : Number(fallback);
  const heavyMessagesFloor = heavyRuntimeProbeEnabled(env)
    ? (Number(min) || 0)
    : (allowSmallHeavyRuntimeWalls(env) ? 1000 : HEAVY_RUNTIME_MIN_MESSAGES);
  const floor = isHeavyRuntimeBenchmark(benchmark)
    ? Math.max(Number(min) || 0, heavyMessagesFloor)
    : Number(min) || 0;
  return Math.max(floor, Number.isFinite(base) ? Math.floor(base) : HEAVY_RUNTIME_MIN_MESSAGES);
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass++;
    else {
      fail++;
      console.error("[heavy-runtime-policy-selftest] FAIL " + name);
    }
  };
  ok("swe is heavy", isHeavyRuntimeBenchmark("swe") === true);
  ok("tb2 is heavy", isHeavyRuntimeBenchmark("tb2") === true);
  ok("arc is not heavy", isHeavyRuntimeBenchmark("arc") === false);
  ok("heavy ms floors to six hours", heavyRuntimeMs(120000, { benchmark: "tb2", env: {} }) === HEAVY_RUNTIME_MIN_MS);
  ok("heavy turns floor", heavyRuntimeTurns(3, { benchmark: "swe", env: {} }) === HEAVY_RUNTIME_MIN_TURNS);
  ok("heavy messages floor", heavyRuntimeMessages(40, { benchmark: "tb2", env: {} }) === HEAVY_RUNTIME_MIN_MESSAGES);
  ok("explicit smoke opt-in permits small walls with 15min floor", heavyRuntimeMs(120000, { benchmark: "swe", env: { OMEGA_ORG_ALLOW_SMALL_HEAVY_WALLS: "1" } }) === 900000);
  ok("hard probe mode preserves explicit heavy wall", heavyRuntimeMs(30000, { benchmark: "tb2", env: { OMEGA_ORG_HARD_PROBE: "1" }, min: 10000 }) === 30000);
  ok("hard probe mode preserves explicit heavy turns", heavyRuntimeTurns(16, { benchmark: "swe", env: { OMEGA_ORG_HARD_PROBE: "1" }, min: 1 }) === 16);
  ok("hard probe mode preserves explicit heavy message budget", heavyRuntimeMessages(80, { benchmark: "tb2", env: { OMEGA_ORG_HARD_PROBE: "1" }, min: 8 }) === 80);
  ok("light benchmark remains small", heavyRuntimeMs(120000, { benchmark: "arc", env: {} }) === 120000);
  console.log("[heavy-runtime-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
