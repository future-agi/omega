/**
 * When this release first ran on an Omega home that an earlier release had already used. An upgrade asks it to tell a project file that was there
 * before from one that arrived later. "Not known" is always the answer that grants nothing: no record, a home this release made, a clock that jumped,
 * a home that cannot be written. An earlier release's home is older than this program, or holds a chat of before: a home that was copied to a new
 * computer or mounted in a container can be younger than the program, and some file systems do not say when a folder was made.
 *
 * No `@omega/core` import: the chat fast start loads this before anything else.
 */
import { randomUUID } from "node:crypto";
import {
  type Stats,
  existsSync,
  linkSync,
  lstatSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { connectBaseHomeDir } from "./connect/store.js";
import { chattedBefore, isWithin, workedInBefore } from "./earlier-work.js";
import { ownField } from "./own-fields.js";

const FIRST_START_FILE = "first-start.json";

/** The one record of a home, shared by its profiles. */
export function firstStartPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectBaseHomeDir(env), FIRST_START_FILE);
}

/** When this program's own file was put on the disk. On Windows a copied file is newer than its change time. */
function installedAtMs(): number {
  const { ctimeMs, birthtimeMs } = statSync(fileURLToPath(import.meta.url));
  return Math.max(ctimeMs, birthtimeMs);
}

/** The records of homes that were not there when this process started: this release makes those itself. */
const madeHere = new Map<string, NodeJS.ProcessEnv>();

/**
 * Writes the record on the first start of a release that has it, and never again. A home that does not exist is not created: it gets its record when a
 * folder's trust is saved in it, at the latest when this process ends, so that a later release does not take it for an older one's. The file appears
 * whole or not at all, and of two processes that start together the first one wins. Never throws: without a record the answer stays "not known".
 */
export function noteFirstStart(
  env: NodeJS.ProcessEnv = process.env,
  times: { readonly now?: number; readonly installedAt?: number } = {},
): void {
  let temporary: string | undefined;
  try {
    const file = firstStartPath(env);
    const home = path.dirname(file);
    if (existsSync(file)) return;
    if (!existsSync(home)) {
      if (madeHere.size === 0)
        process.once("exit", () => [...madeHere.values()].forEach((own) => noteFirstStart(own)));
      madeHere.set(file, env);
      return;
    }
    const createdAt = statSync(home).birthtimeMs; // 0 where the file system does not keep it
    const now = times.now ?? Date.now();
    const earlierHome =
      !madeHere.has(file) &&
      ((createdAt > 0 && createdAt < (times.installedAt ?? installedAtMs())) ||
        chattedBefore(now, env));
    const at = new Date(now).toISOString();
    const text = `${JSON.stringify({ version: 1, at, earlierHome })}\n`;
    temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    try {
      linkSync(temporary, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return; // another process was first
      // A disk without hard links. A half-written record says "not known", and without any the chats of this release would look like an earlier one's.
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    }
  } catch {
    // Not known, then.
  } finally {
    if (temporary !== undefined) {
      try {
        unlinkSync(temporary);
      } catch {
        // It was not written.
      }
    }
  }
}

/** {@link noteFirstStart} before a chat line goes into `file`, whose folder is there. Only a line in the home says something about it ({@link chattedBefore}). */
export function noteFirstStartBefore(file: string, env: NodeJS.ProcessEnv): void {
  const within = (at: string): boolean => {
    try {
      return isWithin(realpathSync.native(connectBaseHomeDir(env)), realpathSync.native(at));
    } catch {
      return false; // no home, or no such file yet
    }
  };
  if (within(path.dirname(file)) || within(file)) noteFirstStart(env);
}

/** The time (ms) of this release's first start on a home an earlier release had used, or undefined when that is not known. Writes nothing. */
export function earlierReleaseEnd(
  env: NodeJS.ProcessEnv = process.env,
  now: number = Date.now(),
): number | undefined {
  try {
    const record: unknown = JSON.parse(readFileSync(firstStartPath(env), "utf8"));
    if (record === null || typeof record !== "object") return undefined;
    if (ownField(record, "version") !== 1 || ownField(record, "earlierHome") !== true)
      return undefined;
    const at = ownField(record, "at");
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    return Number.isFinite(time) && time <= now ? time : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether `file`, in a project's `.omega/`, is a regular file of this person that nobody replaced or changed since an earlier release ran here. It reads
 * the change time (ctime), which the system sets itself; the modification time comes out of an archive as its maker wrote it, so it only speaks against
 * a file: on FAT and exFAT, where the change time never moves, it is what an edit leaves behind. A disk that is only attached brings its old times too,
 * so they say enough on the disk of the Omega home; on another one the person must also have worked in that project.
 */
export function unchangedSinceEarlierRelease(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
  stat: (
    file: string,
  ) => Pick<Stats, "isFile" | "ctimeMs" | "mtimeMs" | "birthtimeMs" | "dev"> = lstatSync,
): boolean {
  const end = earlierReleaseEnd(env);
  if (end === undefined) return false;
  try {
    const real = path.join(realpathSync.native(path.dirname(file)), path.basename(file));
    const info = stat(real);
    if (!info.isFile() || !(info.ctimeMs > 0 && info.ctimeMs < end) || !(info.mtimeMs < end))
      return false;
    // On Windows a copy keeps the change time of its source.
    if (process.platform === "win32" && !(info.birthtimeMs < end)) return false;
    // A copy can keep the creation time of a file too, but not that of the folder it lies in (0 where the file system does not keep it).
    const folder = stat(path.dirname(real));
    if (!(folder.birthtimeMs < end)) return false;
    const home = realpathSync.native(connectBaseHomeDir(env));
    if (folder.dev === stat(home).dev && timesCountOnDiskOf(home, real, info.birthtimeMs))
      return true;
    const project = projectOf(real);
    return project !== undefined && workedInBefore(project, end, env);
  } catch {
    return false;
  }
}
/**
 * Whether this person worked, before this release first ran, in the project whose `.omega/` really holds `file`, or in the one it is named in, whose
 * `.omega` can be a link of theirs.
 */
export function workedInItsProjectBefore(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const end = earlierReleaseEnd(env);
  if (end === undefined) return false;
  try {
    const real = path.join(realpathSync.native(path.dirname(file)), "file");
    return [real, path.resolve(file)].some((at) => {
      const project = projectOf(at);
      return project !== undefined && workedInBefore(project, end, env);
    });
  } catch {
    return false;
  }
}
/** The folder whose `.omega/` holds `file`. */
function projectOf(file: string): string | undefined {
  for (let at = path.dirname(file); at !== path.dirname(at); at = path.dirname(at))
    if (path.basename(at) === ".omega") return path.dirname(at);
  return undefined;
}
/**
 * On Windows two disks can have the same number, so the drive must be the same too. FAT and exFAT have no change time and give one fixed date in the
 * past; they keep the creation time in hundredths of a second, NTFS much finer. On a network drive another computer's clock wrote it.
 */
function timesCountOnDiskOf(home: string, file: string, createdAt: number): boolean {
  if (process.platform !== "win32") return true;
  const drive = path.parse(file).root.toLowerCase();
  return (
    drive === path.parse(home).root.toLowerCase() &&
    !drive.startsWith("\\\\") &&
    createdAt % 10 !== 0
  );
}
