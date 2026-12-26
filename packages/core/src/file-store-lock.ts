import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises"; import { onceFileIsFree } from "./windows-open-file.js";

/**
 * A lock is a directory `<store>.lock` that always holds an `owner.json` (the holder's pid, a random token and the time it was taken).
 * The holder builds that directory under a staging name, owner record included, and renames it into place, so no other process ever
 * sees a lock directory without an owner however long the holder is delayed. A lock is stale when its owner process is gone, or when
 * it is older than the long threshold; a directory with no owner record can only come from an older build, and gets the long threshold
 * too. Release removes the lock only when its token is the holder's own.
 *
 * Limits of this lock, stated as behaviour. Acquiring a store's lock waits up to 15 seconds by default (configurable via OMEGA_FILE_STORE_LOCK_TIMEOUT_MS), then the operation fails with
 * "Timed out acquiring <store> lock". A lock counts as stale once its recorded process is gone, or once it is 30 seconds old; a
 * holder whose operation runs longer than that can lose the lock to a process that starts acquiring it, which then enters while the
 * first holder is still inside. A lock whose recorded process id belongs to a different live process (the id was reused) counts as
 * held until it is 30 seconds old. Several processes that arrive together at a stale lock can run their sections at the same time.
 * Processes that share a store must run on one host and in one process-id namespace, because staleness is judged by asking whether
 * the recorded process id is alive.
 */
const FILE_STORE_LOCK_STALE_MS = 30_000;
const DEFAULT_FILE_STORE_LOCK_TIMEOUT_MS = 15_000;
const ORPHAN_SWEEP_INTERVAL_ATTEMPTS = 10;
const fileStoreQueues = new Map<string, Promise<void>>();

function resolveFileStoreLockTimeoutMs(): number {
  const raw = Object.hasOwn(process.env, "OMEGA_FILE_STORE_LOCK_TIMEOUT_MS")
    ? process.env["OMEGA_FILE_STORE_LOCK_TIMEOUT_MS"]
    : undefined;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 120_000) {
      return parsed;
    }
  }
  return DEFAULT_FILE_STORE_LOCK_TIMEOUT_MS;
}

interface FileStoreLockHooks { readonly beforeTake?: () => Promise<void> }
/** Tests stall a holder between staging and taking the lock through this symbol on globalThis; nothing sets it in production. */
const HOOKS = Symbol.for("omega.fileStoreLock.hooks");
function hooks(): FileStoreLockHooks | undefined {
  const value = (globalThis as Record<symbol, unknown>)[HOOKS];
  return typeof value === "object" && value !== null ? value as FileStoreLockHooks : undefined;
}

export function withFileStoreLock<T>(
  filePath: string,
  storeName: string,
  operation: () => Promise<T>
): Promise<T> {
  const queueKey = path.resolve(filePath);
  const previous = fileStoreQueues.get(queueKey) ?? Promise.resolve();
  const run = previous.then(() => withDirectoryLock(queueKey, storeName, operation), () => withDirectoryLock(queueKey, storeName, operation));
  const next = run.then(() => undefined, () => undefined);
  fileStoreQueues.set(queueKey, next);
  void next.then(() => {
    if (fileStoreQueues.get(queueKey) === next) {
      fileStoreQueues.delete(queueKey);
    }
  });
  return run;
}

