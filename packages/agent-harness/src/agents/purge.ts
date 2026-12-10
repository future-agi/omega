import { acquireProcessClaim, ProcessClaimBusyError, withFileLock } from "@omega/core";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { memoryScopePaths } from "./memory.js";
import { sessionPaths } from "./session-store.js";
import { validateSessionId } from "./session-run.js";

const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
const SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PURGE_LOCK_WAIT_MS = 10_000;
const PURGE_LOCK_STALE_MS = 120_000;

export interface OmegaAgentPurgeResult {
  readonly kind: "session" | "memory";
  readonly name: string;
  readonly removed: boolean;
  readonly files: number;
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function owned(info: { readonly uid?: number }, file: string): void {
  if (info.uid !== undefined && uid !== undefined && info.uid !== uid) throw new Error(`refusing to purge foreign-owned path ${file}`);
}

/** Refuse links, hard links and special files before deleting anything under an Agent-owned tree. */
async function validateTree(root: string): Promise<number> {
  const info = await lstat(root);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`refusing to purge unsafe path ${root}`);
  owned(info, root);
  let files = 0;
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    const child = await lstat(file);
    if (child.isSymbolicLink()) throw new Error(`refusing to purge symlink ${file}`);
    if (child.isDirectory()) files += await validateTree(file);
    else if (child.isFile()) {
      if (child.nlink !== 1) throw new Error(`refusing to purge hard-linked file ${file}`);
      owned(child, file);
      files += 1;
    } else throw new Error(`refusing to purge special file ${file}`);
  }
  return files;
}

/** Check every directory component before using a path below it. lstat on a child alone follows a parent symlink. */
async function existingPrivateChain(chain: readonly string[]): Promise<boolean> {
  for (const pathname of chain) {
    const info = await lstat(pathname).catch((error: unknown) => code(error) === "ENOENT" ? undefined : Promise.reject(error));
    if (info === undefined) return false;
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`refusing to purge unsafe path ${pathname}`);
    owned(info, pathname);
  }
  return true;
}

async function validatePrivateFile(pathname: string): Promise<void> {
  const info = await lstat(pathname).catch((error: unknown) => code(error) === "ENOENT" ? undefined : Promise.reject(error));
  if (info === undefined) return;
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) throw new Error(`refusing to purge unsafe path ${pathname}`);
  owned(info, pathname);
}

async function removeTree(root: string): Promise<number> {
  const files = await validateTree(root);
  await rm(root, { recursive: true, force: false });
  return files;
}

async function prepareWorkspace(workspaceRoot: string): Promise<string> {
  const root = await realpath(workspaceRoot);
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("--workspace must be an existing real directory");
  return root;
}

/** Remove one named session, refusing an active process claim and unsafe filesystem aliases. */
export async function purgeOmegaAgentSession(workspaceRoot: string, sessionId: string): Promise<OmegaAgentPurgeResult> {
  const root = await prepareWorkspace(workspaceRoot);
  const id = validateSessionId(sessionId);
  const paths = sessionPaths(root, id);
  if (!(await existingPrivateChain(paths.chain))) return { kind: "session", name: id, removed: false, files: 0 };
  let claim: ReturnType<typeof acquireProcessClaim> | undefined;
  try {
    try { claim = acquireProcessClaim(paths.claim); }
    catch (error) {
      if (error instanceof ProcessClaimBusyError) throw new Error(`session ${id} is busy (${error.reason}); wait for it to finish before purging`);
      throw error;
    }
    const files = await removeTree(paths.dir);
    return { kind: "session", name: id, removed: true, files };
  } finally {
    claim?.release();
  }
}

/** Remove one memory scope while holding the same lock as writers, taking over only a stale/crashed lock. */
export async function purgeOmegaAgentMemory(workspaceRoot: string, scope: string): Promise<OmegaAgentPurgeResult> {
  if (!SCOPE_PATTERN.test(scope)) throw new Error("memory scope must be 1-64 of A-Z, a-z, 0-9, '_' or '-', starting with a letter or digit");
  const root = await prepareWorkspace(workspaceRoot);
  const paths = memoryScopePaths(root, scope);
  if (!(await existingPrivateChain(paths.chain))) return { kind: "memory", name: scope, removed: false, files: 0 };
  try {
    // A live contender can briefly hold the lock's hard-linked publish temporary while this call is
    // waiting. Keep the safety check, but classify that lock artifact as busy rather than as user data.
    await validatePrivateFile(paths.writeLock);
    return await withFileLock(paths.writeLock, async () => {
      // Re-check after acquiring the lock: a writer may have created the scope between the first check
      // and lock acquisition, and every parent must still be a real, user-owned directory.
      if (!(await existingPrivateChain(paths.chain))) return { kind: "memory", name: scope, removed: false, files: 0 };
      const files = await removeTree(paths.dir);
      return { kind: "memory", name: scope, removed: true, files };
    }, { timeoutMs: PURGE_LOCK_WAIT_MS, staleMs: PURGE_LOCK_STALE_MS });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Timed out .*waiting for the lock/.test(message)) throw new Error(`memory scope ${scope} is busy; wait for its writer lock to clear before purging`);
    const lockArtifact = message === `refusing to purge hard-linked file ${paths.writeLock}`
      || message === `refusing to purge unsafe path ${paths.writeLock}`
      || message.startsWith(`refusing to purge hard-linked file ${paths.writeLock}.`)
      || message.startsWith(`refusing to purge unsafe path ${paths.writeLock}.`);
    if (code(error) === "ENOENT" || code(error) === "ENOTEMPTY" || /ENOENT|ENOTEMPTY/.test(message)
      || message === `refusing to purge unsafe path ${paths.dir}` || lockArtifact) {
      // A scope can disappear or be replaced between the chain check and lock acquisition. Keep the
      // safety reason in the message, but classify this transient root-level or lock-artifact race as busy.
      throw new Error(`memory scope ${scope} is busy; wait for its writer lock to clear before purging (${message})`);
    }
    throw error;
  }
}
