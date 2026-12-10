import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { withFileLock, writeFileAtomicSync } from "@omega/core";
import { ensureAgentsOmegaDirGitignore } from "./omega-dir-gitignore.js";
import { OmegaAgentSessionError, type OmegaAgentSessionErrorCode } from "./session-errors.js";

/** Where one named session lives. Every path is derived from the workspace and a hash of the id. */
export interface SessionPaths {
  readonly root: string;
  readonly chain: readonly string[];
  readonly dir: string;
  readonly state: string;
  readonly claim: string;
  readonly lock: string;
  /** Durable approvals only: the current turn's journal of effects and the pending decision record. */
  readonly journal: string;
  readonly decision: string;
}

/** `<workspace>/.omega/agents/sessions/<sha256(id)>`: case-insensitive filesystems cannot alias two ids. */
export function sessionPaths(workspaceRoot: string, sessionId: string): SessionPaths {
  const omega = path.join(workspaceRoot, ".omega");
  const agents = path.join(omega, "agents");
  const sessions = path.join(agents, "sessions");
  const dir = path.join(sessions, createHash("sha256").update(sessionId).digest("hex"));
  return { root: workspaceRoot, chain: [omega, agents, sessions, dir], dir,
    state: path.join(dir, "state.json"), claim: path.join(dir, "claim.lock"), lock: path.join(dir, "state.lock"),
    journal: path.join(dir, "journal.json"), decision: path.join(dir, "decision.json") };
}

const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | undefined)?.code;

/**
 * Create (0700) or verify the private state directories. Every component must be a real directory
 * owned by this user: a symlink anywhere in the chain, or a planted claim/lock alias, is refused before
 * anything is read or written. `.omega` is also made owner-only when Agents creates it; only its
 * authored shareable entries are intended to be visible to other Omega tools.
 */
export async function preparePrivateDirectories(paths: SessionPaths, refuse: (code: OmegaAgentSessionErrorCode, problem: string) => never): Promise<void> {
  await preparePrivateChain(paths.chain, [paths.state, paths.claim, paths.lock, paths.journal, paths.decision], refuse);
}

/** The same protection for any private chain under `<workspace>/.omega` (memory scopes, stored outputs). */
export async function preparePrivateChain(chain: readonly string[], files: readonly string[], refuse: (code: OmegaAgentSessionErrorCode, problem: string) => never): Promise<void> {
  // Agents is also a first writer: a user must not need to run `omega chat` before a named
  // session or memory scope becomes private. The helper is best-effort and never changes the
  // persistence refusal semantics below.
  if (chain[0] !== undefined) await ensureAgentsOmegaDirGitignore(chain[0]);
  for (const [index, dir] of chain.entries()) {
    let info = await lstat(dir).catch((error: unknown) => errno(error) === "ENOENT" ? undefined : Promise.reject(error));
    if (info === undefined) {
      await mkdir(dir, { mode: 0o700 }).catch((error: unknown) => errno(error) === "EEXIST" ? undefined : Promise.reject(error));
      info = await lstat(dir);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) refuse("unsafe_path", `${dir} is not a real directory (symlinks are refused)`);
    if (uid !== undefined && info.uid !== uid) refuse("unsafe_path", `${dir} is owned by another user`);
    if (index > 0 && (info.mode & 0o077) !== 0) await chmod(dir, 0o700);
  }
  for (const file of files) {
    const info = await lstat(file).catch(() => undefined);
    if (info !== undefined && !info.isFile()) refuse("unsafe_path", `${file} is not a regular file (symlinks are refused)`);
  }
}

/** Canonical identity of the explicit workspace: its real path plus device/inode. */
export async function workspaceIdentity(root: string): Promise<{ root: string; device: string; inode: string }> {
  const canonicalRoot = await realpath(root);
  const info = await stat(canonicalRoot, { bigint: true });
  return { root: canonicalRoot, device: info.dev.toString(), inode: info.ino.toString() };
}

/** Re-opens after a concurrent atomic replacement; more than this many in a row is refused as before. */
const REPLACED_RETRIES = 3;

