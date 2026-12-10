import { fileURLToPath } from "node:url";
import { heavyRuntimeProbeEnabled, isHeavyRuntimeBenchmark } from "./heavy-runtime-policy.mjs";

export const TRIANGULATION_RUNTIME_POLICY_PROTOCOL = "omega-triangulation-runtime-policy/v0";

function cleanBenchmark(value) {
  return String(value || "").trim().toLowerCase();
}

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

function benchKey(prefix, benchmark, suffix) {
  const b = cleanBenchmark(benchmark).toUpperCase().replace(/[^A-Z0-9]+/g, "_");
  return b ? prefix + "_" + b + "_" + suffix : "";
}

function benchInt(env, benchmark, suffix, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const specific = benchKey("OMEGA_ORG_TRIANGULATION", benchmark, suffix);
  return envInt(env, specific, envInt(env, "OMEGA_ORG_TRIANGULATION_" + suffix, fallback, min, max), min, max);
}

export function planTriangulationRuntime({
  benchmark = "general",
  env = process.env,
  fallbackAgentMs = 90000,
  fallbackMaxTurns = 200,
  fallbackRefuterMs = 45000,
} = {}) {
  const bench = cleanBenchmark(benchmark);
  const hardProbe = heavyRuntimeProbeEnabled(env);
  const heavy = isHeavyRuntimeBenchmark(bench);
  const probeDefaultMs = heavy ? 30000 : Math.min(Math.max(10000, Number(fallbackAgentMs) || 30000), 30000);
  const probeDefaultTurns = heavy ? 3 : Math.min(Math.max(1, Number(fallbackMaxTurns) || 3), 3);
  const defaultAgentMs = hardProbe ? probeDefaultMs : Math.max(30000, Number(fallbackAgentMs) || 90000);
  const defaultTurns = hardProbe ? probeDefaultTurns : Math.max(1, Number(fallbackMaxTurns) || 200);
  const defaultRefuterMs = hardProbe ? Math.min(Math.max(5000, Number(fallbackRefuterMs) || 15000), 15000) : Math.max(15000, Number(fallbackRefuterMs) || 45000);
  const agentMs = benchInt(env, bench, "AGENT_MS", defaultAgentMs, 1000);
  const maxTurns = benchInt(env, bench, "MAX_TURNS", defaultTurns, 1, 10000);
  const refuterMs = benchInt(env, bench, "REFUTER_MS", defaultRefuterMs, 1000);
  return {
    protocol: TRIANGULATION_RUNTIME_POLICY_PROTOCOL,
    benchmark: bench,
    mode: hardProbe ? "bounded-probe" : "runtime-default",
    hardProbe,
    agentMs,
    maxTurns,
    refuterMs,
    reason: hardProbe
      ? "hard probe bounds advisory triangulation so execution oracle can ledger"
      : "production triangulation uses runtime heavy-task budget",
  };
}

export function candidateTriangulationDispatchDecision({
  benchmark = "general",
  source = "candidate",
  rotationAction = "runtime-default",
  env = process.env,
} = {}) {
  const bench = cleanBenchmark(benchmark);
  const action = String(rotationAction || "runtime-default").trim().toLowerCase();
  const heavy = isHeavyRuntimeBenchmark(bench);
  const explicitHeavy = envValue(env, "OMEGA_ORG_HEAVY_CANDIDATE_TRIANGULATION");
  if (!envFlag(env, "OMEGA_ORG_TRIANGULATE", true)) {
    return { protocol: TRIANGULATION_RUNTIME_POLICY_PROTOCOL, benchmark: bench, source, shouldRun: false, reason: "triangulation-disabled" };
  }
  if (action === "skip") {
    return { protocol: TRIANGULATION_RUNTIME_POLICY_PROTOCOL, benchmark: bench, source, shouldRun: false, reason: "rotation-policy-skip" };
  }
  if (heavy) {
    const heavyEnabled = explicitHeavy == null || explicitHeavy === ""
      ? false
      : envFlag(env, "OMEGA_ORG_HEAVY_CANDIDATE_TRIANGULATION", false);
    if (!heavyEnabled && action !== "run") {
      return {
        protocol: TRIANGULATION_RUNTIME_POLICY_PROTOCOL,
        benchmark: bench,
        source,
        shouldRun: false,
        reason: "heavy-candidate-triangulation-yields-to-producer-proof",
      };
    }
  }
  return {
    protocol: TRIANGULATION_RUNTIME_POLICY_PROTOCOL,
    benchmark: bench,
    source,
    shouldRun: true,
    reason: heavy ? "heavy-candidate-triangulation-explicitly-enabled" : "triangulation-enabled",
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => {
    if (cond) pass += 1;
    else {
      fail += 1;
      console.error("[triangulation-runtime-policy-selftest] FAIL " + name);
    }
  };

  const prod = planTriangulationRuntime({ benchmark: "tb2", env: {}, fallbackAgentMs: 21600000, fallbackMaxTurns: 1000 });
  ok("production keeps heavy fallback", prod.mode === "runtime-default" && prod.agentMs === 21600000 && prod.maxTurns === 1000);

  const probe = planTriangulationRuntime({ benchmark: "tb2", env: { OMEGA_ORG_HARD_PROBE: "1" }, fallbackAgentMs: 21600000, fallbackMaxTurns: 1000 });
  ok("hard probe bounds heavy triangulation", probe.mode === "bounded-probe" && probe.agentMs === 30000 && probe.maxTurns === 3 && probe.refuterMs <= 15000);

  const override = planTriangulationRuntime({
    benchmark: "swe",
    env: { OMEGA_ORG_HARD_PROBE: "1", OMEGA_ORG_TRIANGULATION_SWE_AGENT_MS: "7000", OMEGA_ORG_TRIANGULATION_MAX_TURNS: "2" },
    fallbackAgentMs: 21600000,
    fallbackMaxTurns: 1000,
  });
  ok("env overrides probe budget", override.agentMs === 7000 && override.maxTurns === 2);

  const light = planTriangulationRuntime({ benchmark: "arc", env: { OMEGA_ORG_HARD_PROBE: "1" }, fallbackAgentMs: 60000, fallbackMaxTurns: 24 });
  ok("light probe is bounded", light.agentMs === 30000 && light.maxTurns === 3);
  const heavyDispatch = candidateTriangulationDispatchDecision({ benchmark: "tb2", env: {} });
  ok("heavy candidate triangulation yields by default", !heavyDispatch.shouldRun && heavyDispatch.reason === "heavy-candidate-triangulation-yields-to-producer-proof");
  const heavyExplicit = candidateTriangulationDispatchDecision({ benchmark: "swe", env: { OMEGA_ORG_HEAVY_CANDIDATE_TRIANGULATION: "1" } });
  ok("heavy candidate triangulation can be explicitly enabled", heavyExplicit.shouldRun);
  const lightDispatch = candidateTriangulationDispatchDecision({ benchmark: "arc", env: {} });
  ok("light candidate triangulation remains enabled", lightDispatch.shouldRun);
  const rotationSkip = candidateTriangulationDispatchDecision({ benchmark: "arc", rotationAction: "skip", env: {} });
  ok("rotation skip still wins", !rotationSkip.shouldRun && rotationSkip.reason === "rotation-policy-skip");

  console.log("[triangulation-runtime-policy-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
