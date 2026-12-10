// delegate-soft-finalize - reserve synthesis time before a delegate hard wall.
//
// This is a pure runtime policy. It does not solve a benchmark, mutate source,
// certify candidates, or decide promotion. It only prevents a role from using
// its entire slice on tools when a final artifact still needs to be synthesized.

import { fileURLToPath } from "node:url";

export const DELEGATE_SOFT_FINALIZE_PROTOCOL = "omega-delegate-soft-finalize/v0";

function cleanBenchmark(value) {
  const b = String(value == null ? "" : value).trim().toLowerCase();
  if (b.includes("tb")) return "tb2";
  if (b.includes("swe")) return "swe";
  if (b.includes("arc")) return "arc";
  return b || "general";
}

function cleanRole(value) {
  return String(value == null ? "" : value).trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_") || "member";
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
  const b = cleanBenchmark(benchmark).toUpperCase();
  return b ? prefix + "_" + b + "_" + suffix : "";
}

function benchInt(env, benchmark, suffix, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const specific = benchKey("OMEGA_ORG_DELEGATE_SOFT_FINALIZE", benchmark, suffix);
  return envInt(env, specific, envInt(env, "OMEGA_ORG_DELEGATE_SOFT_FINALIZE_" + suffix, fallback, min, max), min, max);
}

function isHeavyBenchmark(benchmark) {
  return cleanBenchmark(benchmark) === "tb2" || cleanBenchmark(benchmark) === "swe";
}

function defaultReserveMs(benchmark, wallMs) {
  const wall = Math.max(0, Math.floor(Number(wallMs) || 0));
  if (!wall) return 0;
  if (isHeavyBenchmark(benchmark)) {
    return Math.min(120000, Math.max(30000, Math.floor(wall * 0.25)));
  }
  if (cleanBenchmark(benchmark) === "arc") {
    return Math.min(45000, Math.max(10000, Math.floor(wall * 0.25)));
  }
  return Math.min(60000, Math.max(12000, Math.floor(wall * 0.25)));
}

function defaultMinRunMs(benchmark, wallMs) {
  const wall = Math.max(0, Math.floor(Number(wallMs) || 0));
  if (!wall) return 0;
  if (isHeavyBenchmark(benchmark)) return Math.min(60000, Math.max(15000, Math.floor(wall * 0.15)));
  return Math.min(30000, Math.max(8000, Math.floor(wall * 0.15)));
}

export function planDelegateSoftFinalize({
  benchmark = "general",
  role = "member",
  wallMs = 0,
  maxTurns = 0,
  env = process.env,
} = {}) {
  const bench = cleanBenchmark(benchmark);
  const hardWallMs = Math.max(0, Math.floor(Number(wallMs) || 0));
  const turns = Math.max(0, Math.floor(Number(maxTurns) || 0));
  const enabled = envFlag(env, "OMEGA_ORG_DELEGATE_SOFT_FINALIZE", true);
  const minReserveMs = benchInt(env, bench, "MIN_RESERVE_MS", 8000, 1000);
  const minRunMs = benchInt(env, bench, "MIN_RUN_MS", defaultMinRunMs(bench, hardWallMs), 1000);
  const requestedReserveMs = benchInt(env, bench, "RESERVE_MS", defaultReserveMs(bench, hardWallMs), 1000);

  if (!enabled) {
    return {
      protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
      enabled: false,
      mode: "disabled",
      benchmark: bench,
      role: cleanRole(role),
      hardWallMs,
      runMs: hardWallMs,
      reserveMs: 0,
      finalizerMs: 0,
      maxTurns: turns,
      reason: "disabled by OMEGA_ORG_DELEGATE_SOFT_FINALIZE",
    };
  }
  if (hardWallMs <= 0) {
    return {
      protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
      enabled: false,
      mode: "no-wall",
      benchmark: bench,
      role: cleanRole(role),
      hardWallMs,
      runMs: hardWallMs,
      reserveMs: 0,
      finalizerMs: 0,
      maxTurns: turns,
      reason: "no delegate wall to split",
    };
  }

  const maxReserveMs = Math.max(0, hardWallMs - minRunMs);
  const reserveMs = Math.max(0, Math.min(requestedReserveMs, maxReserveMs));
  if (reserveMs < minReserveMs) {
    return {
      protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
      enabled: false,
      mode: "insufficient-reserve",
      benchmark: bench,
      role: cleanRole(role),
      hardWallMs,
      runMs: hardWallMs,
      reserveMs,
      finalizerMs: 0,
      maxTurns: turns,
      reason: "delegate wall too small to reserve synthesis time",
    };
  }

  const runMs = Math.max(1000, hardWallMs - reserveMs);
  return {
    protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
    enabled: true,
    mode: "soft-wall-with-finalizer-reserve",
    benchmark: bench,
    role: cleanRole(role),
    hardWallMs,
    runMs,
    reserveMs,
    finalizerMs: reserveMs,
    maxTurns: turns,
    timeoutMessage: "delegate soft wall " + runMs + "ms before finalizer reserve " + reserveMs + "ms",
    reason: "reserve synthesis time before delegate hard wall",
  };
}

