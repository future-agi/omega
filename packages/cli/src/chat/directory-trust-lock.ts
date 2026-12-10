import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs";
import { hostname } from "node:os";

/**
 * F29 — an exclusive, cross-process lock for a read-modify-write of one small file.
 *
 * One concern: serialize writers of a machine-global file that several `omega` processes append to
 * at once (the directory-trust log). Readers never take it — every writer replaces the file with one
 * atomic rename, so a reader sees the old file or the new one, never half of either.
 *
 * Mechanism: the lock is a sibling file created with O_CREAT|O_EXCL (`"wx"`), which the kernel lets
 * exactly one process win. The winner writes who it is (pid, host, a random token) into it and
 * unlinks it when done. Everyone else backs off and retries within a bounded budget, then throws
 * `FileLockTimeoutError` — the caller decides what an unwritten record means; this never waits forever.
 *
 * Stale locks (a holder killed between create and unlink) are recovered, not waited out: a lock whose
 * pid is dead on this host, or that is older than `staleMs`, is broken. Breakers are themselves
 * serialized by a second O_EXCL file (`<lock>.break`), and a breaker removes the lock only if it is
 * still byte-for-byte the one it judged stale. The lock file changes only when its holder releases
 * it or a breaker removes it; with the holder dead and one breaker at a time, the one it judged is
 * the one it removes — two processes that both saw the same stale lock can never have one of them
 * delete the lock the other just won. (A holder judged stale by AGE may still be alive and wedged;
 * breaking it is the point of a stale timeout, and its late rename is still atomic.) The hold is
 * milliseconds (parse, one HMAC per entry, one rename), so a lock older than a few seconds belongs
 * to a process that is gone or wedged.
 *
 * The wait is synchronous (`Atomics.wait`): the store API is synchronous by contract and is called
 * during TUI startup, before any event loop work matters.
 */

/** Default total time to wait for a live holder before giving up. */
export const FILE_LOCK_TIMEOUT_MS = 5_000;
/** A lock older than this is abandoned (its holder died or wedged). Below the timeout on purpose, so
 *  a stale lock is always recovered inside one wait budget instead of failing it. */
export const FILE_LOCK_STALE_MS = 4_000;
/** A lock file with no readable owner record is a holder that died between create and write. */
const UNREADABLE_LOCK_STALE_MS = 1_000;
/** A `.break` file lives for microseconds; one older than this belongs to a breaker that died. */
const BREAKER_STALE_MS = 1_000;
const BACKOFF_START_MS = 2;
const BACKOFF_CAP_MS = 50;

export interface FileLockOptions {
  /** Total time to wait for a live holder (default {@link FILE_LOCK_TIMEOUT_MS}). */
  readonly timeoutMs?: number;
  /** Age after which a lock is treated as abandoned (default {@link FILE_LOCK_STALE_MS}). */
  readonly staleMs?: number;
}

/** A live holder kept the lock for the whole wait budget. */
export class FileLockTimeoutError extends Error {
  readonly code = "ELOCKED";
  constructor(readonly lockFile: string, readonly waitedMs: number) {
    super(`another process held ${lockFile} for ${waitedMs} ms`);
    this.name = "FileLockTimeoutError";
  }
}

interface LockOwner {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
}

interface ObservedLock {
  readonly raw: string;
  readonly owner?: LockOwner;
  readonly mtimeMs: number;
}

const waitCell = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(waitCell, 0, 0, ms);
}

function parseOwner(raw: string): LockOwner | undefined {
  try {
    const value = JSON.parse(raw) as Partial<LockOwner> | null;
    if (value !== null && typeof value === "object" && Number.isInteger(value.pid) && typeof value.host === "string" && typeof value.token === "string") {
      return { pid: value.pid as number, host: value.host, token: value.token };
    }
  } catch {
    // an empty or half-written record: judged by age alone
  }
  return undefined;
}

/** The current lock, or undefined when it vanished between our create attempt and this read. */
function observeLock(lockFile: string): ObservedLock | undefined {
  try {
    const mtimeMs = statSync(lockFile).mtimeMs;
    const raw = readFileSync(lockFile, "utf8");
    const owner = parseOwner(raw);
    return { raw, mtimeMs, ...(owner !== undefined ? { owner } : {}) };
  } catch {
    return undefined;
  }
}

