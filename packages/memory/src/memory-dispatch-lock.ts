import { mkdir, open, readdir, rename, rm, rmdir, symlink, unlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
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
    if (codeOf(error) !== "ENOTEMPTY") throw error;
    throw Object.assign(new Error("The memory dispatch lock is taken."), { code: "EEXIST" });
  }
}
/** Give back a lock that is a directory; one that is gone, or that somebody else holds now, is left as it is. */
export async function releaseLockDirectory(lock: string, owner: string): Promise<void> {
  // The name says whose it is, so this never takes the lock of another owner away.
  await unlink(path.join(lock, owner)).catch(unlessGone);
  await removeEmpty(lock);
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
