/**
 * A cross-process mutex for the host resources a concurrent shard shares.
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────
 *
 * Running tasks side by side (see `batch-lane-pool.mjs`) is safe for everything
 * the harness names per task — captures, private dirs, workspaces, container
 * leases, memory and session stores all carry a uuid. It is NOT safe for two
 * things that are global to the MACHINE and that the runner cannot rename:
 *
 *   1. THE SYSTEM CLIPBOARD. `run-task.mjs` delivers a long prompt by
 *      `pbcopy(prompt)` and then sending Ctrl-V into the PTY; the TUI reads the
 *      clipboard when it processes that byte. Two runners interleaving there
 *      means task A's TUI pastes task B's prompt — and `restoreClipboard`
 *      compounds it, because B saves A's prompt as the "prior" clipboard to put
 *      back. That is not a slower benchmark, it is a benchmark that grades the
 *      wrong question, which is the one outcome a campaign must never produce.
 *
 *   2. `~/.omega/directory-trust/decisions.json`. `--trust-directory trusted` is
 *      how the harness answers the first-run trust ceremony for the workspace it
 *      just created. Recording it is a read-modify-write of one machine-global
 *      HMAC-chained log (721 KB / 1 409 entries on this host today). The write
 *      itself is atomic, so the chain never corrupts — but two children that
 *      read the same tail both append to it and the last rename wins, silently
 *      dropping the other's entry. The task whose entry vanished then sits at
 *      the trust overlay until it times out and reports `prompt-never-echoed`:
 *      a model-shaped failure with a scheduling cause. Exactly the
 *      misattribution the campaign exists to detect.
 *
 * ── WHY A LOCK AND NOT ISOLATION ────────────────────────────────────────────
 *
 * Both could be dodged instead of serialized — `TUI_SIM_PASTE_MODE=type` skips
 * the clipboard, and a per-task `OMEGA_HOME` would give each task its own trust
 * log. Both change what the benchmark measures: the paste path is part of the
 * TUI behaviour under test, and a fresh `OMEGA_HOME` changes which credentials
 * and prior state the agent starts from. A lock leaves the measured path
 * identical to the serial one and pays for it in wall-clock, which is the trade
 * this whole exercise is allowed to make. The held windows are seconds
 * (clipboard) and one startup (trust), against tasks that run ten minutes.
 *
 * ── CRASH SAFETY ────────────────────────────────────────────────────────────
 *
 * A benchmark runner is killed routinely — the outer `spawnSync` timeout SIGKILLs
 * it, and the supervisor has taken exit 137 from the OOM killer. A lock that a
 * dead holder keeps forever would wedge every later task, so a holder is only
 * believed while its pid is alive AND its claim is younger than a deadline.
 * Both conditions are checked, because a pid can be recycled and a live holder
 * can hang.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

/** Lock names. Not free-form: a typo would silently create a second, useless mutex. */
export const CLIPBOARD_LOCK = "clipboard";
export const OMEGA_HOME_LOCK = "omega-home";
const LOCK_NAMES = new Set([CLIPBOARD_LOCK, OMEGA_HOME_LOCK]);

/**
 * How long a holder is believed even while its process is alive.
 *
 * A fallback only. The right deadline is the bound on the window the lock
 * covers, and the caller is what knows it: `run-task.mjs` and `run-convo.mjs`
 * pass `startupOverheadBudgetMs(policy, receiptWait)` for the home lock, which
 * is the same policy that bounds their startup handshake. A number invented
 * here would be a second opinion about how long a startup may take.
 *
 * Both directions of getting it wrong are real: too short hands the lock to a
 * second holder while the first is still using it, reintroducing the exact race;
 * too long stalls a waiter past its own task budget behind a corpse. The
 * clipboard value is bounded by that lock's real window — one paste and its
 * echo wait, whose long-paste budget is 8 s — with headroom for a loaded host.
 */
export const LOCK_DEADLINE_MS = Object.freeze({
  [CLIPBOARD_LOCK]: 120_000,
  [OMEGA_HOME_LOCK]: 180_000,
});

/** Poll interval while waiting. Short: these are held for seconds, not minutes. */
const POLL_MS = 50;

