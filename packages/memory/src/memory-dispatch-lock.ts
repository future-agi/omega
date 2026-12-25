import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  readlink,
  rename,
  rm,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as waitForMemoryDispatchTurn } from "node:timers/promises";
import { ownCopy } from "./internal/own-fields.js";
/**
 * The dispatch lock of a store names its owner in one step: it is a symbolic link whose target is the owner. A disk that has no symbolic links (FAT,
 * exFAT) has a directory there instead, which holds one empty file with the owner as its name. It is made under another name and moved into place, and
 * nothing can be moved over a directory that holds a file, so there too nobody sees a lock without its owner.
 */
const NO_SYMBOLIC_LINKS = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);
const codeOf = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;
/** Throws `EEXIST` when the lock is taken. */
export async function takeMemoryDispatchLock(owner: string, lock: string): Promise<void> {
  try {
    return await symlink(owner, lock);
  } catch (error) {
    if (process.platform === "win32" || !NO_SYMBOLIC_LINKS.has(codeOf(error) ?? "")) throw error;
  }
  const staged = `${lock}.${randomUUID()}`;
  await mkdir(staged, { mode: 0o700 });
  try {
    await (await open(path.join(staged, owner), "wx", 0o600)).close();
    await rename(staged, lock);
  } catch (error) {
    await rm(staged, { recursive: true, force: true });
    // Releases from 1.9.4 on put a file there on such a disk, and that one is held too.
    if (codeOf(error) !== "ENOTEMPTY" && codeOf(error) !== "ENOTDIR") throw error;
    throw Object.assign(new Error("The memory dispatch lock is taken."), { code: "EEXIST" });
  }
}
/** Give back a lock that is a directory; one that is gone, or that somebody else holds now, is left as it is. */
export async function releaseLockDirectory(lock: string, owner: string): Promise<void> {
  // The name says whose it is, so this never takes the lock of another owner away.
  await unlink(path.join(lock, owner)).catch(unlessGone);
  await removeEmpty(lock);
}
/** The owner that a lock directory names, or `""`. */
export async function lockDirectoryOwner(lock: string): Promise<string> {
  const names = await readdir(lock).catch(() => []);
  return names.length === 1 ? names[0]! : "";
}
/** Remove a lock directory whose owner is dead, or that a process stopped while it gave it back. Whether the lock is free now. */
export async function reapLockDirectory(
  lock: string,
  isDead: (owner: string) => boolean,
): Promise<boolean> {
  let owners: string[];
  try {
    owners = await readdir(lock);
  } catch (error) {
    if (codeOf(error) === "ENOTDIR") return false; // a file somebody else put there
    unlessGone(error);
    return true;
  }
  if (!owners.every(isDead)) return false;
  for (const owner of owners) await unlink(path.join(lock, owner)).catch(unlessGone);
  return removeEmpty(lock);
}
async function removeEmpty(lock: string): Promise<boolean> {
  try {
    await rmdir(lock);
  } catch (error) {
    if (codeOf(error) === "ENOTEMPTY" || codeOf(error) === "ENOTDIR") return false; // taken again meanwhile
    unlessGone(error);
  }
  return true;
}
function unlessGone(error: unknown): void {
  if (codeOf(error) !== "ENOENT") throw error;
}
/** Only proven death of a process of this host and PID namespace counts, never age or a failed lookup. */
export function isDeadMemoryDispatchOwner(owner: string, domain: string | undefined): boolean {
  const match = /^omega-memory-dispatch-v1-([a-f0-9]{16})-(\d+)-[a-f0-9-]{36}$/.exec(owner);
  if (match === null || domain === undefined || match[1] !== domain) return false;
  const pid = Number(match[2]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return codeOf(error) === "ESRCH";
  }
}

/** Codes a hard link fails with where the file system has none, or while Windows still removes the lease just released. */
const LEASE_LINK_REFUSED: ReadonlySet<string> = new Set([
  "EPERM",
  "EACCES",
  "EBUSY",
  "ENOTSUP",
  "EOPNOTSUPP",
  "ENOSYS",
  "EISDIR",
  "EMLINK",
]);

/**
 * Takes the lease on Windows, and the claims of a clean-up everywhere, or throws `EEXIST` when it is held. The lease is a symbolic link whose text names its owner. Windows
 * lets an ordinary account make none, and FAT has none (`EPERM`): there it is a file with the same text, put at the
 * lease's name by a hard link, so a reader sees no file or the whole text. On Windows the symbolic link is not even
 * tried: while it is refused an empty file has the name, and it stays there when this process is killed at that instant.
 */
