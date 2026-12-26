/**
 * Whether this person worked in a project folder before this release first ran: chats of earlier releases left a line for every turn in the Omega home,
 * with the folder and the time. Only the Omega home is read, never a file of the project, and whatever cannot be read says nothing.
 *
 * No `@omega/core` import: the chat fast start loads this before anything else.
 */
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { connectBaseHomeDir } from "./connect/store.js";
import { ownField } from "./own-fields.js";
/** The oldest lines are the first ones, so a very long file is read from its start. */
const MOST_BYTES = 32 * 1024 * 1024;
/** `inner` is `outer` or lies in it. */
export function isWithin(outer: string, inner: string): boolean {
  const relative = path.relative(outer, inner);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}
/** Enough for the first lines of a file: a line is a few hundred bytes, a very long one some thousands. */
const FIRST_BYTES = 256 * 1024;
const PERSON = /(\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([^\\/\s:"']+)/gu;
/** A path as those lines have it: they do not name the person. */
const withoutPerson = (folder: string): string => folder.replace(PERSON, "~");
/** So many characters of a path a line holds at most; one that was cut ends in `…`. */
const MOST_OF_A_PATH = 320;
/**
 * From when on (ms) a line with the path `name` is about the folder at `real`, whose real path that is: the name is followed to the folder it leads to
 * today, from the time on that its newest link was made. Undefined when that is another folder, or when the name can mean more than one.
 */
function namesFrom(name: string, real: string): number | undefined {
  if (name.length === MOST_OF_A_PATH && name.endsWith("…"))
    return isOnlyProjectCutAs(name.slice(0, -1), real) ? 0 : undefined;
  for (const home of personHomes()) {
    const written = withoutPerson(home);
    if (written === home || !isWithin(written, name)) continue;
    const at = `${home}${name.slice(written.length)}`;
    if (existsSync(at)) return leadsTo(at, real, home);
  }
  if (path.isAbsolute(name) && existsSync(name)) return leadsTo(name, real);
  return name === withoutPerson(real) && isInOnlyOneHome(real) ? 0 : undefined;
}
function personHomes(): readonly string[] {
  const home = homedir();
  try {
    return [...new Set([home, realpathSync.native(home)])];
  } catch {
    return [home];
  }
}
function leadsTo(at: string, real: string, home?: string): number | undefined {
  return realpathSync.native(at) === real ? newestLinkTo(at, home) : undefined;
}
/** When the newest link on the way from `start` to `at` was made (ms); 0 without one. */
function newestLinkTo(at: string, start?: string, left = 40): number {
  const above = path.dirname(at);
  if (above === at || at === start) return 0;
  if (left === 0) return Number.POSITIVE_INFINITY;
  const info = lstatSync(at);
  const higher = newestLinkTo(above, start, left);
  if (!info.isSymbolicLink()) return higher;
  const target = path.resolve(realpathSync.native(above), readlinkSync(at));
  // On Windows a copied link keeps its change time.
  const made =
    process.platform === "win32" ? Math.max(info.ctimeMs, info.birthtimeMs) : info.ctimeMs;
  return Math.max(higher, made, newestLinkTo(target, undefined, left - 1));
}
/** Whether no other person's home has a folder that a line would name as it names `folder`. */
function isInOnlyOneHome(folder: string): boolean {
  const [person, another] = [...folder.matchAll(PERSON)];
  if (person === undefined || another !== undefined) return false;
  const [whole, homes = ""] = person;
  const top = folder.slice(0, person.index);
  const rest = folder.slice(person.index + whole.length);
  const places = homes.startsWith("/") ? ["/home/", "/Users/"] : [homes];
  return places.every((place) =>
    (readdirIfThere(`${top}${place}`) ?? []).every((name) => {
      const tail = name.replace(/^[^\s:"']+/u, ""); // a line leaves out a name up to its first space
      const same = `${top}${place}${name}${rest.slice(tail.length)}`;
      return !rest.startsWith(tail) || !existsSync(same) || realpathSync.native(same) === folder;
    }),
  );
}
/** Throws for a folder that is there and cannot be read. */
function readdirIfThere(directory: string): readonly string[] | undefined {
  return existsSync(directory) ? readdirSync(directory) : undefined;
}
/** So many folders are looked through to find another project under a cut path. */
const MOST_FOLDERS = 5_000;
/** Whether `real` is the only project whose path a line would cut to `cut`. */
function isOnlyProjectCutAs(cut: string, real: string): boolean {
  const written = withoutPerson(real);
  if (!written.startsWith(cut)) return false;
  if (written !== real && !personHomes().some((home) => isWithin(home, real))) return false;
  const start = real.slice(0, real.length - (written.length - cut.length));
  const above = start.slice(0, start.lastIndexOf(path.sep) + 1);
  const folders = readdirSync(above, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && `${above}${entry.name}`.startsWith(start))
    .map((entry) => `${above}${entry.name}`);
  for (const folder of folders) {
    if (folders.length > MOST_FOLDERS) return false;
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name === ".omega" && folder !== real) return false;
      if (entry.isDirectory()) folders.push(path.join(folder, entry.name));
    }
  }
  return true;
}
/** The paths in `text` that are about the folder at `real`, each with the time from which it is ({@link namesFrom}). */
function namesOf(real: string, text: string): ReadonlyMap<string, number> {
  const written = new Set(
    [...text.matchAll(/"workspace":("(?:[^"\\]|\\.)*")/gu)].map(([, name]) => name),
  );
  const names = new Map<string, number>();
  for (const one of written) {
    try {
      const name = JSON.parse(one ?? "") as string;
      const from = namesFrom(name, real);
      if (from !== undefined) names.set(name, from);
    } catch {
      // Damaged, or a folder on the way cannot be read: it cannot be told which one is meant.
    }
  }
  return names;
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
function startOf(file: string, most = MOST_BYTES): string {
  const open = openSync(file, constants.O_RDONLY | WITHOUT_WAITING);
  try {
    const info = fstatSync(open);
    if (!info.isFile()) return "";
    const bytes = Buffer.alloc(Math.min(info.size, most));
    return bytes.toString("utf8", 0, readSync(open, bytes, 0, bytes.length, 0));
  } finally {
    closeSync(open);
  }
}
/** Whether a line from before `end`, and not from before `start`, has one of the paths `folders`, from the time (ms) on that each counts from. Lines are only ever added, so the first later one ends the search. */
function namesFolder(
  text: string,
  folders: ReadonlyMap<string, number>,
  end: number,
  start: number,
): boolean {
  if (folders.size === 0) return false; // so in most files, and no line has to be read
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
    if (
      time >= start &&
      time < end &&
      typeof workspace === "string" &&
      time >= (folders.get(workspace) ?? Number.POSITIVE_INFINITY)
    )
      return true;
  }
  return false;
}
/** Whether `line` is the one a chat turn leaves, from before `now` (ms). */
function isTurnBefore(line: string, now: number): boolean {
  try {
    const entry: unknown = JSON.parse(line);
    if (entry === null || typeof entry !== "object") return false;
    const [id, workspace, at] = ["id", "workspace", "timestamp"].map((name) =>
      ownField(entry, name),
    );
    return (
      typeof id === "string" &&
      typeof workspace === "string" &&
      typeof at === "string" &&
      Date.parse(at) < now
    );
  } catch {
    return false; // cut or damaged
  }
}
/**
 * Whether a chat ran on this Omega home before `now` (ms), in whatever folder. This release writes when it first ran before it adds such a line
 * (`trajectdb-bridge.ts`), so on a home without that record the line is an earlier release's. A file a link brings in from elsewhere does not count.
 */
export function chattedBefore(now: number, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const home = realpathSync.native(connectBaseHomeDir(env));
    return recordFiles(home).some((file) => {
      try {
        return (
          isWithin(home, realpathSync.native(file)) &&
          startOf(file, FIRST_BYTES)
            .split("\n")
            .some((line) => isTurnBefore(line, now))
        );
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}
/** Whether the Omega home says that this person worked in exactly `folder` before `end` (ms), and since `start`. Not when that home lies in the folder: it may have come with it. */
export function workedInBefore(
  folder: string,
  end: number,
  env: NodeJS.ProcessEnv = process.env,
  start = 0,
): boolean {
  try {
    const real = realpathSync.native(folder);
    const home = realpathSync.native(connectBaseHomeDir(env));
    if (isWithin(real, home)) return false;
    return recordFiles(home).some((file) => {
      try {
        if (isWithin(real, realpathSync.native(file))) return false;
        const text = startOf(file);
        return namesFolder(text, namesOf(real, text), end, start);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}
