// task-attempt-store — durable per-task rotation state that survives process kills.
//
// WHY: rotation attempt counters and cooldowns were per-process in-memory Maps
// (omega-org.mjs attemptsByTask / rotationCooldownUntilByKey). Every worker kill or
// hot-restart wiped them, the deterministic queue re-picked the same head task, and
// the fleet livelocked (2026-07-02: one swe task activated 9x, oracle reached 0x).
//
// State is scoped to the fleet run marker: a full `fleet start` (new marker) resets
// the store; hot-restarts and respawns (same marker) share it. The store also keeps
// a monotonic rotation-pass counter so cooldown boundaries remain meaningful after
// a process-local pass counter resets. Per-task counters are:
// - attempts: oracle verdicts seen (pass/fail — the policy's max-attempts basis)
// - skips:    infra-skip verdicts (with lastSkipAt for time backoff)
// - activationsSinceVerdict: task-cell starts that never reached a verdict; a task
//   that keeps getting killed mid-flight is deprioritized instead of camping the head.
//
// Writes are atomic (tmp + rename). One benchmark worker owns the file today; a lost
// increment under future concurrent writers degrades to the old behavior, never worse.

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const TASK_ATTEMPT_STORE_PROTOCOL = "omega-task-attempt-store/v0";

const SKIP_BACKOFF_BASE_MS = 10 * 60 * 1000;      // first skip: 10 min
const SKIP_BACKOFF_MAX_MS = 4 * 60 * 60 * 1000;   // capped at 4 h
const CRASH_LOOP_ACTIVATIONS = 3;                  // activations w/o verdict before deprioritize
const CRASH_LOOP_DEFER_MS = 60 * 60 * 1000;        // crash-loop deferral EXPIRES (2026-07-03 review fix: it was permanent — deferral blocked the only reset path, recordVerdict, so 3 orderly wall exits blacklisted a task for the whole run)

function emptyState(runMarker) {
  return { protocol: TASK_ATTEMPT_STORE_PROTOCOL, runMarker: String(runMarker || ""), passCounter: 0, tasks: {} };
}