export async function takeMemoryDispatchLease(owner: string, lock: string): Promise<void> {
  if (process.platform !== "win32")
    try {
      await symlink(owner, lock);
      return;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "EPERM") throw cause;
    }
  const written = `${lock}.${randomUUID()}.tmp`;
  try {
    await writeFile(written, owner, ownCopy({ flag: "wx", mode: 0o600 }));
    try {
      await link(written, lock);
      return;
    } catch (cause) {
      if (!LEASE_LINK_REFUSED.has((cause as NodeJS.ErrnoException).code ?? "")) throw cause;
    }
    try {
      await writeFile(lock, owner, ownCopy({ flag: "wx", mode: 0o600 }));
    } catch (cause) {
      // This directory just took a file, so a refused name is a lease on its way out: wait for it as for a held one.
      if (["EPERM", "EACCES", "EBUSY"].includes((cause as NodeJS.ErrnoException).code ?? ""))
        throw Object.assign(new Error("The memory dispatch lease is held.", { cause }), {
          code: "EEXIST",
        });
      throw cause;
    }
  } finally {
    await unlink(written).catch(() => undefined);
  }
}

/** The text that names the lease's owner, `""` when it cannot be told; throws `ENOENT` when nobody holds the lease. */
export async function readMemoryDispatchOwner(lock: string): Promise<string> {
  try {
    return await readlink(lock);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw cause;
  }
  try {
    return await readFile(lock, ownCopy({ encoding: "utf8" as const }));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw cause;
    return "";
  }
}

/** Runs a removal once: `false` when it was refused, which Windows does while another program (a scanner, a backup) has the file open. */
export async function removedUnlessRefused(remove: () => Promise<void>): Promise<boolean> {
  try {
    await remove();
    return true;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code ?? "";
    if (code === "ENOENT") return true;
    if (["EPERM", "EACCES", "EBUSY"].includes(code)) return false;
    throw cause;
  }
}

/** Removes `owner`'s lease, never another's. `false` when it may still be there because it could not be read or removed. */
export async function removeMemoryDispatchLease(lock: string, owner: string): Promise<boolean> {
  let holder: string;
  try {
    holder = await readMemoryDispatchOwner(lock);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw cause;
  }
  // Off Windows a disk without symbolic links has a directory here, which names its owner inside.
  if (
    holder === "" &&
    process.platform !== "win32" &&
    (await stat(lock).catch(() => undefined))?.isDirectory() === true
  )
    return await removedUnlessRefused(() => releaseLockDirectory(lock, owner));
  if (holder !== owner) return holder !== "";
  return await removedUnlessRefused(() => unlink(lock));
}

/** Leases whose turn is over but whose removal was refused, by the path that names the lock, not by a held directory's. Whoever deletes the entry here holds that lease. */
const LEFT_MEMORY_DISPATCH_LEASES = new Map<string, { readonly owner: string }>();

/** Takes a lease that this process has finished with but could not remove; the text of its owner, or `undefined`. */
export async function takeBackMemoryDispatchLease(
  lock: string,
  named: string,
): Promise<string | undefined> {
  const left = LEFT_MEMORY_DISPATCH_LEASES.get(named);
  if (left === undefined) return undefined;
  const holder =
    (await readMemoryDispatchOwner(lock).catch(() => "")) || (await lockDirectoryOwner(lock));
  // Checked and taken in one step after the read: the entry is gone when the background removal has the lease.
  return holder === left.owner &&
    LEFT_MEMORY_DISPATCH_LEASES.get(named) === left &&
    LEFT_MEMORY_DISPATCH_LEASES.delete(named)
    ? holder
    : undefined;
}

/**
 * Ends a turn. A refused removal never fails or holds up the finished save for long: after `patienceMs` the lease is left to
 * the next turn of this process, and removed in the background as soon as that is allowed, so other processes get theirs.
 */
export async function releaseMemoryDispatchTurn(
  lock: string,
  owner: string,
  patienceMs: number,
  named: string,
): Promise<void> {
  const deadline = performance.now() + patienceMs;
  while (!(await removeMemoryDispatchLease(lock, owner))) {
    if (performance.now() < deadline) {
      await waitForMemoryDispatchTurn(10);
      continue;
    }
    const left = { owner };
    LEFT_MEMORY_DISPATCH_LEASES.set(named, left);
    void removeLeftMemoryDispatchLease(named, left).catch(() => undefined);
    return;
  }
}

/** Ends when the lease is gone or a later turn took it back. Never keeps the process alive. */
async function removeLeftMemoryDispatchLease(
  lock: string,
  left: { readonly owner: string },
): Promise<void> {
  for (;;) {
    await waitForMemoryDispatchTurn(250, undefined, ownCopy({ ref: false }));
    if (LEFT_MEMORY_DISPATCH_LEASES.get(lock) !== left) return;
    LEFT_MEMORY_DISPATCH_LEASES.delete(lock);
    if (await removeMemoryDispatchLease(lock, left.owner)) return;
    LEFT_MEMORY_DISPATCH_LEASES.set(lock, left);
  }
}