/**
 * Read the state file without following links, refusing hard-linked/foreign files and anything larger
 * than `maxBytes` before parsing. `undefined` only when no state exists yet. `limitName` is the option a
 * size refusal names (session state by default; memory passes `memory.maxBytes`).
 *
 * A file opened just before another writer atomically replaced it shows 0 links: that is a stale handle,
 * not an alias, so the path is opened again (a memory scope is read without the store's write lock).
 */
export async function readStateFile(file: string, maxBytes: number, refuse: (code: OmegaAgentSessionErrorCode, problem: string) => never, limitName = "maxSessionBytes"): Promise<{ value: unknown; bytes: number } | undefined> {
  for (let attempt = 0; ; attempt++) {
    const read = await readStateFileOnce(file, maxBytes, refuse, limitName, attempt < REPLACED_RETRIES);
    if (read !== "replaced") return read;
  }
}

async function readStateFileOnce(file: string, maxBytes: number, refuse: (code: OmegaAgentSessionErrorCode, problem: string) => never, limitName: string, retryReplaced: boolean): Promise<{ value: unknown; bytes: number } | undefined | "replaced"> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: unknown) => {
    if (errno(error) === "ENOENT") return undefined;
    if (errno(error) === "ELOOP") refuse("unsafe_path", `${file} is a symlink`);
    return Promise.reject(error);
  });
  if (handle === undefined) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile()) refuse("unsafe_path", `${file} is not a regular file`);
    if (info.nlink === 0 && retryReplaced) return "replaced";
    if (info.nlink !== 1) refuse("unsafe_path", `${file} has ${info.nlink} hard links; an aliased state file is refused`);
    if (uid !== undefined && info.uid !== uid) refuse("unsafe_path", `${file} is owned by another user`);
    if (info.size > maxBytes) refuse("limit", `stored state is ${info.size} bytes, above ${limitName} ${maxBytes}`);
    if ((info.mode & 0o077) !== 0) await handle.chmod(0o600);
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes) + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) refuse("limit", `stored state exceeds ${limitName} ${maxBytes}`);
    let value: unknown;
    try { value = JSON.parse(buffer.subarray(0, bytesRead).toString("utf8")); }
    catch { refuse("corrupt", `${file} is not valid JSON`); }
    return { value, bytes: bytesRead };
  } finally { await handle.close(); }
}

/** Crash-safe replacement: private temp sibling, fsync, rename, fsync directory. */
export function writeStateFile(file: string, serialized: string): void {
  writeFileAtomicSync(file, serialized);
}

/**
 * Run a short read-validate-write under the session's mutation lock. Never held across a model call or
 * approval. A cancellation stops a contended WAIT at once (the lock is never taken later, its poll timer
 * is cleared). Once the lock is held the operation is awaited to completion, never abandoned, so no
 * orphaned write can outlive the caller: an operation that must not write after a cancellation calls
 * `signal.throwIfAborted()` after its last `await` and before its synchronous write.
 */
export function underMutationLock<T>(paths: SessionPaths, signal: AbortSignal | undefined, timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  return withFileLock(paths.lock, async () => {
    signal?.throwIfAborted();
    return operation();
  }, { timeoutMs, ...(signal ? { signal } : {}) });
}

export function sessionRefusal(sessionId: string, statePath: string, phase: "open" | "commit" | "finish") {
  return (code: OmegaAgentSessionErrorCode, problem: string, recovery?: string): never => {
    throw new OmegaAgentSessionError(code, sessionId, problem, recovery ?? defaultRecovery(code), phase, statePath);
  };
}

function defaultRecovery(code: OmegaAgentSessionErrorCode): string {
  switch (code) {
    case "busy": return "Wait for the other run to finish, or use a different session id.";
    case "limit": return "Start a new session id. maxSessionMessages/maxSessionBytes can be raised between runs if the refusal names those caps, but this does not bypass an interrupted-session refusal. Enabling context.compaction for a session created without it requires a new session id.";
    case "mismatch": return "Rerun with the original workspace and model, or continue in a new session id.";
    case "storage": case "claim_lost": return "Nothing after the last committed turn was recorded; inspect the workspace before continuing in a new session id.";
    default: return "Continue in a new session id; the existing state is left untouched for inspection.";
  }
}