export function openTaskAttemptStore({ file, runMarker = "", env = process.env } = {}) {
  if (!file) throw new Error("task-attempt-store: file is required");
  let state = emptyState(runMarker);
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && parsed.tasks && String(parsed.runMarker || "") === String(runMarker || "")) state = parsed;
    }
  } catch { /* corrupt store: start fresh (never block the loop) */ }
  state.passCounter = Math.max(0, Math.floor(Number(state.passCounter) || 0));

  const dir = path.dirname(file);
  const persist = () => {
    try {
      mkdirSync(dir, { recursive: true });
      const tmp = file + ".tmp-" + process.pid;
      writeFileSync(tmp, JSON.stringify(state));
      renameSync(tmp, file);
    } catch { /* durability is best-effort; in-memory state still serves this process */ }
  };

  const entry = (key) => (state.tasks[key] ||= { attempts: 0, skips: 0, activationsSinceVerdict: 0, cooldownUntilPass: 0, lastSkipAt: 0, updatedAt: 0 });

  // NaN-proof + '0'-means-disable (2026-07-03 review fix): `|| default` turned '0' into the
  // MOST aggressive setting (clamped to 1) and a typo'd value into NaN (guard silently dead).
  const crashLoopThreshold = (() => {
    const raw = env.OMEGA_ORG_CRASH_LOOP_ACTIVATIONS;
    if (raw == null || raw === "") return CRASH_LOOP_ACTIVATIONS;
    const n = Math.floor(Number(raw));
    if (!Number.isFinite(n)) return CRASH_LOOP_ACTIVATIONS;
    return n <= 0 ? Infinity : n;   // 0 = disable the crash-loop guard entirely
  })();

  return {
    protocol: TASK_ATTEMPT_STORE_PROTOCOL,
    file,
    runMarker: state.runMarker,

    attempts(key) { return (state.tasks[key] && state.tasks[key].attempts) || 0; },
    skips(key) { return (state.tasks[key] && state.tasks[key].skips) || 0; },

    /** Advance and persist the lane's monotonic rotation-pass number. */
    recordPass() {
      state.passCounter += 1;
      persist();
      return state.passCounter;
    },
    passCounter() { return state.passCounter; },

    /** Task cell is starting. Returns activations-without-verdict INCLUDING this one. */
    recordActivation(key, now = Date.now()) {
      const e = entry(key);
      e.activationsSinceVerdict += 1;
      e.updatedAt = now;
      persist();
      return e.activationsSinceVerdict;
    },

    /** Oracle verdict reached. Returns updated {attempts, skips}. */
    recordVerdict(key, { skipped = false, now = Date.now() } = {}) {
      const e = entry(key);
      e.activationsSinceVerdict = 0;
      if (skipped) { e.skips += 1; e.lastSkipAt = now; }
      else e.attempts += 1;
      e.updatedAt = now;
      persist();
      return { attempts: e.attempts, skips: e.skips };
    },

    /**
     * Should selection defer this task right now?
     * - crash-loop: >= threshold activations that never produced a verdict
     * - skip-backoff: exponential time backoff after infra skips (survives passNum resets)
     */
    deferral(key, now = Date.now()) {
      const e = state.tasks[key];
      if (!e) return { defer: false, reason: "" };
      // Crash-loop deferral DECAYS: defer for CRASH_LOOP_DEFER_MS after the last activation,
      // then allow one retry (which refreshes updatedAt if it dies again → next window).
      // Without expiry the deferral was permanent: it blocked activation, and activation-
      // reaching-a-verdict is the only reset.
      const deferMs = Math.max(60000, Math.floor(Number(env.OMEGA_ORG_CRASH_LOOP_DEFER_MS)) || CRASH_LOOP_DEFER_MS);
      if (e.activationsSinceVerdict >= crashLoopThreshold && now - (e.updatedAt || 0) < deferMs) {
        return { defer: true, reason: "crash-loop (" + e.activationsSinceVerdict + " activation(s) without a verdict; retry in " + Math.ceil((deferMs - (now - (e.updatedAt || 0))) / 60000) + "m)" };
      }
      if (e.skips > 0 && e.lastSkipAt) {
        const backoffMs = Math.min(SKIP_BACKOFF_MAX_MS, SKIP_BACKOFF_BASE_MS * Math.pow(2, e.skips - 1));
        const remainMs = e.lastSkipAt + backoffMs - now;
        if (remainMs > 0) return { defer: true, reason: "skip-backoff " + Math.ceil(remainMs / 60000) + "m left (" + e.skips + " infra skip(s))" };
      }
      return { defer: false, reason: "" };
    },

    setCooldownUntilPass(key, untilPass, now = Date.now()) {
      const e = entry(key);
      e.cooldownUntilPass = Math.max(0, Number(untilPass) || 0);
      e.updatedAt = now;
      persist();
    },
    cooldownUntilPass(key) { return (state.tasks[key] && state.tasks[key].cooldownUntilPass) || 0; },

    snapshot() { return JSON.parse(JSON.stringify(state)); },
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1] && process.argv.includes("--selftest")) {
  (async () => {
    const os = await import("node:os");
    const fs = await import("node:fs");
    let pass = 0, fail = 0;
    const ok = (name, cond) => { if (cond) pass++; else { fail++; console.error("[task-attempt-store-selftest] FAIL " + name); } };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tas-"));
    const file = path.join(dir, "task-attempts.json");
    const marker = "2026-07-03T00:00:00.000Z";
    let s = openTaskAttemptStore({ file, runMarker: marker, env: {} });
    ok("fresh store empty", s.attempts("tb2:a") === 0 && s.skips("tb2:a") === 0);
    ok("fresh pass counter starts at zero", s.passCounter() === 0 && s.recordPass() === 1);
    s.recordActivation("tb2:a"); s.recordActivation("tb2:a");
    ok("2 activations no defer yet", s.deferral("tb2:a").defer === false);
    s.recordActivation("tb2:a");
    ok("3rd activation w/o verdict defers (crash-loop)", s.deferral("tb2:a").defer === true);
    ok("crash-loop deferral EXPIRES after the defer window (not permanent)", s.deferral("tb2:a", Date.now() + 61 * 60 * 1000).defer === false);
    const sOff = openTaskAttemptStore({ file: path.join(dir, "off.json"), runMarker: marker, env: { OMEGA_ORG_CRASH_LOOP_ACTIVATIONS: "0" } });
    sOff.recordActivation("x:y"); sOff.recordActivation("x:y"); sOff.recordActivation("x:y"); sOff.recordActivation("x:y");
    ok("threshold '0' disables the crash-loop guard (not most-aggressive)", sOff.deferral("x:y").defer === false);
    s.recordVerdict("tb2:a", { skipped: false });
    ok("verdict resets crash-loop + counts attempt", s.deferral("tb2:a").defer === false && s.attempts("tb2:a") === 1);
    const t0 = Date.now();
    s.recordVerdict("tb2:a", { skipped: true, now: t0 });
    ok("skip counted", s.skips("tb2:a") === 1);
    ok("skip-backoff defers immediately after skip", s.deferral("tb2:a", t0 + 60000).defer === true);
    ok("skip-backoff expires (10min for 1 skip)", s.deferral("tb2:a", t0 + 11 * 60 * 1000).defer === false);
    s.recordVerdict("tb2:a", { skipped: true, now: t0 });
    ok("2 skips → 20min backoff still deferring at 15min", s.deferral("tb2:a", t0 + 15 * 60 * 1000).defer === true);
    // durability across "restart" with same marker
    const s2 = openTaskAttemptStore({ file, runMarker: marker, env: {} });
    ok("reopen same marker keeps counts", s2.attempts("tb2:a") === 1 && s2.skips("tb2:a") === 2);
    ok("reopen same marker keeps monotonic pass counter", s2.passCounter() === 1 && s2.recordPass() === 2);
    s2.setCooldownUntilPass("tb2:a", 5);
    const s2Cooldown = openTaskAttemptStore({ file, runMarker: marker, env: {} });
    ok("reopen same marker keeps cooldown boundary", s2Cooldown.cooldownUntilPass("tb2:a") === 5);
    // full fleet start with a NEW marker resets
    const s3 = openTaskAttemptStore({ file, runMarker: "2026-07-04T00:00:00.000Z", env: {} });
    ok("new run marker resets", s3.attempts("tb2:a") === 0 && s3.skips("tb2:a") === 0 && s3.passCounter() === 0 && s3.cooldownUntilPass("tb2:a") === 0);
    console.log("[task-attempt-store-selftest] " + pass + " pass / " + fail + " fail");
    process.exitCode = fail === 0 ? 0 : 1;
  })();
}
