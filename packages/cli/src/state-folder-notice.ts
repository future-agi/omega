/**
 * What is said when Omega cannot write in a folder it keeps its state in: the cause in plain words, and the command that repairs it. A chat goes on
 * without the folder, as in 1.x, so the line is the only sign that something is not kept.
 *
 * No `@omega/core` import: the chat fast start reads this before it loads anything else.
 */
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readlinkSync,
  type Stats,
  statfsSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { printableLine } from "./chat/terminal-text-sanitizer.js";
import { connectBaseHomeDir } from "./connect/store.js";

export interface FolderTrouble {
  /** Continues "Omega cannot save in <folder>: ". */
  readonly cause: string;
  /** What the person can do about it, with a command in backticks and no full stop; undefined when only another folder helps. */
  readonly repair?: string;
}

/** Files of the Omega home that a start with sudo leaves to root although the folder is still the person's. */
const HOME_FILES = [
  "connect.json",
  "directory-trust.key",
  path.join("directory-trust", "decisions.json"),
  "mcp-servers.json",
];

/** Why nothing can be saved in `folder`, which `shown` names in a shell command; undefined when it can. Nothing is written to find out. */
export function folderTrouble(
  folder: string,
  shown: string = shellWord(folder),
  uid: number | undefined = process.getuid?.(),
): FolderTrouble | undefined {
  let info: Stats;
  try {
    info = statSync(folder);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return missingFolderTrouble(folder);
    return refusal(error, path.dirname(folder), undefined, uid);
  }
  if (!info.isDirectory())
    return {
      cause: "a file is in the place of the folder",
      repair: `Move it away: \`mv ${shown} ${shown}.old\``,
    };
  try {
    accessSync(folder, constants.W_OK | constants.X_OK);
  } catch (error) {
    return refusal(error, folder, shown, uid);
  }
  return isFull(folder)
    ? { cause: "the disk is full", repair: `Make room on the disk that \`df -h ${shown}\` shows` }
    : undefined;
}

function missingFolderTrouble(folder: string): FolderTrouble | undefined {
  if (isThere(folder))
    return {
      cause: `it is a link to ${printableLine(readlinkSync(folder))}, which is not there`,
      repair: "Bring that folder back, or remove the link",
    };
  let above = path.dirname(folder);
  while (!existsSync(above) && path.dirname(above) !== above) above = path.dirname(above);
  try {
    if (statSync(above, { throwIfNoEntry: false })?.isDirectory() === false)
      return { cause: "a file is in the place of a folder above it" }; // Windows says only that the path is not there
    accessSync(above, constants.W_OK | constants.X_OK);
    if (!isFull(above)) return undefined;
    return {
      cause: `it is not there and cannot be made in ${printableLine(above)} (the disk is full)`,
      repair: `Make room on the disk that \`df -h ${shellWord(above)}\` shows`,
    };
  } catch (error) {
    const { cause } = refusal(error, above, undefined, process.getuid?.());
    return { cause: `it is not there and cannot be made in ${printableLine(above)} (${cause})` };
  }
}

/** The trouble behind the system's `error` about `folder`; `shown` is undefined for a folder that is not Omega's to change. */
function refusal(
  error: unknown,
  folder: string,
  shown: string | undefined,
  uid: number | undefined,
): FolderTrouble {
  const code = codeOf(error);
  if (code === "EROFS") return { cause: "its disk is read-only" };
  if (code === "ENOTDIR") return { cause: "a file is in the place of a folder above it" };
  if (code === "ELOOP") return { cause: "its links lead in a circle" };
  if (code !== "EACCES" && code !== "EPERM") return { cause: `the system refused it (${code})` };
  if (uid === undefined || shown === undefined) return { cause: "your user may not write there" };
  const owner = ownerOf(folder);
  if (owner === uid)
    return {
      cause: "your user may not write there",
      repair: `Allow it: \`chmod -R u+rwX ${shown}\``,
    };
  if (owner !== 0) return { cause: "it belongs to another user" }; // a colleague's; not to be taken from them
  return {
    cause: "it belongs to root, which happens when omega was once started with sudo",
    repair: `Make it yours again: \`sudo chown -R "$(id -u)" ${shown}\``,
  };
}

