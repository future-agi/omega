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
 */
import type { Sandbox } from "./types.js";

/**
 * Live chains, keyed by canonical path. An entry is deleted as soon as its chain drains, so this
 * map tracks IN-FLIGHT mutations only and cannot grow without bound over a long session.
 */
const chains = new Map<string, Promise<unknown>>();

/** Canonical identity for a path, best-effort: a sandbox that cannot canonicalize still gets a key. */
export async function fileMutationKey(sandbox: Sandbox, filePath: string): Promise<string> {
  if (typeof sandbox.realPath === "function") {
    try {
      return `real:${await sandbox.realPath(filePath)}`;
    } catch {
      // A path that does not exist yet (a create) cannot be canonicalized; fall through to the
      // textual key, which is still stable for the duration of the mutation.
    }
  }
  const normalized = filePath.replace(/\\/gu, "/").replace(/\/{2,}/gu, "/").replace(/^\.\//u, "");
  return `path:${sandbox.mode}:${normalized}`;
}

/**
 * Run `mutate` with exclusive access to `key`. Rejections propagate to the caller but never break
 * the chain for whoever is queued behind them.
 */
export async function withFileMutationLock<T>(key: string, mutate: () => Promise<T>): Promise<T> {
  const previous = chains.get(key) ?? Promise.resolve();
  const settled = previous.then(mutate, mutate);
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

/** Convenience: resolve the key and take the lock in one step. */
export async function withSandboxFileLock<T>(
  sandbox: Sandbox,
  filePath: string,
  mutate: () => Promise<T>
): Promise<T> {
  return withFileMutationLock(await fileMutationKey(sandbox, filePath), mutate);
}

/** The call a {@link FileMutationGuard} checks. */
export interface FileMutationGuardCall {
  readonly toolName: "file_write" | "edit_file";
  readonly path: string;
  /** The tool call's id, when the runtime gave one. */
  readonly toolCallId?: string;
}

/**
 * Host check run under the file's mutation lock, before `file_write` or `edit_file` reads or writes it.
 * Return a reason to refuse the call (nothing is written), or undefined to go on. It must not take the
 * same file's lock again.
 */
export type FileMutationGuard = (call: FileMutationGuardCall) => Promise<string | undefined> | string | undefined;

/** Test-only: how many files currently have an in-flight mutation chain. */
export function inFlightFileMutationCount(): number {
  return chains.size;
}
