/**
 * The cross-process half of the CDP scope lock (`cdp-endpoint-scope.ts` keeps the in-process half). During a restart
 * or an upgrade two provider processes can overlap; each records the scope it attached a browser with in a lock file
 * in the provider's state directory, so the other cannot attach a session of another scope to the same browser.
 *
 * - One file per browser, named by the SHA-256 of its key (`cdpEndpointKey`), so the name never carries a key in
 *   the endpoint's path or query; the file quotes the endpoint as scheme, host and port only.
 * - Each holder (one provider attachment) is an entry: process id, host name, a random token and the scope.
 * - A holder whose process is gone is stale: an entry of this host whose process id no longer runs, or carries this
 *   process's id with a token this process never wrote (its id was reused), is dropped by the next writer. An entry
 *   of another host cannot be checked and is kept.
 * - Every read-and-write of the file happens under a mutex file (`<file>.lock`, created exclusively). A mutex whose
 *   process is gone, or that is older than 10 s, is broken.
 *
 * Node built-ins only, so a second process can load this module on its own.
 */
import type { BrowserWorkspaceBinding } from "./workspace-binding.js";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";

/** One attachment recorded in a browser's lock file. */
export interface CdpEndpointLockHolder {
  readonly pid: number;
  readonly host: string;
  readonly token: string;
  /** The canonical scope (`cdp-endpoint-scope.ts`), compared as a string. */
  readonly scope: string;
  /** The scope as an error quotes it. */
  readonly described: string;
}

interface LockFile {
  readonly endpoint: string;
  readonly holders: CdpEndpointLockHolder[];
}

/** Another process's holder of another scope. */
export interface CdpEndpointLockConflict {
  readonly pid: number;
  readonly host: string;
  readonly described: string;
}

/** Thrown when the lock file cannot be read or written. */
export class CdpEndpointLockUnavailableError extends Error {
  constructor(directory: string, reason: string) {
    super(`The CDP endpoint scope lock could not be taken in ${directory} (${reason}); set stateDirectory to a directory this process can write.`);
    this.name = "CdpEndpointLockUnavailableError";
  }
}

const TOKENS = Symbol.for("@omega/browser-tools-provider/cdp-endpoint-lock-tokens");
const MUTEX_STALE_MS = 10_000;
const MUTEX_WAIT_MS = 12_000;

/** The tokens this process wrote, shared by every copy of this module loaded in it. */
function ownTokens(): Set<string> {
  const holder = globalThis as { [TOKENS]?: Set<string> };
  holder[TOKENS] ??= new Set();
  return holder[TOKENS];
}

/** What a session attached to a browser is: its allowed-origin policy and, where the browser is per session, whose. */
export interface CdpEndpointScope {
  /** The canonical allowed origins in force on that attachment, or undefined for no policy. */
  readonly allowedOrigins: readonly string[] | undefined;
  /** The session a per-session browser belongs to (a persistent workspace session, a container's session). */
  readonly session?: string;
  readonly workspaceBinding?: BrowserWorkspaceBinding;
}

/** A scope as two holders compare it (origins sorted), and as an error quotes it. */
export function canonicalCdpEndpointScope(scope: CdpEndpointScope): { readonly scope: string; readonly described: string } {
  const origins = scope.allowedOrigins === undefined ? null : [...scope.allowedOrigins].sort();
  const policy = origins === null ? "no allowedOrigins" : `allowedOrigins [${(scope.allowedOrigins ?? []).join(", ")}]`;
  return {
    // Omit the new key for unbound clients so existing unbound lockfiles remain comparable across upgrades.
    scope: JSON.stringify({ __proto__: null, allowedOrigins: origins === null ? null : Object.setPrototypeOf(origins, null), session: scope.session ?? null,
      ...(scope.workspaceBinding === undefined ? {} : { workspaceBinding: { __proto__: null,
        workspaceId: scope.workspaceBinding.workspaceId, profileId: scope.workspaceBinding.profileId ?? null,
      } }),
    }),
    described: (scope.session === undefined ? policy : `${policy} for session ${scope.session}`) +
      (scope.workspaceBinding === undefined ? "" : " with a workspace binding")
  };
}

/** The lock file of the browser `key` names, in `directory`. */
export function cdpEndpointLockPath(directory: string, key: string): string {
  return join(directory, `${createHash("sha256").update(key).digest("hex").slice(0, 40)}.json`);
}

function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process runs, as another user.
    return (error as { code?: string }).code === "EPERM";
  }
}

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function codeOf(error: unknown): string {
  return (error as { code?: unknown }).code !== undefined ? String((error as { code?: unknown }).code) : "error";
}

