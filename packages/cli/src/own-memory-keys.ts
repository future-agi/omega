/**
 * The memory keys this user's Omega made in project folders: one SHA-256 per line in the Omega home, never the key itself. A key lies beside the memory
 * file it seals, so a project can bring both; a key named here did not come that way. This is a list of what Omega made, not a proof: it is not signed,
 * and whoever can write in the Omega home can add to it. No `@omega/core` import: the chat fast start loads this.
 */
import { createHash } from "node:crypto";
import {
  accessSync,
  appendFileSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { connectBaseHomeDir } from "./connect/store.js";
import { noteFirstStart } from "./first-start.js";

const OWN_KEYS_FILE = "memory-keys";
const LARGEST_KEY_FILE = 1_024;

/**
 * The key file the store of `filePath` uses: beside the file a link leads to, else beside the name it was given. One whose name is too long for the
 * system counts as there: it can be neither read nor made, so the memory cannot be opened.
 */
export function memoryKeyFile(filePath: string): string | undefined {
  const file = path.resolve(filePath);
  let real = file;
  try {
    real = realpathSync(file);
  } catch {
    // The memory file is not there yet.
  }
  return [`${real}.key`, `${file}.key`].find((candidate) => {
    try {
      return lstatSync(candidate, { throwIfNoEntry: false }) !== undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENAMETOOLONG") return true;
      throw error;
    }
  });
}

/** With `folder`, a line that counts only for the key in that project. */
function keyLine(keyFile: string, folder?: string): string | undefined {
  try {
    const info = lstatSync(keyFile);
    if (!info.isFile() || info.size > LARGEST_KEY_FILE) return undefined;
    const key = readFileSync(keyFile, "utf8").trim();
    return key === ""
      ? undefined
      : createHash("sha256")
          .update(
            `omega memory key\0${key}${folder === undefined ? "" : `\0${realpathSync(folder)}`}`,
          )
          .digest("hex");
  } catch {
    return undefined;
  }
}

function ownKeysPath(env: NodeJS.ProcessEnv): string {
  return path.join(connectBaseHomeDir(env), OWN_KEYS_FILE);
}

/** The keys this process noted, with the list they belong in: it knows them also when that list could not be written. */
const notedHere = new Set<string>();
/** Whether this user's Omega made the key in `keyFile`; with `folder`, whether it was noted for that project ({@link noteOwnMemoryKey}). */
export function isOwnMemoryKey(keyFile: string, env: NodeJS.ProcessEnv, folder?: string): boolean {
  return isNoted(keyLine(keyFile, folder), env);
}
function isNoted(line: string | undefined, env: NodeJS.ProcessEnv): boolean {
  if (line === undefined) return false;
  if (notedHere.has(`${ownKeysPath(env)}\0${line}`)) return true;
  try {
    return readFileSync(ownKeysPath(env), "utf8").split("\n").includes(line);
  } catch {
    return false;
  }
}

/** Writes down that this user's Omega made the key in `keyFile`. Never throws: a key that cannot be written down is known to this process only, and the next one waits for the trust of its folder. With `folder`, only for the project there: a key that git tracks also comes with every other copy. */
export function noteOwnMemoryKey(keyFile: string, env: NodeJS.ProcessEnv, folder?: string): void {
  note(keyLine(keyFile, folder), env);
}
function note(line: string | undefined, env: NodeJS.ProcessEnv): void {
  if (line === undefined || isNoted(line, env)) return;
  try {
    const file = ownKeysPath(env);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    appendFileSync(file, `${line}\n`, { mode: 0o600 }); // one short append: processes that write together do not cut each other's line
    noteFirstStart(env); // this may be what made the home
  } catch {
    // Not written down, then.
  }
  notedHere.add(`${ownKeysPath(env)}\0${line}`);
}
/** The line for a memory that lies at `place`, outside the project in `folder` that names it. */
function placeLine(place: string, folder: string): string | undefined {
  try {
    return createHash("sha256")
      .update(`omega memory place\0${realpathSync(folder)}\0${place}`)
      .digest("hex");
  } catch {
    return undefined;
  }
}
/** Whether this person shared the memory at `place` with the project in `folder` ({@link noteOwnMemoryPlace}). */
export function isOwnMemoryPlace(place: string, env: NodeJS.ProcessEnv, folder: string): boolean {
  return isNoted(placeLine(place, folder), env);
}
/** Writes down that they did, in the same list and with the same limits as {@link noteOwnMemoryKey}. */
export function noteOwnMemoryPlace(place: string, env: NodeJS.ProcessEnv, folder: string): void {
  note(placeLine(place, folder), env);
}
/** Whether the list can be written: when it cannot, a key that is not in it may still be the person's own. */
export function ownMemoryKeysCanBeNoted(env: NodeJS.ProcessEnv): boolean {
  try {
    let at = ownKeysPath(env);
    while (statSync(at, { throwIfNoEntry: false }) === undefined && path.dirname(at) !== at)
      at = path.dirname(at);
    accessSync(at, constants.W_OK);
    return at === ownKeysPath(env) || statSync(at).isDirectory();
  } catch {
    return false; // also for a home whose folder this user may not look into
  }
}

/**
 * Whether the folder a chat's memory is kept in is no folder, or one this user may not look into: there is no memory then, and none can be made. For a
 * project's own memory it is the project folder, so anything wrong with `.omega/` in a good one is no such case; for another file, the folder that holds
 * it. Neither is a folder that is not there yet.
 */
export function projectCannotBeOpened(filePath: string): boolean {
  try {
    const folder = memoryFolder(filePath);
    if (!statSync(folder).isDirectory()) return true;
    accessSync(folder, constants.X_OK);
    return false;
  } catch (error) {
    return ["ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}

/** The project a memory file belongs to when it lies in `.omega/`, else the folder that holds it. */
function memoryFolder(filePath: string): string {
  const holder = path.dirname(path.resolve(filePath));
  return path.basename(holder) === ".omega" ? path.dirname(holder) : holder;
}

/** The workspaces this process could not use. The chat has named each of them, with the cause (chat/workspace-root.ts). */
const unusableWorkspaces = new Set<string>();

export function noteUnusableWorkspace(root: string): void {
  unusableWorkspaces.add(path.resolve(root));
}

/** Whether a memory file is in a workspace the chat has named as one it cannot use: another line about its memory would say the same again. */
export function isInUnusableWorkspace(filePath: string): boolean {
  return unusableWorkspaces.has(memoryFolder(filePath));
}