function pathExists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function pidIsAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // exists, owned by someone else
  }
}

function isStale(lock: ObservedLock, staleMs: number): boolean {
  const age = Date.now() - lock.mtimeMs;
  if (lock.owner === undefined) return age > Math.min(staleMs, UNREADABLE_LOCK_STALE_MS);
  if (lock.owner.host === hostname() && !pidIsAlive(lock.owner.pid)) return true;
  return age > staleMs;
}

/**
 * Remove the stale lock `judged`, one breaker at a time (see the module note). True when this call
 * removed it; false when another breaker is at work (or died at it — recovered by age) or the lock
 * is no longer the one judged, in which case the caller just retries.
 */
function breakStaleLock(lockFile: string, judged: ObservedLock): boolean {
  const breaker = `${lockFile}.break`;
  try {
    if (!tryCreateLock(breaker, `${process.pid}\n`)) {
      if (Date.now() - statSync(breaker).mtimeMs > BREAKER_STALE_MS) unlinkSync(breaker);
      return false;
    }
  } catch {
    return false; // vanished under us, or not creatable: the next create attempt reports the real error
  }
  try {
    const current = observeLock(lockFile);
    if (current === undefined || current.raw !== judged.raw || current.mtimeMs !== judged.mtimeMs) return false;
    unlinkSync(lockFile);
    return true;
  } catch {
    return false;
  } finally {
    try { unlinkSync(breaker); } catch { /* best-effort: a leftover breaker goes stale in 1 s */ }
  }
}

/** Create the lock exclusively; false when another process holds it. Other errors (EACCES, ENOENT,
 *  ENOSPC…) are not contention and are thrown at once — waiting would not make them succeed. */
function tryCreateLock(lockFile: string, record: string): boolean {
  let fd: number;
  try {
    fd = openSync(lockFile, "wx", 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    writeSync(fd, record);
  } catch (error) {
    closeSync(fd);
    try { unlinkSync(lockFile); } catch { /* best-effort: an unreadable lock goes stale in 1 s */ }
    throw error;
  }
  closeSync(fd);
  return true;
}

function releaseLock(lockFile: string, token: string): void {
  try {
    if (parseOwner(readFileSync(lockFile, "utf8"))?.token === token) unlinkSync(lockFile);
  } catch {
    // already gone (broken as stale after a very long hold); nothing of ours to remove
  }
}

/**
 * Run `fn` while holding the exclusive lock `lockFile` (its directory must exist). Throws
 * `FileLockTimeoutError` when a live holder keeps it past `timeoutMs`, and any non-contention error
 * from creating the lock as-is. The lock is released even when `fn` throws.
 */
export function withFileLock<T>(lockFile: string, fn: () => T, options: FileLockOptions = {}): T {
  const timeoutMs = options.timeoutMs ?? FILE_LOCK_TIMEOUT_MS;
  const staleMs = options.staleMs ?? FILE_LOCK_STALE_MS;
  const token = randomBytes(12).toString("hex");
  const record = `${JSON.stringify({ pid: process.pid, host: hostname(), token, at: new Date().toISOString() })}\n`;
  const startedAt = Date.now();
  let backoff = BACKOFF_START_MS;
  while (!tryCreateLock(lockFile, record)) {
    const waited = Date.now() - startedAt;
    if (waited >= timeoutMs) throw new FileLockTimeoutError(lockFile, waited);
    const held = observeLock(lockFile);
    if (held === undefined) {
      // Released between the create and the read: retry at once. A lock path that is still there but
      // cannot be read (a directory, another user's file) will not go away by itself — back off below.
      if (!pathExists(lockFile)) continue;
    } else if (isStale(held, staleMs) && breakStaleLock(lockFile, held)) {
      continue;
    }
    sleepSync(backoff + Math.floor(Math.random() * backoff));
    backoff = Math.min(backoff * 2, BACKOFF_CAP_MS);
  }
  try {
    return fn();
  } finally {
    releaseLock(lockFile, token);
  }
}