/**
 * The lock directory.
 *
 * In the system temp dir, NOT the run dir: the clipboard and `~/.omega` are
 * properties of the machine, so two campaigns with different run directories
 * must contend on the same lock or the mutex protects nothing. Overridable for
 * tests, which must not touch a real machine-wide path.
 */
export function lockPath(name, env = process.env) {
  if (!LOCK_NAMES.has(name)) throw new TypeError(`unknown host lock: ${name}`);
  const root = String(env.TUI_SIM_HOST_LOCK_DIR ?? "").trim();
  return resolve(root.length > 0 ? root : tmpdir(), `omega-tui-sim-${name}.lock`);
}

/** Is a recorded holder still worth waiting for? Pure. */
export function holderIsLive(holder, { now = Date.now(), deadlineMs, isAlive } = {}) {
  const claimedAt = Number(holder?.claimedAt);
  if (!Number.isFinite(claimedAt)) return false;
  if (now - claimedAt >= Number(deadlineMs)) return false;
  const pid = Number(holder?.pid);
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  return isAlive(pid) === true;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the pid exists and belongs to someone else — still alive.
    return error?.code === "EPERM";
  }
}

function readHolder(directory) {
  try {
    return JSON.parse(readFileSync(resolve(directory, "holder.json"), "utf8"));
  } catch {
    return undefined;
  }
}

const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

/**
 * Take `name`, run `body`, release it — even if `body` throws.
 *
 * `mkdirSync` is the claim: it is a single atomic syscall that fails with
 * EEXIST when the directory exists, so two processes cannot both believe they
 * won. Everything else here is only about not being wedged by a holder that
 * died holding it.
 *
 * Waiting has a ceiling. When it is reached the body runs ANYWAY, unlocked,
 * with `contended: true` reported to the caller. Refusing to run would convert
 * a lock problem into a task failure and put a scheduling artifact into the
 * campaign's numbers; running unlocked restores exactly the pre-concurrency
 * risk, which is the risk the serial campaign already accepts.
 */
export async function acquireHostLock(name, options = {}) {
  const env = options.env ?? process.env;
  const directory = options.path ?? lockPath(name, env);
  const deadlineMs = Number(options.deadlineMs ?? LOCK_DEADLINE_MS[name]);
  const waitCeilingMs = Number(options.waitCeilingMs ?? deadlineMs * 2);
  const isAlive = options.isAlive ?? pidAlive;
  const now = options.now ?? Date.now;
  const wait = options.wait ?? sleep;

  const startedAt = now();
  let held = false;
  let contended = false;
  for (;;) {
    try {
      mkdirSync(directory);
      writeFileSync(
        resolve(directory, "holder.json"),
        `${JSON.stringify({ pid: process.pid, name, claimedAt: now() })}\n`,
      );
      held = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") {
        // The lock's own machinery failed (unwritable lock root, full disk).
        // Fail OPEN, for the same reason the wait ceiling does: a benchmark task
        // must not be lost to a mutex. The caller sees `contended` and can say so.
        contended = true;
        break;
      }
    }
    if (!holderIsLive(readHolder(directory), { now: now(), deadlineMs, isAlive })) {
      // The holder is gone or has overstayed. Break the claim and re-race for
      // it; another waiter may win, which is fine — only the winner proceeds.
      rmSync(directory, { recursive: true, force: true });
      continue;
    }
    if (now() - startedAt >= waitCeilingMs) {
      contended = true;
      break;
    }
    await wait(POLL_MS);
  }

  let released = false;
  return {
    held,
    contended,
    waitedMs: now() - startedAt,
    release() {
      if (released) return;
      released = true;
      if (held) rmSync(directory, { recursive: true, force: true });
    },
  };
}

/**
 * Scoped form: take `name`, run `body`, release it even if `body` throws.
 *
 * Preferred wherever the critical section is one expression. `acquireHostLock`
 * exists for the one place it cannot be — a runner holds the home lock from
 * `pty.spawn` until the startup handshake returns, and those two points are
 * separated by the module's top-level declarations.
 */
export async function withHostLock(name, body, options = {}) {
  const lock = await acquireHostLock(name, options);
  try {
    return { value: await body(), held: lock.held, contended: lock.contended };
  } finally {
    lock.release();
  }
}