export function isDelegateSoftFinalizeTimeout(error, plan) {
  if (!plan || plan.protocol !== DELEGATE_SOFT_FINALIZE_PROTOCOL || !plan.enabled) return false;
  return /delegate soft wall \d+ms before finalizer reserve \d+ms/i.test(String(error && error.message ? error.message : error));
}

export function renderDelegateSoftFinalizePrompt(plan) {
  if (!plan || plan.protocol !== DELEGATE_SOFT_FINALIZE_PROTOCOL || !plan.enabled) return "";
  return [
    "[DELEGATE-SOFT-FINALIZE] runtime will interrupt exploration after " + plan.runMs + "ms",
    "and reserve " + plan.reserveMs + "ms for artifact synthesis before the hard " + plan.hardWallMs + "ms role wall.",
    "Make terminal/file calls early; do not wait for the interrupt to create the artifact.",
  ].join(" ");
}

export function delegateSoftFinalizeArtifactOrder({
  benchmark = "general",
  softTimeout = false,
  env = process.env,
} = {}) {
  const bench = cleanBenchmark(benchmark);
  const enabled = envFlag(env, "OMEGA_ORG_DELEGATE_SOFT_FINALIZE_FAST_CONTAINER_FALLBACK", true);
  if (!enabled || !softTimeout) {
    return {
      protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
      benchmark: bench,
      preferWorkContainerFallbackFirst: false,
      reason: enabled ? "not a soft-timeout path" : "disabled by OMEGA_ORG_DELEGATE_SOFT_FINALIZE_FAST_CONTAINER_FALLBACK",
    };
  }
  if (bench === "tb2") {
    return {
      protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
      benchmark: bench,
      preferWorkContainerFallbackFirst: true,
      reason: "TB2 work containers are gradeable artifacts; queue the proven container before spending finalizer reserve.",
    };
  }
  return {
    protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
    benchmark: bench,
    preferWorkContainerFallbackFirst: false,
    reason: "benchmark has no reusable work-container fallback",
  };
}

export function buildDelegateSoftFinalizeAudit(plan, outcome = {}) {
  if (!plan || plan.protocol !== DELEGATE_SOFT_FINALIZE_PROTOCOL) return null;
  return {
    protocol: DELEGATE_SOFT_FINALIZE_PROTOCOL,
    enabled: !!plan.enabled,
    mode: plan.mode,
    benchmark: plan.benchmark,
    role: plan.role,
    hardWallMs: plan.hardWallMs,
    runMs: plan.runMs,
    reserveMs: plan.reserveMs,
    finalizerMs: plan.finalizerMs,
    artifactQueued: !!outcome.artifactQueued,
    finalizerOk: !!outcome.finalizerOk,
    fallbackQueued: !!outcome.fallbackQueued,
    candidateCount: Number(outcome.candidateCount || 0),
    reason: outcome.reason || plan.reason,
  };
}

export function runDelegateSoftFinalizeSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[delegate-soft-finalize-selftest] FAIL " + name));

  const tb2 = planDelegateSoftFinalize({ benchmark: "tb2", role: "reviewer", wallMs: 120000, maxTurns: 16, env: {} });
  ok("tb2 policy enables reserve", tb2.enabled && tb2.runMs < 120000 && tb2.reserveMs >= 30000);
  ok("timeout message is detectable", isDelegateSoftFinalizeTimeout(new Error(tb2.timeoutMessage), tb2));
  ok("prompt names run and reserve", /interrupt exploration/.test(renderDelegateSoftFinalizePrompt(tb2)) && /reserve/.test(renderDelegateSoftFinalizePrompt(tb2)));

  const tiny = planDelegateSoftFinalize({ benchmark: "tb2", wallMs: 5000, env: {} });
  ok("tiny walls fail closed", !tiny.enabled && tiny.mode === "insufficient-reserve");

  const disabled = planDelegateSoftFinalize({ benchmark: "swe", wallMs: 120000, env: { OMEGA_ORG_DELEGATE_SOFT_FINALIZE: "0" } });
  ok("env disables policy", !disabled.enabled && disabled.runMs === 120000);

  const override = planDelegateSoftFinalize({ benchmark: "tb2", wallMs: 60000, env: { OMEGA_ORG_DELEGATE_SOFT_FINALIZE_TB2_RESERVE_MS: "20000" } });
  ok("benchmark reserve override works", override.enabled && override.reserveMs === 20000 && override.runMs === 40000);

  const audit = buildDelegateSoftFinalizeAudit(override, { artifactQueued: true, finalizerOk: true, candidateCount: 2 });
  ok("audit carries protocol and outcome", audit.protocol === DELEGATE_SOFT_FINALIZE_PROTOCOL && audit.finalizerOk && audit.candidateCount === 2);
  const tb2Order = delegateSoftFinalizeArtifactOrder({ benchmark: "tb2", softTimeout: true, env: {} });
  ok("tb2 soft timeout prefers work-container fallback", tb2Order.preferWorkContainerFallbackFirst === true);
  const sweOrder = delegateSoftFinalizeArtifactOrder({ benchmark: "swe", softTimeout: true, env: {} });
  ok("swe soft timeout does not claim a work-container fallback", sweOrder.preferWorkContainerFallbackFirst === false);

  console.log("[delegate-soft-finalize-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runDelegateSoftFinalizeSelftest() ? 0 : 1;
}
