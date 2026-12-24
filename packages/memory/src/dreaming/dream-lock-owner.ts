import { createHash } from "node:crypto";
import { mkdir, readFile, readlink, rm, rmdir, stat } from "node:fs/promises";
import { hostname, uptime } from "node:os";
import { ownField } from "../internal/own-fields.js";
import { DreamCycleLockedError } from "./types.js";

/**
 * Who holds a dream lock. A process id says something only on the machine that gave it, until that machine starts again, so a lock names both. A lock
 * whose process is gone is taken over at once; every other lock is waited for until it is old.
 */

/** Seconds two readings of one machine's start time may differ by. */
const BOOT_TOLERANCE_SECONDS = 2;

export interface DreamLockHost {
  /** On Linux also this start of the machine and this process namespace. */
  readonly host: string;
  /** Start of the machine in seconds, where `host` does not hold it. */
  readonly bootedAt?: number;
}

/** Where this process runs, or `undefined` when that cannot be told: its locks are then only ever waited for. */
export async function dreamLockHost(): Promise<DreamLockHost | undefined> {
  const digest = (text: string): string =>
    createHash("sha256").update(text).digest("hex").slice(0, 16);
  if (process.platform !== "linux")
    return {
      host: digest(`${process.platform}:${hostname()}`),
      bootedAt: Math.round(Date.now() / 1000 - uptime()),
    };
  try {
    const space = await readlink("/proc/self/ns/pid");
    const boot = await readFile("/proc/sys/kernel/random/boot_id", "utf8");
    return { host: digest(`${hostname()}:${space}:${boot.trim()}`) };
  } catch {
    return undefined;
  }
}

/** Whether the process id in `held` was given here, by this machine since its last start. */
async function madeHere(held: object): Promise<boolean> {
  const here = await dreamLockHost();
  if (here === undefined || ownField(held, "host") !== here.host) return false;
  if (here.bootedAt === undefined) return true;
  const bootedAt: unknown = ownField(held, "bootedAt");
  return (
    typeof bootedAt === "number" && Math.abs(bootedAt - here.bootedAt) <= BOOT_TOLERANCE_SECONDS
  );
}

export interface DreamLockHolder {
  readonly dreamId?: string;
  /** Whether its process is there. A lock of another machine, an old one and one with the id of this process, which would know, do not say so. */
  readonly runs: boolean;
  /** When the lock is old and gives way, if it is not renewed until then. */
  readonly until: string;
}

/** Who holds `lockFile`, or `undefined` when nobody does. A lock is renewed while its dream runs, so an old one is of a dream that was stopped. */
export async function dreamLockHolder(
  lockFile: string,
  lockTtlMs: number,
): Promise<DreamLockHolder | undefined> {
  let held: unknown;
  let written: number;
  try {
    written = (await stat(lockFile)).mtimeMs;
    held = JSON.parse(await readFile(lockFile, "utf8"));
  } catch (error) {
    if (!(error instanceof SyntaxError)) return undefined;
    written ??= Date.now();
  }
  const lock = held !== null && typeof held === "object" ? held : {};
  const acquiredAt: unknown = ownField(lock, "acquiredAt");
  const parsed = typeof acquiredAt === "string" ? Date.parse(acquiredAt) : Number.NaN;
  const acquired = Number.isFinite(parsed) ? parsed : written;
  const pid: unknown = ownField(lock, "pid");
  const dreamId: unknown = ownField(lock, "dreamId");
  const young = Date.now() - Math.min(acquired, written) <= lockTtlMs;
  const here = ownField(lock, "host") === undefined || (await madeHere(lock)); // a lock of an earlier release does not say where
  return {
    ...(typeof dreamId === "string" ? { dreamId } : {}),
    runs: young && here && typeof pid === "number" && pid !== process.pid && isThere(pid),
    until: new Date(acquired + lockTtlMs).toISOString(),
  };
}

/** Whether a process with this id is there now. */
export function isThere(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Whether the process that wrote `lock` is certainly gone. An id that is in use, also by a later process, is not: that lock is waited for. */
async function holderIsGone(lock: string): Promise<boolean> {
  let held: unknown;
  try {
    held = JSON.parse(lock);
  } catch {
    return false;
  }
  if (held === null || typeof held !== "object" || !(await madeHere(held))) return false;
  const pid: unknown = ownField(held, "pid");
  return (
    typeof pid === "number" &&
    Number.isSafeInteger(pid) &&
    pid > 0 &&
    pid !== process.pid &&
    !isThere(pid)
  );
}

/**
 * Remove the lock file that holds `lock` when its process is gone. One caller does it: the others find the claim or another text in the file, so none of
 * them removes the lock that was made since. A claim whose own process stops is left, and the lock is then waited for as before.
 */
export async function removeLockOfGoneProcess(lockFile: string, lock: string): Promise<boolean> {
  if (!(await holderIsGone(lock))) return false;
  const claim = `${lockFile}.${createHash("sha256").update(lock).digest("hex").slice(0, 16)}`;
  try {
    await mkdir(claim, { mode: 0o700 });
  } catch {
    return false;
  }
  try {
    if ((await readFile(lockFile, "utf8")) !== lock) return false;
    await rm(lockFile);
    return true;
  } catch {
    return false;
  } finally {
    await rmdir(claim).catch(() => undefined);
  }
}

/** The refusal while a lock is held. A holder that does not run here was stopped, or runs elsewhere: that says so, with the time the store is free. */
export function dreamLockRefusal(
  storeKey: string,
  holderDreamId: string | undefined,
  holder: DreamLockHolder | undefined,
): DreamCycleLockedError {
  const refusal = new DreamCycleLockedError(storeKey, holderDreamId);
  if (holder === undefined || holder.runs) return refusal;
  const rollback = "rollback:";
  const name = holderDreamId?.startsWith(rollback)
    ? ` for the rollback of dream ${holderDreamId.slice(rollback.length)}`
    : holderDreamId !== undefined
      ? ` for dream ${holderDreamId}`
      : "";
  refusal.message = `Store "${storeKey}" is still reserved${name}, which does not run here: it was stopped, or it runs on another machine or in another container. If it was stopped, a new dream or a rollback can start after ${holder.until}.`;
  Error.captureStackTrace?.(refusal, dreamLockRefusal); // the stack starts with the message
  return refusal;
}