async function withDirectoryLock<T>(
  queueKey: string,
  storeName: string,
  operation: () => Promise<T>
): Promise<T> {
  const lockPath = `${queueKey}.lock`;
  await mkdir(path.dirname(queueKey), { recursive: true });
  const token = randomUUID();
  const deadline = Date.now() + resolveFileStoreLockTimeoutMs();
  let attempt = 0;
  while (true) {
    if (await takeLock(lockPath, queueKey, token, deadline)) {
      break;
    }
    const sweepOrphans = attempt === 0 || attempt % ORPHAN_SWEEP_INTERVAL_ATTEMPTS === 0;
    const checkStale = attempt === 0 || attempt % 8 === 0;
    const periodicSweep = sweepOrphans && attempt >= 20 && attempt % 10 === 0;
    if (checkStale && (await clearStaleFileStoreLock(lockPath, periodicSweep))) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out acquiring ${storeName} lock: ${queueKey}.`);
    }
    // Jittered backoff: keep low-contention retries fast and spread wakeups smoothly under 50-process contention.
    const delayMs = attempt < 3
      ? 2 + Math.floor(Math.random() * 5)
      : 10 + Math.floor(Math.random() * 25);
    await sleep(delayMs);
    attempt += 1;
  }

  try {
    return await operation();
  } finally {
    await releaseLock(lockPath, token);
  }
}

/** Builds the lock under a staging name with its owner record, then renames it into place. False when another holder has the lock. */
async function takeLock(lockPath: string, queueKey: string, token: string, deadline: number): Promise<boolean> {
  if (hooks()?.beforeTake === undefined && await exists(lockPath)) {
    return false;
  }
  const staging = `${lockPath}.${process.pid}.${token}.stage`;
  await mkdir(staging);
  let acquired = false;
  try {
    await writeFile(path.join(staging, "owner.json"), JSON.stringify({
      pid: process.pid,
      token,
      createdAt: new Date().toISOString(),
      storePath: queueKey
    }), "utf8");
    await hooks()?.beforeTake?.();
    for (let retry = 0; ; retry += 1) {
      // Recheck before every rename to respect any ownerless directory left by an older build.
      if (await exists(lockPath)) {
        return false;
      }
      try {
        await rename(staging, lockPath);
        acquired = true;
        return true;
      } catch (error) {
        // A competing holder may have already left by the time Windows reports the failed rename.
        const permissionError = isNodeErrorCode(error, "EPERM");
        const windowsRenameError = process.platform === "win32" && (permissionError || isNodeErrorCode(error, "EBUSY") || isNodeErrorCode(error, "EACCES"));
        if (isNodeErrorCode(error, "ENOTEMPTY") || isNodeErrorCode(error, "EEXIST") || ((permissionError || windowsRenameError) && await exists(lockPath))) {
          return false;
        }
        // Retry transient Windows rename failures twice, without changing the lock representation or hiding a persistent error.
        const delayMs = 10 * (retry + 1);
        if (!windowsRenameError || retry >= 2 || Date.now() + delayMs >= deadline) {
          throw error;
        }
        await sleep(delayMs);
      }
    }
  } finally {
    if (!acquired) {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

/** Removes the lock only if it carries this holder's token: it is renamed away first, so a successor's lock is not half-removed. */
async function releaseLock(lockPath: string, token: string): Promise<void> {
  const tombstone = `${lockPath}.${token}.dead`;
  try {
    await onceFileIsFree(() => rename(lockPath, tombstone)); // on Windows a waiting process that reads the owner record holds it for a moment
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  const [, heldToken] = (await readLockOwner(tombstone)) ?? [];
  if (heldToken === token) {
    await onceFileIsFree(() => rm(tombstone, { recursive: true, force: true }));
    return;
  }
  // Not this holder's lock: another process took it after this one was judged stale. Put it back.
  await rename(tombstone, lockPath).catch(() => rm(tombstone, { recursive: true, force: true }));
}

async function clearStaleFileStoreLock(lockPath: string, sweepOrphans = true): Promise<boolean> {
  if (sweepOrphans) {
    await clearOrphans(lockPath);
  }
  const owner = await readLockOwner(lockPath);
  const [ownerPid, ownerToken, ownerCreatedAt] = owner ?? [];
  let stale = ownerPid !== undefined && !isProcessAlive(ownerPid);
  if (!stale) {
    try {
      const startedAt = ownerCreatedAt ?? (await stat(lockPath)).mtimeMs;
      stale = Date.now() - startedAt >= FILE_STORE_LOCK_STALE_MS;
    } catch (error) {
      if (isNodeErrorCode(error, "ENOENT")) {
        return true;
      }
      throw error;
    }
  }
  if (!stale) {
    return false;
  }
  // Take the stale lock down by renaming it, then check it is still the one judged stale: a holder may have replaced it meanwhile.
  const tombstone = `${lockPath}.${randomUUID()}.dead`;
  try {
    await onceFileIsFree(() => rename(lockPath, tombstone), async () => { const now = await readLockOwner(lockPath); return now?.[0] === ownerPid && now?.[1] === ownerToken; });
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return true;
    }
    throw error;
  }
  const [takenPid, takenToken] = (await readLockOwner(tombstone)) ?? [];
  if (takenToken === ownerToken && takenPid === ownerPid) {
    await onceFileIsFree(() => rm(tombstone, { recursive: true, force: true }));
    return true;
  }
  await rename(tombstone, lockPath).catch(() => rm(tombstone, { recursive: true, force: true }));
  return false;
}

/** Staging and tombstone directories left by a holder that stopped part-way: their process is gone, or they are past the long threshold. */
async function clearOrphans(lockPath: string): Promise<void> {
  const dir = path.dirname(lockPath);
  const prefix = `${path.basename(lockPath)}.`;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(prefix) || !(name.endsWith(".stage") || name.endsWith(".dead"))) continue;
    const pid = Number(name.slice(prefix.length).split(".")[0]);
    try {
      const old = Date.now() - (await stat(path.join(dir, name))).mtimeMs >= FILE_STORE_LOCK_STALE_MS;
      if (old || (name.endsWith(".stage") && Number.isInteger(pid) && !isProcessAlive(pid))) {
        await rm(path.join(dir, name), { recursive: true, force: true });
      }
    } catch {
      // Gone already, or not ours to read: leave it.
    }
  }
}

async function exists(target: string): Promise<boolean> {
  return stat(target).then(() => true, () => false);
}

/** The owner record of a lock directory as [pid, token, created at in ms]; no token in a record an older build wrote. */
async function readLockOwner(lockPath: string): Promise<readonly [pid: number, token: string | undefined, createdAtMs: number | undefined] | undefined> {
  try {
    const raw = JSON.parse(await readFile(path.join(lockPath, "owner.json"), "utf8")) as unknown;
    if (!isJsonObject(raw) || !Object.hasOwn(raw, "pid") || typeof raw["pid"] !== "number") {
      return undefined;
    }
    const token = Object.hasOwn(raw, "token") && typeof raw["token"] === "string" ? raw["token"] : undefined;
    const created = Object.hasOwn(raw, "createdAt") && typeof raw["createdAt"] === "string" ? Date.parse(raw["createdAt"]) : Number.NaN;
    return [raw["pid"], token, Number.isNaN(created) ? undefined : created];
  } catch (error) {
    if (isNodeErrorCode(error, "ENOENT") || isNodeErrorCode(error, "ENOTDIR") || error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return isNodeErrorCode(error, "EPERM");
  }
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === code;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
