import { link, readFile, readlink, symlink, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { onceFileIsFree } from "./windows-open-file.js";

/**
 * The lock that names its owner in one step: a symbolic link whose target is the owner. Windows lets only administrators
 * create symbolic links, so there the lock is a file that holds the owner. It is written under another name and then linked
 * into place, so nobody sees a lock without its owner. Throws `EEXIST` when the lock is taken.
 */
export async function takeMemoryDispatchLock(owner: string, lock: string): Promise<void> {
  if (process.platform !== "win32") return await symlink(owner, lock);
  const staged = `${lock}.${randomUUID()}`;
  try {
    await writeFile(staged, owner, { encoding: "utf8", mode: 0o600, flag: "wx" });
    await onceFileIsFree(() => link(staged, lock));
  } finally {
    await onceFileIsFree(() => unlink(staged)).catch(() => undefined);
  }
}

/** The owner a lock names, as `readlink` reads it; on Windows also from a lock file (an older release run as administrator left a link). */
export async function readMemoryDispatchOwner(lock: string): Promise<string> {
  try {
    return await readlink(lock);
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code === "ENOENT")
      throw error;
    let owner = "";
    // Windows also refuses to open a file that its owner is removing at this moment.
    await onceFileIsFree(async () => void (owner = await readFile(lock, "utf8")));
    return owner;
  }
}
