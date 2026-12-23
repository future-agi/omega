/**
 * Whether this person worked in a project folder before this release first ran: chats of earlier releases left a line for every turn in the Omega home,
 * with the folder and the time. Only the Omega home is read, never a file of the project, and whatever cannot be read says nothing.
 *
 * No `@omega/core` import: the chat fast start loads this before anything else.
 */
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { connectBaseHomeDir } from "./connect/store.js";
import { ownField } from "./own-fields.js";
/** The oldest lines are the first ones, so a very long file is read from its start. */
const MOST_BYTES = 32 * 1024 * 1024;
/** `inner` is `outer` or lies in it. */
function isWithin(outer: string, inner: string): boolean {
  const relative = path.relative(outer, inner);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
/** A path as those lines have it: they do not name the person. */
function withoutPerson(folder: string): string {
  return folder
    .replace(/(?:\/Users\/|\/home\/)[^/\s:"']+/gu, "~")
    .replace(/[A-Za-z]:\\Users\\[^\\/\s:"']+/gu, "~");
}
/** `folder` as its lines have it, or undefined when such a line could be about another person's folder. */
function recordedAs(folder: string, personHome: string): string | undefined {
  const recorded = withoutPerson(folder);
  if (recorded === folder) return folder;
  const home = withoutPerson(personHome);
  return home !== personHome &&
    isWithin(personHome, folder) &&
    recorded === `${home}${folder.slice(personHome.length)}`
    ? recorded
    : undefined;
}
function namesIn(directory: string): readonly string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}
/** The files with those lines: of every profile, and of every `--user`. */
function recordFiles(home: string): readonly string[] {
  const profiles = path.join(home, "profiles");
  return [home, ...namesIn(profiles).map((name) => path.join(profiles, name))].flatMap((own) => {
    const users = path.join(own, "trajectories", "users");
    return [
      path.join(own, "trajectories", "trajectories.jsonl"),
      ...namesIn(users).map((name) => path.join(users, name)),
    ];
  });
}
/** The open of a named pipe would wait for a writer; with this it returns, and a pipe is no file to read. */
const WITHOUT_WAITING = process.platform === "win32" ? 0 : constants.O_NONBLOCK;
function startOf(file: string): string {
  const open = openSync(file, constants.O_RDONLY | WITHOUT_WAITING);
  try {
    const info = fstatSync(open);
    if (!info.isFile()) return "";
    const bytes = Buffer.alloc(Math.min(info.size, MOST_BYTES));
    return bytes.toString("utf8", 0, readSync(open, bytes, 0, bytes.length, 0));
  } finally {
    closeSync(open);
  }
}
/** Whether a line from before `end` names one of `folders`. Lines are only ever added, so the first later one ends the search. */
function namesFolder(text: string, folders: ReadonlySet<string>, end: number): boolean {
  // Most files do not name the folder at all, and that is known without reading each line.
  const asWritten = sameName(text);
  if (![...folders].some((folder) => asWritten.includes(sameName(JSON.stringify(folder)))))
    return false;
  for (const line of text.split("\n")) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // cut or damaged
    }
    if (entry === null || typeof entry !== "object") continue;
    const at = ownField(entry, "timestamp");
    const time = typeof at === "string" ? Date.parse(at) : Number.NaN;
    if (time >= end) return false;
    const workspace = ownField(entry, "workspace");
    if (time < end && typeof workspace === "string" && folders.has(sameName(workspace)))
      return true;
  }
  return false;
}
const sameName = (folder: string): string =>
  process.platform === "win32" ? folder.toLowerCase() : folder;
/** Whether the Omega home says that this person worked in exactly `folder` before `end` (ms). Not when that home lies in the folder: it may have come with it. */
export function workedInBefore(
  folder: string,
  end: number,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const real = realpathSync.native(folder);
    const home = realpathSync.native(connectBaseHomeDir(env));
    if (isWithin(real, home)) return false;
    // The two differ for a drive letter that stands for a network folder: the lines have the letter.
    const folders = new Set(
      [
        recordedAs(real, realpathSync.native(homedir())),
        recordedAs(realpathSync(folder), realpathSync(homedir())),
      ].flatMap((name) => (name === undefined ? [] : [sameName(name)])),
    );
    if (folders.size === 0) return false;
    return recordFiles(home).some((file) => {
      try {
        return (
          !isWithin(real, realpathSync.native(file)) && namesFolder(startOf(file), folders, end)
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}