/** Why Omega cannot save in its home, and how that folder is `shown` in a command; undefined when it can. */
export function omegaHomeTrouble(
  env: NodeJS.ProcessEnv = process.env,
  uid: number | undefined = process.getuid?.(),
): (FolderTrouble & { readonly shown: string }) | undefined {
  const shown = homeIsChosen(env) ? '"$OMEGA_HOME"' : "~/.omega";
  const home = connectBaseHomeDir(env);
  const trouble = folderTrouble(home, shown, uid) ?? filesOfAnother(home, shown, uid);
  return trouble === undefined ? undefined : { ...trouble, shown };
}

const homeIsChosen = (env: NodeJS.ProcessEnv): boolean => (env.OMEGA_HOME?.trim() ?? "") !== "";

/** The one line a chat says at its start when it cannot save in the Omega home; undefined when it can. */
export function omegaHomeNotice(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const trouble = omegaHomeTrouble(env);
  if (trouble === undefined) return undefined;
  const repair = trouble.repair ?? "Set OMEGA_HOME to a folder you can write to";
  return `omega chat: Omega cannot save in its folder ${homeIsChosen(env) ? printableLine(connectBaseHomeDir(env)) : trouble.shown}: ${trouble.cause}. Changed settings, sign-ins and trust answers are gone when it ends. ${repair}.`;
}

/**
 * What repairs the folder in which `failedPath` could not be written: the project's `.omega`, else the first closed folder below it, else the rights of
 * that file; after a start with sudo it is seldom the only one, so the command is for all of `.omega`. Undefined when only another place helps.
 */
export function repairForPath(
  failedPath: string,
  uid: number | undefined = process.getuid?.(),
): string | undefined {
  const folders: string[] = [];
  for (let at = path.resolve(failedPath); path.dirname(at) !== at; at = path.dirname(at)) {
    folders.unshift(at);
    if (path.basename(at) === ".omega") break;
  }
  const first = path.basename(folders[0] ?? "") === ".omega" ? folders : folders.slice(-1);
  for (const folder of first) {
    if (!isThere(folder)) return undefined;
    const trouble =
      folder === folders[0]
        ? folderTrouble(folder, shellWord(folder), uid)
        : (closedFileTrouble(folder, shellWord(folders[0]!), uid) ??
          folderTrouble(folder, shellWord(folder), uid));
    if (trouble !== undefined) return trouble.repair;
  }
  return undefined;
}

/** Why the file `entry` cannot be read or written, with the repair of the folder `shown`; undefined for anything else. */
function closedFileTrouble(
  entry: string,
  shown: string,
  uid: number | undefined,
): FolderTrouble | undefined {
  try {
    if (!lstatSync(entry).isFile()) return undefined;
    accessSync(entry, constants.R_OK | constants.W_OK);
    return undefined;
  } catch (error) {
    return refusal(error, entry, shown, uid);
  }
}

/** Whether something is at `entry`, also a link that leads nowhere. Not when a file is in the place of a folder above it, or that one is closed. */
function isThere(entry: string): boolean {
  try {
    return lstatSync(entry, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

function filesOfAnother(
  home: string,
  shown: string,
  uid: number | undefined,
): FolderTrouble | undefined {
  if (uid === undefined || uid === 0) return undefined;
  const closed = HOME_FILES.find((name) => {
    try {
      accessSync(path.join(home, name), constants.R_OK | constants.W_OK);
      return false;
    } catch (error) {
      return codeOf(error) !== "ENOENT" && ownerOf(path.join(home, name)) === 0;
    }
  });
  return closed === undefined
    ? undefined
    : {
        cause: `${closed} in it belongs to root, which happens when omega was once started with sudo`,
        repair: `Make it yours again: \`sudo chown -R "$(id -u)" ${shown}\``,
      };
}

/** The user `entry` belongs to; for one in a folder this user may not look into, the owner of that folder. */
function ownerOf(entry: string): number | undefined {
  try {
    return lstatSync(entry).uid;
  } catch {
    return path.dirname(entry) === entry ? undefined : ownerOf(path.dirname(entry));
  }
}

function isFull(folder: string): boolean {
  try {
    const { blocks, bavail } = statfsSync(folder);
    return blocks > 0 && bavail === 0;
  } catch {
    return false;
  }
}

const codeOf = (error: unknown): string =>
  (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown error";

/** A path as one word of a shell command; `that folder` for a name with hidden characters. */
function shellWord(folder: string): string {
  if (printableLine(folder) !== folder) return "that folder";
  if (/^[\w@%+=:,./\\-]+$/u.test(folder)) return folder;
  return process.platform === "win32" ? `"${folder}"` : `'${folder.split("'").join("'\\''")}'`;
}
