// tb2-verifier-process-hygiene - keep long Selenium TB2 verifier runs from
// OOMing on stale Chromium roots.
//
// This is oracle-runtime maintenance, not a solver or grader. It never reads
// hidden tests/solutions and never changes task files. It only kills orphaned
// top-level Chromium browser roots that the official Selenium verifier left
// behind after a prior batch.
import { fileURLToPath } from "node:url";

export const TB2_VERIFIER_PROCESS_HYGIENE_PROTOCOL = "omega-tb2-verifier-process-hygiene/v0";

export function tb2OrphanWorkContainerDecision({ labels = {}, ownerAlive = false } = {}) {
  const owned = labels && labels["omega.rsi"] === "tb2" && labels["omega.kind"] === "work";
  const ownerPid = Number(labels && labels["omega.pid"]);
  if (!owned) return { remove: false, reason: "not-an-omega-tb2-work-container", ownerPid: null };
  if (!Number.isFinite(ownerPid) || ownerPid <= 0) return { remove: false, reason: "missing-valid-owner-pid", ownerPid: null };
  if (ownerAlive) return { remove: false, reason: "owner-alive", ownerPid };
  return { remove: true, reason: "owner-dead", ownerPid };
}

function envValue(env, key) {
  return env && Object.prototype.hasOwnProperty.call(env, key) ? env[key] : undefined;
}

function envFlag(env, key, fallback = true) {
  const raw = envValue(env, key);
  if (raw == null || raw === "") return fallback;
  return !["0", "false", "off", "no", "disabled"].includes(String(raw).trim().toLowerCase());
}

function intEnv(env, key, fallback, min, max) {
  const n = Number(envValue(env, key));
  const v = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.max(min, Math.min(max, v));
}

export function tb2VerifierProcessHygienePlan({ env = process.env, taskId = "" } = {}) {
  const enabled = envFlag(env, "OMEGA_TB2_VERIFIER_PROCESS_HYGIENE", true);
  const intervalSec = intEnv(env, "OMEGA_TB2_VERIFIER_HYGIENE_INTERVAL_SEC", 30, 5, 300);
  const staleSec = intEnv(env, "OMEGA_TB2_VERIFIER_CHROME_STALE_SEC", 90, 30, 3600);
  const maxKillsPerSweep = intEnv(env, "OMEGA_TB2_VERIFIER_HYGIENE_MAX_KILLS", 16, 1, 128);
  return {
    protocol: TB2_VERIFIER_PROCESS_HYGIENE_PROTOCOL,
    enabled,
    taskId: String(taskId || "").slice(0, 180),
    intervalSec,
    staleSec,
    maxKillsPerSweep,
    target: "orphaned-chromium-roots",
  };
}

export function tb2VerifierCleanupShell(plan = {}) {
  const staleSec = Math.max(30, Math.floor(Number(plan.staleSec) || 90));
  const intervalSec = Math.max(5, Math.floor(Number(plan.intervalSec) || 30));
  const maxKills = Math.max(1, Math.floor(Number(plan.maxKillsPerSweep) || 16));
  return [
    "_omega_tb2_verifier_hygiene() {",
    "  while :; do",
    `    sleep ${intervalSec} || exit 0`,
    `    _omega_pids="$(ps -eo pid=,ppid=,etimes=,args= 2>/dev/null | awk '$2 == 1 && $3 > ${staleSec} && /chromium --show-component/ {print $1}' | head -n ${maxKills})"`,
    '    if [ -n "$_omega_pids" ]; then',
    '      _omega_count="$(printf "%s\\n" "$_omega_pids" | wc -w | tr -d " ")"',
    `      printf '[omega-tb2-hygiene] stale-chromium killed=%s staleSec=${staleSec}\\n' "$_omega_count" >&2`,
    '      for _omega_pid in $_omega_pids; do kill -TERM "$_omega_pid" 2>/dev/null || true; done',
    "      sleep 2 || true",
    '      for _omega_pid in $_omega_pids; do kill -KILL "$_omega_pid" 2>/dev/null || true; done',
    "    fi",
    "  done",
    "}",
  ].join("\n");
}

export function wrapTb2VerifierCommand(command, plan = {}) {
  if (!plan || plan.enabled === false) return String(command || "");
  const base = String(command || "").trim();
  if (!base) return base;
  return [
    tb2VerifierCleanupShell(plan),
    "_omega_tb2_verifier_hygiene &",
    "_omega_tb2_hygiene_pid=$!",
    "_omega_tb2_stop_hygiene() {",
    '  kill "$_omega_tb2_hygiene_pid" 2>/dev/null || true',
    '  wait "$_omega_tb2_hygiene_pid" 2>/dev/null || true',
    "}",
    "trap _omega_tb2_stop_hygiene EXIT INT TERM",
    base,
    "_omega_tb2_status=$?",
    "_omega_tb2_stop_hygiene",
    "exit $_omega_tb2_status",
  ].join("\n");
}