/** Runs `body` under the mutex of `file`. */
function underMutex<T>(directory: string, file: string, body: () => T): T {
  const mutex = `${file}.lock`;
  const started = Date.now();
  let fd: number | undefined;
  while (fd === undefined) {
    try {
      fd = openSync(mutex, "wx", 0o600);
      writeSync(fd, `${process.pid} ${hostname()}`);
    } catch (error) {
      if (fd !== undefined) {
        // Created but not written: it is ours to remove.
        closeSync(fd);
        fd = undefined;
        try {
          unlinkSync(mutex);
        } catch {
          // Already gone.
        }
      }
      if (codeOf(error) !== "EEXIST") throw new CdpEndpointLockUnavailableError(directory, codeOf(error));
      let stale = false;
      try {
        const [pid, host] = readFileSync(mutex, "utf8").split(" ");
        const age = Date.now() - statSync(mutex).mtimeMs;
        stale = age > MUTEX_STALE_MS || (host === hostname() && Number(pid) > 0 && !processRuns(Number(pid)));
      } catch {
        // Released while it was read: try again.
      }
      if (stale) {
        try {
          unlinkSync(mutex);
        } catch {
          // Another process broke it first.
        }
        continue;
      }
      if (Date.now() - started > MUTEX_WAIT_MS) throw new CdpEndpointLockUnavailableError(directory, "its mutex stayed held");
      sleep(10);
    }
  }
  try {
    return body();
  } finally {
    closeSync(fd);
    try {
      unlinkSync(mutex);
    } catch {
      // Broken as stale by another process; nothing of ours is left.
    }
  }
}

function readLock(file: string): LockFile | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (codeOf(error) === "ENOENT") return undefined;
    throw error;
  }
  try {
    const parsed = JSON.parse(text) as Partial<LockFile>;
    return { endpoint: String((Object.hasOwn(parsed, "endpoint") ? parsed.endpoint : undefined) ?? ""), holders: Array.isArray(parsed.holders) ? parsed.holders : [] }; // the file's own endpoint (P-POLL B2)
  } catch {
    // A torn or foreign file holds nothing this lock can trust; it is rewritten below.
    return undefined;
  }
}

function writeLock(file: string, lock: LockFile): void {
  if (lock.holders.length === 0) {
    try {
      unlinkSync(file);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error;
    }
    return;
  }
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(lock, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

function stale(holder: CdpEndpointLockHolder): boolean {
  if (holder.host !== hostname()) return false;
  if (holder.pid === process.pid) return !ownTokens().has(holder.token);
  return !processRuns(holder.pid);
}

/** Runs `body`, turning any failure to read or write the lock into `CdpEndpointLockUnavailableError`. */
function guarded<T>(directory: string, body: () => T): T {
  try {
    return body();
  } catch (error) {
    if (error instanceof CdpEndpointLockUnavailableError) throw error;
    throw new CdpEndpointLockUnavailableError(directory, codeOf(error));
  }
}

/**
 * Records `scope` for this process in the lock file of the browser `key` names, unless a running process holds that
 * browser with another scope. Returns the release, or that process's holder. Entries this process wrote are left to
 * the in-process lock, which has already admitted this one.
 */
export function takeCdpEndpointLock(
  directory: string,
  key: string,
  endpoint: string,
  scope: string,
  described: string
): { readonly release: () => void } | { readonly conflict: CdpEndpointLockConflict } {
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new CdpEndpointLockUnavailableError(directory, codeOf(error));
  }
  const file = cdpEndpointLockPath(directory, key);
  const token = randomBytes(16).toString("hex");
  const taken = guarded(directory, () => underMutex(directory, file, () => {
    const lock = readLock(file);
    const live = (lock?.holders ?? []).filter((holder) => !stale(holder));
    const other = live.find((holder) => holder.scope !== scope && !ownTokens().has(holder.token));
    if (other !== undefined) {
      writeLock(file, { endpoint, holders: live });
      return { conflict: { pid: other.pid, host: other.host, described: other.described } };
    }
    ownTokens().add(token);
    try {
      writeLock(file, { endpoint, holders: [...live, { pid: process.pid, host: hostname(), token, scope, described }] });
    } catch (error) {
      ownTokens().delete(token);
      throw error;
    }
    return undefined;
  }));
  if (taken !== undefined) return taken;
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      try {
        underMutex(directory, file, () => {
          const lock = readLock(file);
          if (lock !== undefined) writeLock(file, { endpoint: lock.endpoint, holders: lock.holders.filter((holder) => holder.token !== token && !stale(holder)) });
        });
      } catch {
        // The entry stays until its process is gone; the next writer then drops it as stale.
      } finally {
        ownTokens().delete(token);
      }
    }
  };
}
