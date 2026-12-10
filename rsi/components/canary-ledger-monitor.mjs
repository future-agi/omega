import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { hardenRsiEntryPoint } from "../runtime/harden-process.mjs";

export const CANARY_LEDGER_MONITOR_PROTOCOL = "omega-canary-ledger-monitor/v0";

export function countJsonlRows(file) {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function ensureParent(file) {
  if (!file) return;
  mkdirSync(dirname(resolve(file)), { recursive: true });
}

function monitorEnvToChild(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (key.startsWith("OMEGA_LEDGER_MONITOR_")) delete out[key];
  }
  return out;
}

function writeStopFile(stopFile, payload) {
  if (!stopFile) return false;
  try {
    ensureParent(stopFile);
    writeFileSync(stopFile, JSON.stringify(payload) + "\n");
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(exitRef, ms) {
  const deadline = Date.now() + Math.max(0, Number(ms) || 0);
  while (!exitRef.exit && Date.now() < deadline) await sleep(100);
  return !!exitRef.exit;
}

export async function runLedgerMonitoredProcess({
  command = process.execPath,
  argv = [],
  cwd = process.cwd(),
  env = process.env,
  ledgerFile,
  logFile,
  stopFile = "",
  sampleSize = 1,
  timeoutMs = 60_000,
  pollMs = 1000,
  stopGraceMs = 15_000,
} = {}) {
  const startedAt = new Date().toISOString();
  const targetRows = Math.max(1, Math.floor(Number(sampleSize) || 1));
  const timeout = Math.max(1, Number(timeoutMs) || 1);
  const poll = Math.max(50, Number(pollMs) || 1000);
  const grace = Math.max(100, Number(stopGraceMs) || 15_000);
  if (!ledgerFile) throw new Error("ledgerFile is required");
  if (!logFile) throw new Error("logFile is required");
  ensureParent(ledgerFile);
  ensureParent(logFile);
  if (stopFile) ensureParent(stopFile);

  const fd = openSync(logFile, "a");
  const exitRef = { exit: null, error: null };
  let child = null;
  try {
    child = spawn(command, argv, {
      cwd,
      env: monitorEnvToChild(env),
      stdio: ["ignore", fd, fd],
    });
    child.on("exit", (code, signal) => { exitRef.exit = { code, signal }; });
    child.on("error", (error) => { exitRef.error = String(error && error.message ? error.message : error); });

    const deadline = Date.now() + timeout;
    let reason = "";
    let stopRequested = false;
    let killed = false;
    let rows = 0;
    while (!exitRef.exit && !exitRef.error) {
      rows = countJsonlRows(ledgerFile);
      if (rows >= targetRows) {
        reason = "ledger-sample-complete";
        stopRequested = writeStopFile(stopFile, {
          protocol: CANARY_LEDGER_MONITOR_PROTOCOL,
          reason,
          rows,
          sampleSize: targetRows,
          ts: new Date().toISOString(),
        });
        try { child.kill("SIGTERM"); killed = true; } catch {}
        break;
      }
      if (Date.now() >= deadline) {
        reason = "timeout";
        stopRequested = writeStopFile(stopFile, {
          protocol: CANARY_LEDGER_MONITOR_PROTOCOL,
          reason,
          rows,
          sampleSize: targetRows,
          ts: new Date().toISOString(),
        });
        try { child.kill("SIGTERM"); killed = true; } catch {}
        break;
      }
      await sleep(poll);
    }

    if ((reason === "ledger-sample-complete" || reason === "timeout") && !exitRef.exit) {
      const exited = await waitForExit(exitRef, grace);
      if (!exited) {
        try { child.kill("SIGKILL"); killed = true; } catch {}
        await waitForExit(exitRef, 5000);
      }
    }

    rows = countJsonlRows(ledgerFile);
    if (!reason) reason = rows >= targetRows ? "ledger-sample-complete-on-exit" : "child-exited";
    const ok = reason.startsWith("ledger-sample-complete") || (!exitRef.error && exitRef.exit && exitRef.exit.code === 0);
    return {
      protocol: CANARY_LEDGER_MONITOR_PROTOCOL,
      ok,
      reason,
      rows,
      sampleSize: targetRows,
      startedAt,
      finishedAt: new Date().toISOString(),
      timeoutMs: timeout,
      pollMs: poll,
      stopFile,
      stopRequested,
      killed,
      target: {
        command,
        argv,
        cwd,
        pid: child && child.pid || null,
        exit: exitRef.exit,
        error: exitRef.error,
      },
    };
  } finally {
    try { closeSync(fd); } catch {}
  }
}

function parseJson(value, fallback) {
  try {
    return JSON.parse(String(value || ""));
  } catch {
    return fallback;
  }
}

async function runSelftest() {
  const root = resolve(process.cwd(), ".tmp-canary-ledger-monitor-" + process.pid);
  const ledgerFile = resolve(root, "ledger.jsonl");
  const logFile = resolve(root, "run.log");
  const stopFile = resolve(root, "stop");
  const childCode = [
    "const fs=require('node:fs');",
    "fs.mkdirSync(require('node:path').dirname(process.env.TEST_LEDGER),{recursive:true});",
    "fs.appendFileSync(process.env.TEST_LEDGER, JSON.stringify({ok:true})+'\\n');",
    "setInterval(()=>{},1000);",
  ].join("");
  const summary = await runLedgerMonitoredProcess({
    command: process.execPath,
    argv: ["-e", childCode],
    env: { ...process.env, TEST_LEDGER: ledgerFile },
    ledgerFile,
    logFile,
    stopFile,
    sampleSize: 1,
    timeoutMs: 10_000,
    pollMs: 100,
    stopGraceMs: 1000,
  });
  const pass = summary.ok && summary.rows === 1 && summary.reason === "ledger-sample-complete" && existsSync(stopFile);
  console.log("[canary-ledger-monitor-selftest] " + (pass ? "1 pass / 0 fail" : "0 pass / 1 fail"));
  if (!pass) console.error(JSON.stringify(summary, null, 2));
  return pass;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--selftest")) {
    process.exitCode = (await runSelftest()) ? 0 : 1;
  } else {
    // P-POLL ruling 51: a source-fitness canary (rsi-git-matrix runSourceFitnessCanaryLane) runs in this process, which
    // starts the candidate runner and decides the verdict, so it freezes the built-in prototypes before it reads its
    // command from OMEGA_LEDGER_MONITOR_*. OMEGA_CORE_DIST (set by the lane) names the core it hardens with.
    // The --selftest branch, which a candidate's own copy runs, is not hardened.
    await hardenRsiEntryPoint({ entry: "canary-ledger-monitor" });
    const summary = await runLedgerMonitoredProcess({
      command: process.env.OMEGA_LEDGER_MONITOR_COMMAND || process.execPath,
      argv: parseJson(process.env.OMEGA_LEDGER_MONITOR_ARGV_JSON, []),
      cwd: process.env.OMEGA_LEDGER_MONITOR_CWD || process.cwd(),
      env: process.env,
      ledgerFile: process.env.OMEGA_LEDGER_MONITOR_LEDGER_FILE,
      logFile: process.env.OMEGA_LEDGER_MONITOR_LOG_FILE,
      stopFile: process.env.OMEGA_LEDGER_MONITOR_STOP_FILE || "",
      sampleSize: Number(process.env.OMEGA_LEDGER_MONITOR_SAMPLE_SIZE || 1),
      timeoutMs: Number(process.env.OMEGA_LEDGER_MONITOR_TIMEOUT_MS || 60_000),
      pollMs: Number(process.env.OMEGA_LEDGER_MONITOR_POLL_MS || 1000),
      stopGraceMs: Number(process.env.OMEGA_LEDGER_MONITOR_STOP_GRACE_MS || 15_000),
    });
    console.log(JSON.stringify(summary));
    process.exitCode = summary.ok ? 0 : (summary.reason === "timeout" ? 124 : 1);
  }
}