export function parseTb2VerifierProcessHygieneOutput(output = "") {
  let sweeps = 0;
  let killed = 0;
  for (const m of String(output || "").matchAll(/\[omega-tb2-hygiene\]\s+stale-chromium\s+killed=([0-9]+)/g)) {
    sweeps += 1;
    killed += Number(m[1]) || 0;
  }
  return {
    protocol: TB2_VERIFIER_PROCESS_HYGIENE_PROTOCOL,
    sweeps,
    killed,
    active: sweeps > 0,
  };
}

export function tb2VerifierProcessHygieneAuditRow({
  ts = new Date().toISOString(),
  task = "",
  phase = "start",
  plan = {},
  summary = null,
} = {}) {
  return {
    ts,
    kind: "tb2-verifier-process-hygiene",
    protocol: TB2_VERIFIER_PROCESS_HYGIENE_PROTOCOL,
    benchmark: "tb2",
    task: String(task || plan.taskId || "").slice(0, 180),
    phase: String(phase || "start").slice(0, 80),
    enabled: plan.enabled !== false,
    intervalSec: Number(plan.intervalSec) || 0,
    staleSec: Number(plan.staleSec) || 0,
    maxKillsPerSweep: Number(plan.maxKillsPerSweep) || 0,
    target: String(plan.target || "orphaned-chromium-roots"),
    ...(summary ? {
      sweeps: Number(summary.sweeps) || 0,
      killed: Number(summary.killed) || 0,
    } : {}),
  };
}

function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, cond) => cond ? pass++ : (fail++, console.error("[tb2-verifier-process-hygiene-selftest] FAIL " + name));

  const plan = tb2VerifierProcessHygienePlan({ env: {}, taskId: "filter-js-from-html" });
  ok("default enabled", plan.enabled === true && plan.staleSec === 90 && plan.maxKillsPerSweep === 16);
  const disabled = tb2VerifierProcessHygienePlan({ env: { OMEGA_TB2_VERIFIER_PROCESS_HYGIENE: "0" } });
  ok("env disables", disabled.enabled === false);
  const wrapped = wrapTb2VerifierCommand("cd /app && bash /tests/test.sh", plan);
  ok("wrapper keeps original command", /bash \/tests\/test\.sh/.test(wrapped));
  ok("wrapper targets orphaned top-level chromium", /\$2 == 1/.test(wrapped) && /chromium --show-component/.test(wrapped));
  ok("disabled wrapper is identity", wrapTb2VerifierCommand("echo ok", disabled) === "echo ok");
  const parsed = parseTb2VerifierProcessHygieneOutput("[omega-tb2-hygiene] stale-chromium killed=16 staleSec=90\nx\n[omega-tb2-hygiene] stale-chromium killed=2 staleSec=90");
  ok("summary parses sweeps and kills", parsed.sweeps === 2 && parsed.killed === 18 && parsed.active === true);
  const row = tb2VerifierProcessHygieneAuditRow({ task: "x", plan, summary: parsed, phase: "finish" });
  ok("audit row carries proof", row.protocol === TB2_VERIFIER_PROCESS_HYGIENE_PROTOCOL && row.kind === "tb2-verifier-process-hygiene" && row.killed === 18);
  ok("dead owner permits work-container cleanup", tb2OrphanWorkContainerDecision({ labels: { "omega.rsi": "tb2", "omega.kind": "work", "omega.pid": "42" }, ownerAlive: false }).remove === true);
  ok("live owner preserves work container", tb2OrphanWorkContainerDecision({ labels: { "omega.rsi": "tb2", "omega.kind": "work", "omega.pid": "42" }, ownerAlive: true }).remove === false);
  ok("unowned container is never removed", tb2OrphanWorkContainerDecision({ labels: { "omega.rsi": "tb2", "omega.kind": "grader", "omega.pid": "42" }, ownerAlive: false }).remove === false);
  ok("missing owner pid fails closed", tb2OrphanWorkContainerDecision({ labels: { "omega.rsi": "tb2", "omega.kind": "work" }, ownerAlive: false }).remove === false);
  console.log("[tb2-verifier-process-hygiene-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes("--selftest")) {
  process.exitCode = runSelftest() ? 0 : 1;
}
