// Cross-process synchronous file lock with owner verification and fail-closed timeout.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

export const SYNC_FILE_LOCK_PROTOCOL = "omega-sync-file-lock/v1";
const WAIT = new Int32Array(new SharedArrayBuffer(4));

function readOwner(lockDir) {
  try {
    const owner = JSON.parse(readFileSync(resolve(lockDir, "owner.json"), "utf8"));
    return owner && typeof owner === "object" ? owner : null;
  } catch {
    return null;
  }
}

function processAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error && error.code === "EPERM";
  }
}

function staleLockMayBeRemoved(lockDir, staleMs, now) {
  try {
    const ageMs = now - statSync(lockDir).mtimeMs;
    if (ageMs <= staleMs) return false;
    const owner = readOwner(lockDir);
    return !owner || !processAlive(owner.pid);
  } catch {
    return false;
  }
}

export function withSyncFileLock(lockDir, fn, {
  timeoutMs = 120000,
  staleMs = 600000,
  pollMs = 25,
  now = Date.now,
} = {}) {
  if (!lockDir || typeof fn !== "function") throw new TypeError("lockDir and fn are required");
  mkdirSync(dirname(lockDir), { recursive: true });
  const startedAt = now();
  const token = process.pid + "-" + startedAt + "-" + Math.random().toString(36).slice(2);
  const recoveryDir = lockDir + ".recovery";
  let acquired = false;

  while (!acquired) {
    if (existsSync(recoveryDir)) {
      if (now() - startedAt >= timeoutMs) throw new Error("timed out acquiring file lock: " + lockDir);
      Atomics.wait(WAIT, 0, 0, Math.max(1, Math.min(1000, Number(pollMs) || 25)));
      continue;
    }
    try {
      mkdirSync(lockDir);
      try {
        writeFileSync(resolve(lockDir, "owner.json"), JSON.stringify({
          protocol: SYNC_FILE_LOCK_PROTOCOL,
          pid: process.pid,
          token,
          acquiredAt: new Date(now()).toISOString(),
        }));
      } catch (error) {
        try { rmSync(lockDir, { recursive: true, force: true }); } catch {}
        throw error;
      }
      acquired = true;
    } catch (error) {
      if (error && error.code !== "EEXIST") throw error;
      const current = now();
      if (staleLockMayBeRemoved(lockDir, staleMs, current)) {
        let recoveryOwned = false;
        try { mkdirSync(recoveryDir); recoveryOwned = true; } catch {}
        if (recoveryOwned) {
          try {
            if (staleLockMayBeRemoved(lockDir, staleMs, now())) rmSync(lockDir, { recursive: true, force: true });
          } finally {
            try { rmSync(recoveryDir, { recursive: true, force: true }); } catch {}
          }
        }
        continue;
      }
      if (current - startedAt >= timeoutMs) {
        throw new Error("timed out acquiring file lock: " + lockDir);
      }
      Atomics.wait(WAIT, 0, 0, Math.max(1, Math.min(1000, Number(pollMs) || 25)));
    }
  }

  try {
    return fn();
  } finally {
    const owner = readOwner(lockDir);
    if (owner && owner.token === token) {
      try { rmSync(lockDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function optionValue(name) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : "";
}

function runIncrementWorker() {
  const stateFile = optionValue("--state");
  const lockDir = optionValue("--lock");
  const iterations = Math.max(1, Number(optionValue("--iterations") || 1) | 0);
  for (let i = 0; i < iterations; i++) {
    withSyncFileLock(lockDir, () => {
      const current = Number(readFileSync(stateFile, "utf8")) || 0;
      writeFileSync(stateFile, String(current + 1));
    });
  }
}

function spawnIncrementWorker(stateFile, lockDir, iterations) {
  return new Promise((resolveWorker, rejectWorker) => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--lock-worker", "--state", stateFile, "--lock", lockDir, "--iterations", String(iterations)], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", rejectWorker);
    child.once("exit", (code) => code === 0 ? resolveWorker() : rejectWorker(new Error("lock worker exited " + code + ": " + stderr.slice(-500))));
  });
}

async function runSelftest() {
  let pass = 0;
  let fail = 0;
  const ok = (name, condition) => {
    if (condition) pass++;
    else { fail++; console.error("[sync-file-lock-selftest] FAIL " + name); }
  };
  const root = mkdtempSync(resolve(tmpdir(), "omega-sync-lock-test-"));
  try {
    const lock = resolve(root, "state.lock");
    const value = withSyncFileLock(lock, () => ({ held: existsSync(lock) }));
    ok("lock exists while callback runs", value.held === true);
    ok("owned lock is released", !existsSync(lock));

    mkdirSync(lock);
    writeFileSync(resolve(lock, "owner.json"), JSON.stringify({ pid: 99999999, token: "dead" }));
    const old = new Date(Date.now() - 10000);
    utimesSync(lock, old, old);
    const recovered = withSyncFileLock(lock, () => "recovered", { staleMs: 1, timeoutMs: 100 });
    ok("dead stale owner can be recovered", recovered === "recovered" && !existsSync(lock));

    mkdirSync(lock);
    writeFileSync(resolve(lock, "owner.json"), JSON.stringify({ pid: process.pid, token: "live" }));
    let timedOut = false;
    try { withSyncFileLock(lock, () => null, { timeoutMs: 20, staleMs: 1, pollMs: 5 }); }
    catch { timedOut = true; }
    ok("live owner is never stolen", timedOut && readOwner(lock)?.token === "live");
    rmSync(lock, { recursive: true, force: true });

    const stateFile = resolve(root, "counter.txt");
    writeFileSync(stateFile, "0");
    const workers = 6;
    const iterations = 30;
    await Promise.all(Array.from({ length: workers }, () => spawnIncrementWorker(stateFile, lock, iterations)));
    ok("concurrent processes preserve every update", Number(readFileSync(stateFile, "utf8")) === workers * iterations);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  console.log("[sync-file-lock-selftest] " + pass + " pass / " + fail + " fail");
  return fail === 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--lock-worker")) {
  try { runIncrementWorker(); } catch (error) { console.error(String(error && error.stack || error)); process.exitCode = 1; }
} else if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  runSelftest().then((ok) => { process.exitCode = ok ? 0 : 1; }).catch((error) => { console.error("[sync-file-lock-selftest] FATAL " + String(error && error.stack || error)); process.exitCode = 1; });
}
