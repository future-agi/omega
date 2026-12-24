/**
 * file-mutation-queue.ts — serialize read-modify-write on ONE file so two concurrent edits cannot
 * silently lose one of them.
 *
 * `edit_file` is read → match → write. We dispatch parallel tool calls, so two edits to the same
 * file interleave as read(A) read(B) write(A) write(B): B's write is computed from a snapshot that
 * predates A, so A vanishes — and BOTH calls report success. That is the worst failure shape a tool
 * can have: data loss reported as a win.
 *
 * The fix is a per-key promise chain. Different files stay fully parallel; the same file queues.
 * The key is the sandbox's canonical path when it can produce one, so two spellings of one file
 * (`./a.txt`, `a.txt`, a symlink, a hard link) share a lock instead of racing.
 *
 * Two processes race the same way: two chats open in one folder. So a file with a canonical path is also locked for
 * this user's other processes, by a small file under /tmp that goes when the edit is done. Not under the Omega home: two
 * chats may use two homes. Where that file cannot be written the edit goes on under the in-process queue alone.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { withFileLock } from "./file-lock.js";
import type { Sandbox } from "./types.js";

/**
 * Live chains, keyed by canonical path. An entry is deleted as soon as its chain drains, so this
 * map tracks IN-FLIGHT mutations only and cannot grow without bound over a long session.
 */
const chains = new Map<string, Promise<unknown>>();

/** Canonical identity for a path, best-effort: a sandbox that cannot canonicalize still gets a key. */
export async function fileMutationKey(sandbox: Sandbox, filePath: string): Promise<string> {
  if (typeof sandbox.realPath === "function") {
    // A path that does not exist yet (a create) cannot be canonicalized, but on this machine the nearest folder that
    // exists can. So the key is the same before and after somebody makes the missing folders.
    const missing: string[] = [];
    for (let at = filePath; ; at = path.dirname(at)) {
      try {
        return `real:${path.join(await sandbox.realPath(at), ...missing)}`;
      } catch {
        // Otherwise fall through to the textual key, which is still stable for the duration of the mutation.
        if (sandbox.mode !== "local" || path.dirname(at) === at) break;
        missing.unshift(path.basename(at));
      }
    }
  }
  const normalized = filePath.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/^\.\//u, "");
  return `path:${sandbox.mode}:${normalized}`;
}

/**
 * Run `mutate` with exclusive access to `key`. Rejections propagate to the caller but never break
 * the chain for whoever is queued behind them. Aborting `signal` ends a wait for another process: the call rejects with
 * the signal's reason and `mutate` never runs. It does not interrupt `mutate` once it runs.
 */
export async function withFileMutationLock<T>(key: string, mutate: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const locked = () => withProcessLock(key, mutate, signal);
  const settled = previous.then(locked, locked);
  // Park a never-rejecting tail so the next waiter is not poisoned by this mutation's failure.
  const tail = settled.then(
    () => undefined,
    () => undefined
  );
  chains.set(key, tail);
  try {
    return await settled;
  } finally {
    if (chains.get(key) === tail) chains.delete(key);
  }
}

/** How long an edit waits for another process's edit of the same file. A lock whose process is gone is taken at once. */
const PROCESS_LOCK_WAIT_MS = 40_000;
/**
 * Much longer than an edit takes (its formatter may run for a minute), so the lock of a running edit is not taken over
 * unless that edit stands still this long, as in a process paused with Ctrl-Z. A lock whose process is gone while
 * another program has its process id also has to get this old.
 */
const PROCESS_LOCK_STALE_MS = 10 * 60_000;

async function withProcessLock<T>(key: string, mutate: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const lockPath = key.startsWith("real:") ? processLockPath(key) : undefined;
  if (lockPath === undefined) return mutate();
  let running: Promise<T> | undefined;
  try {
    await withFileLock(lockPath, async () => {
      running = mutate();
      await running.catch(() => undefined);
    }, { timeoutMs: PROCESS_LOCK_WAIT_MS, staleMs: PROCESS_LOCK_STALE_MS, ...(signal === undefined ? {} : { signal }) });
  } catch (error) {
    if (running === undefined && signal?.aborted === true) throw error;
    if (running === undefined && error instanceof Error && error.message.startsWith("Timed out")) {
      throw new Error("Nothing was written: another Omega process is still changing this file. Read it again and retry.");
    }
  }
  return running ?? mutate();
}

/** The lock file for `key` in a folder only this user can write, or undefined when there is no such folder. */
function processLockPath(key: string): string | undefined {
  // Not TMPDIR on POSIX: two terminals can have two of them, and then they would not share a lock.
  const uid = process.getuid?.();
  const folder = path.join(uid === undefined ? tmpdir() : "/tmp", `omega-edit-locks${uid === undefined ? "" : `-${uid}`}`);
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const info = lstatSync(folder);
    if (!info.isDirectory() || (uid !== undefined && (info.uid !== uid || (info.mode & 0o022) !== 0))) return undefined;
    return path.join(folder, `${createHash("sha256").update(key).digest("hex")}.lock`);
  } catch {
    return undefined;
  }
}

/** Convenience: resolve the key and take the lock in one step. */
export async function withSandboxFileLock<T>(
  sandbox: Sandbox,
  filePath: string,
  mutate: () => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  return withFileMutationLock(await fileMutationKey(sandbox, filePath), mutate, signal);
}

/** Test-only: how many files currently have an in-flight mutation chain. */
export function inFlightFileMutationCount(): number {
  return chains.size;
}
