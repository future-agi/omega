/**
 * The keys of memories on a disk that gives every file the same rights (FAT, NTFS). Other users of the computer could read a key file beside such a
 * memory, so its key is kept in the person's Omega home: `memory-store-keys/<key id>.key`. A sealed memory names its key id, so the key is found again
 * when the disk is mounted somewhere else. `<hash of the memory's path>.first/<key id>` says which key was made, or copied here, for the memory at that
 * path; the command line opens a memory in a folder nobody trusts only with that one.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

/** A key id as a file name. The id comes out of a file that anybody may have written, so nothing else is ever put into a path. */
export const isKeyId = (id: string | undefined): id is string =>
  id !== undefined && /^[0-9a-f]{16}$/u.test(id);

/** `$OMEGA_HOME/memory-store-keys`, else in `~/.omega`. */
export function homeKeyFolder(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.OMEGA_HOME?.trim();
  return path.join(home ? path.resolve(home) : path.join(homedir(), ".omega"), "memory-store-keys");
}

export function homeKeyFile(id: string): string {
  if (!isKeyId(id)) throw new TypeError("A key id is 16 lowercase hex digits.");
  return path.join(homeKeyFolder(), `${id}.key`);
}

function syncFolder(folder: string): void {
  let opened: number | undefined;
  try {
    opened = openSync(folder, "r");
    fsyncSync(opened);
  } catch {
    // Not every system can do this for a folder.
  } finally {
    if (opened !== undefined) closeSync(opened);
  }
}

const besideName = (name: string): string =>
  `${name}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;

/** Puts the text of a key into the home, whole or not at all. Two writers of one id write the same key. */
export function writeHomeKey(id: string, text: string): string {
  const file = homeKeyFile(id);
  const folder = path.dirname(file);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = besideName(file);
  try {
    const opened = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(opened, `${text}\n`);
      fsyncSync(opened);
    } finally {
      closeSync(opened);
    }
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
  syncFolder(folder);
  return file;
}

/** The folder that says which key belongs to the memory at `store` (its real path). */
const claimOf = (store: string): string =>
  path.join(
    homeKeyFolder(),
    `${createHash("sha256").update(store).digest("hex").slice(0, 32)}.first`,
  );

/** The id of the key that the first save at `store` made, or undefined. */
export function claimedKeyId(store: string): string | undefined {
  const claim = claimOf(store);
  return existsSync(claim) ? readdirSync(claim).find(isKeyId) : undefined;
}

/**
 * Says that the memory at `store` has the key `id`. False when another process was first: a folder that is not empty is never replaced by a rename, on
 * any file system, so two processes that make the first memory at the same time agree on one key.
 */
export function claimKey(store: string, id: string): boolean {
  const claim = claimOf(store);
  const temp = besideName(claim);
  mkdirSync(temp, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(path.join(temp, id), "", { flag: "wx", mode: 0o600 });
    syncFolder(temp);
    renameSync(temp, claim);
  } catch (error) {
    rmSync(temp, { recursive: true, force: true });
    if (existsSync(claim)) return false;
    throw error;
  }
  syncFolder(path.dirname(claim));
  return true;
}

/** Takes back what {@link claimKey} said about `id`; another id that is there by now stays. */
export function dropClaim(store: string, id: string): void {
  const claim = claimOf(store);
  rmSync(path.join(claim, id), { force: true });
  try {
    rmdirSync(claim);
  } catch {
    // It is gone, or it names another key by now.
  }
}
