#!/usr/bin/env node
// infra-watchdog — pure decisions for HEALING the container infrastructure the fleet grades on.
//
// The gap this closes (2026-07-03 root-cause): when tb2/swe grading infra degrades (docker daemon
// EIO/unreachable, OOM-killed graders, missing images) the org SKIPS tasks — correctly never faking
// a verdict — but NOTHING heals the infra. Agents escalated "can the docker daemon be restarted?"
// to a human because no code could do it; one poison task burned 20+ lane-hours over two nights.
//
// Pure planner (unit-tested): the runtime (omega-fleet recover pulse) supplies the daemon probe
// result + recent ledger rows + persisted state, and executes the returned actions:
//   heal-daemon   — daemon probe failed → restart the container VM (colima). Rate-limited.
//   prune-exited  — infra-skips accumulating while the daemon is healthy → clear exited
//                   omega-labeled containers to relieve VM memory/disk pressure. Rate-limited.
//   advisory      — something is wrong but action is rate-limited; emit an event, a human or a
//                   later pulse acts.

export const INFRA_WATCHDOG_PROTOCOL = "omega-infra-watchdog/v0";

const envInt = (env, key, fallback, min) => {
  const n = Math.floor(Number(env && env[key]));
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
};

export function isInfraSkipRow(r) {
  if (!r || (r.oracle !== "skip" && r.skipped !== true)) return false;
  const reason = String(r.reason || r.oracleReason || "");
  return /infra unavailable|oomkilled|out of memory|harness unavailable|infra failure|image not present|driver crashed/i.test(reason);
}

export function planInfraWatchdog({ daemonHealthy = true, ledgerRows = [], state = {}, now = Date.now(), env = {} } = {}) {
  const windowMs = envInt(env, "OMEGA_INFRA_WATCHDOG_WINDOW_MS", 2 * 60 * 60 * 1000, 60000);
  const skipThreshold = envInt(env, "OMEGA_INFRA_WATCHDOG_SKIP_THRESHOLD", 3, 1);
  const healMinIntervalMs = envInt(env, "OMEGA_INFRA_HEAL_MIN_INTERVAL_MS", 60 * 60 * 1000, 60000);
  const pruneMinIntervalMs = envInt(env, "OMEGA_INFRA_PRUNE_MIN_INTERVAL_MS", 30 * 60 * 1000, 60000);
  const ts = (r) => { const t = Date.parse((r && (r.ts || r.at)) || ""); return Number.isFinite(t) ? t : 0; };
  const recentSkips = (Array.isArray(ledgerRows) ? ledgerRows : [])
    .filter((r) => isInfraSkipRow(r) && now - ts(r) <= windowMs);
  const actions = [];
  const next = { ...state };
  if (!daemonHealthy) {
    // Daemon unreachable (zombie-daemon EIO class): the ONLY fix is restarting the VM. Rate-limit
    // hard — a colima restart kills every running container, so repeated heals are worse than the
    // disease; if the first heal doesn't stick, surface an advisory instead of thrashing.
    if (!Number(state.lastHealAt) || now - Number(state.lastHealAt) >= healMinIntervalMs) {
      actions.push({ kind: "heal-daemon", reason: "docker daemon probe failed" });
      next.lastHealAt = now;
      next.healCount = (Number(state.healCount) || 0) + 1;
    } else {
      actions.push({ kind: "advisory", reason: "docker daemon probe failed but heal is rate-limited (last heal " + Math.round((now - Number(state.lastHealAt)) / 60000) + "min ago) — needs a human if this persists" });
    }
  } else if (recentSkips.length >= skipThreshold) {
    if (!Number(state.lastPruneAt) || now - Number(state.lastPruneAt) >= pruneMinIntervalMs) {
      actions.push({ kind: "prune-exited", reason: recentSkips.length + " infra-skip(s) in the last " + Math.round(windowMs / 60000) + "min with a healthy daemon — relieving VM pressure", skipCount: recentSkips.length });
      next.lastPruneAt = now;
    } else {
      actions.push({ kind: "advisory", reason: recentSkips.length + " infra-skip(s) in window; prune rate-limited", skipCount: recentSkips.length });
    }
  }
  return { protocol: INFRA_WATCHDOG_PROTOCOL, actions, state: next, skipCount: recentSkips.length, daemonHealthy };
}

function runSelftest() {
  let pass = 0, fail = 0;
  const ok = (n, c) => { if (c) pass++; else { fail++; console.error("[infra-watchdog] FAIL " + n); } };
  const now = 1_000_000_000_000;
  const skipRow = (minAgo, reason) => ({ ts: new Date(now - minAgo * 60000).toISOString(), oracle: "skip", reason });

  ok("healthy + quiet -> no actions", planInfraWatchdog({ daemonHealthy: true, ledgerRows: [], now }).actions.length === 0);
  const dead = planInfraWatchdog({ daemonHealthy: false, ledgerRows: [], state: {}, now });
  ok("dead daemon -> heal-daemon", dead.actions.some((a) => a.kind === "heal-daemon"));
  ok("heal stamps state", Number(dead.state.lastHealAt) === now && dead.state.healCount === 1);
  const deadAgain = planInfraWatchdog({ daemonHealthy: false, ledgerRows: [], state: dead.state, now: now + 10 * 60000 });
  ok("second heal within the hour is rate-limited to advisory", deadAgain.actions.length === 1 && deadAgain.actions[0].kind === "advisory");
  const deadLater = planInfraWatchdog({ daemonHealthy: false, ledgerRows: [], state: dead.state, now: now + 61 * 60000 });
  ok("heal re-allowed after the interval", deadLater.actions.some((a) => a.kind === "heal-daemon"));
  const rows = [skipRow(5, "tb2 infra unavailable: tb2 work container OOMKilled during oracle grading"), skipRow(30, "tb2 infra unavailable: task image not present locally"), skipRow(90, "swe infra failure: driver crashed")];
  const pressure = planInfraWatchdog({ daemonHealthy: true, ledgerRows: rows, now });
  ok("3 infra-skips in window + healthy daemon -> prune-exited", pressure.actions.some((a) => a.kind === "prune-exited") && pressure.skipCount === 3);
  const stale = planInfraWatchdog({ daemonHealthy: true, ledgerRows: [skipRow(200, "tb2 infra unavailable: OOMKilled"), skipRow(300, "tb2 infra unavailable: OOMKilled"), skipRow(400, "tb2 infra unavailable: OOMKilled")], now });
  ok("old skips outside the window do not trigger", stale.actions.length === 0 && stale.skipCount === 0);
  ok("ordinary failed row is not an infra-skip", !isInfraSkipRow({ oracle: "fail", reason: "tests failed" }));
  ok("real oracle skip without infra reason is not counted", !isInfraSkipRow({ oracle: "skip", reason: "walled out of time" }));
  const prunedTwice = planInfraWatchdog({ daemonHealthy: true, ledgerRows: rows, state: pressure.state, now: now + 5 * 60000 });
  ok("second prune within 30min is advisory", prunedTwice.actions.length === 1 && prunedTwice.actions[0].kind === "advisory");
  console.log("[infra-watchdog-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

import { fileURLToPath } from "node:url";
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
