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

/** The key file the store of `filePath` uses: beside the file a link leads to, else beside the name it was given. */
export function memoryKeyFile(filePath: string): string | undefined {
  const file = path.resolve(filePath);
  let real = file;
  try {
    real = realpathSync(file);
  } catch {
    // The memory file is not there yet.
  }
  return [`${real}.key`, `${file}.key`].find(
    (candidate) => lstatSync(candidate, { throwIfNoEntry: false }) !== undefined,
  );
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
  const line = keyLine(keyFile, folder);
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
  const line = keyLine(keyFile, folder);
  if (line === undefined || isOwnMemoryKey(keyFile, env, folder)) return;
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
  const holder = path.dirname(path.resolve(filePath));
  try {
    const folder = path.basename(holder) === ".omega" ? path.dirname(holder) : holder;
    if (!statSync(folder).isDirectory()) return true;
    accessSync(folder, constants.X_OK);
    return false;
  } catch (error) {
    return ["ENOTDIR", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "");
  }
}
