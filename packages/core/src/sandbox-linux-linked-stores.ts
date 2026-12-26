/**
 * The places credential stores were found at through a link, kept for later sessions. A command that may write in the home can
 * remove such a link, and only the link said where the store is. The list is one file in Omega's own folder, which no command
 * sees: one path a line, as a JSON string. Nothing here stops a command: what cannot be read or kept is a `problem` for the report.
 */
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  isNotThere,
  LinuxPathUnsettledError,
  linuxStorePlaces,
  lookUntilSettled,
  lookUpLinuxPath,
  type LinuxPathLookup,
} from "./sandbox-linux-hidden-folders.js";
/** The name of the list in Omega's own folder. */
export const LINUX_LINKED_STORES_FILE = "linked-credential-stores.jsonl";
/** The most places kept. None is dropped for a new one, so a command cannot push out an old one with links of its own. */
const MAX_PLACES = 64;
const MAX_BYTES = 1024 * 1024;
/** Folders whose contents every command needs: a link into one of them is not remembered. */
const SYSTEM_FOLDERS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/nix",
  "/proc",
  "/sys",
  "/dev",
];
/**
 * Folders that are never remembered themselves, nor one above them, though a store below one is. `/run/dbus` and each user's
 * `gnupg` folder are covered whole for the sockets in them: a place there or above would stop every command.
 */
const SHARED_FOLDERS = [
  ..."/etc /var /run /tmp /opt /mnt /srv /media /snap /home".split(" "),
  ..."/var/tmp /var/lib /run/dbus".split(" "),
];
const PACKAGE_PROGRAMS = /\/node_modules\/\.bin\/*$/u;
const USER_RUNTIME_FOLDER = /^\/run\/user(?:\/[^/]+(?:\/gnupg)?)?$/u;
function contains(outer: string, inner: string): boolean {
  return (
    inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : `${outer}${path.sep}`)
  );
}
/**
 * The folders on `PATH`, as real paths: a place that holds one would take programs away from every command. Not the ones that
 * `npm run` and `npx` add: they hold one package's programs, and a package could keep a store off the list with such a folder.
 */
function programFolders(): string[] {
  const listed = Object.hasOwn(process.env, "PATH") ? (process.env.PATH ?? "") : "";
  return listed.split(path.delimiter).flatMap((folder) => {
    if (!path.isAbsolute(folder) || PACKAGE_PROGRAMS.test(folder)) return [];
    try {
      return [realpathSync(folder)];
    } catch {
      return [];
    }
  });
}
/** Whether hiding `place` in every later session takes nothing from them but a store: `keep` are paths no such place may hold. */
function mayBeRemembered(place: string, keep: readonly string[]): boolean {
  return (
    path.isAbsolute(place) &&
    !USER_RUNTIME_FOLDER.test(place) &&
    ![path.parse(place).root, ...SHARED_FOLDERS, ...keep].some((entry) => contains(place, entry)) &&
    !SYSTEM_FOLDERS.some((folder) => contains(folder, place))
  );
}
function codeOf(error: unknown): string {
  return error instanceof Error && "code" in error ? String(error.code) : "unknown error";
}
/** The list as it is on disk now. */
interface StoredList {
  readonly places: readonly string[];
  /** A closed folder of the caller's own that keeps the list from being read. */
  readonly closed?: LinuxPathLookup["closed"];
  /** What is wrong with the list, for the report. */
  readonly problem?: string;
  /** Whether nothing may be added: the list could not be read. */
  readonly unread?: true;
  /** Whether there is a list at all. */
  readonly exists: boolean;
  /** Whether the last line was cut off, so that a new one has to start on a line of its own. */
  readonly cutOff?: true;
}
/** Reads the list in `file`, without the entries that may not be hidden ({@link mayBeRemembered}). Never throws. */
function readList(file: string, keep: readonly string[]): StoredList {
  let text: string | undefined;
  try {
    const found = lookUntilSettled(file, (): { text?: string; problem?: string } => {
      const info = lstatSync(file);
      if (!info.isFile()) return { problem: "is not a file" };
      if (info.size > MAX_BYTES) return { problem: "is too big" };
      try {
        return { text: readFileSync(file, "utf8") };
      } catch (error) {
        // The file itself may not be read, such as one that root made. Any other reason lies above it: it is looked at again.
        if (isNotThere(error) || info.uid === process.getuid?.()) throw error;
        return { problem: `cannot be read (${codeOf(error)})` };
      }
    });
    if (found.closed !== undefined)
      return { places: [], exists: true, unread: true, closed: found.closed };
    if (found.value?.problem !== undefined)
      return { places: [], exists: true, unread: true, problem: found.value.problem };
    text = found.value?.text;
  } catch {
    return { places: [], exists: true, unread: true, problem: "cannot be read" };
  }
  const places = new Set<string>();
  let damaged = 0;
  for (const line of (text ?? "").split("\n")) {
    if (line === "") continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      // Counted below.
    }
    if (typeof entry !== "string" || !path.isAbsolute(entry)) damaged += 1;
    else if (places.size < MAX_PLACES && mayBeRemembered(entry, keep)) places.add(entry);
  }
  return {
    places: [...places],
    exists: text !== undefined,
    ...(damaged > 0
      ? { problem: `has ${damaged} damaged ${damaged === 1 ? "line" : "lines"}` }
      : {}),
    ...(text !== undefined && text !== "" && !text.endsWith("\n") ? { cutOff: true as const } : {}),
  };
}
/** Why nothing can be added to the list now; `undefined` when it can. In another user's folder Omega leaves no file. */
function writeProblem(file: string): string | undefined {
  try {
    accessSync(file, fsConstants.W_OK);
    return undefined;
  } catch (error) {
    if (!isNotThere(error)) return `cannot be written (${codeOf(error)})`;
  }
  for (let folder = path.dirname(file); ; folder = path.dirname(folder)) {
    try {
      if (statSync(folder).uid !== process.getuid?.()) return "is in a folder of another user";
      accessSync(folder, fsConstants.W_OK);
      return undefined;
    } catch (error) {
      if (!isNotThere(error) || folder === path.dirname(folder))
        return `cannot be written (${codeOf(error)})`;
    }
  }
}
/**
 * Adds `places` to the list with one write at its end, so that chats that write at the same time keep each other's entries.
 * Returns the problem when they cannot be kept, such as a full disk or a home that is read-only. Never throws.
 */
function addToList(file: string, places: readonly string[], cutOff: boolean): string | undefined {
  const problem = writeProblem(file);
  if (problem !== undefined) return problem;
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const { O_APPEND, O_CREAT, O_NOFOLLOW, O_NONBLOCK, O_WRONLY } = fsConstants;
    const fd = openSync(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const lines = places.map((place) => `${JSON.stringify(place)}\n`).join("");
      writeSync(fd, `${cutOff ? "\n" : ""}${lines}`);
    } finally {
      closeSync(fd);
    }
    return undefined;
  } catch (error) {
    return `cannot be written (${codeOf(error)})`;
  }
}
/** What a report says about the list: the places that stay hidden though no link leads there now, and what is wrong with it. */
export interface LinuxLinkedStoresReport {
  readonly file: string;
  readonly unlinked: readonly string[];
  readonly problem?: string;
}
/** Whether something is at a place of the list, and may be hidden: where it leads now counts, not only how it is written. */
function mustBeHidden(place: string, mayBeHidden: (real: string) => boolean): boolean {
  try {
    const at = lookUpLinuxPath(place);
    return at.real !== undefined ? mayBeHidden(at.real) : at.closed?.own === true;
  } catch (error) {
    // A file system that does not answer, such as a network folder that is gone: the command cannot read it either.
    if (error instanceof LinuxPathUnsettledError && !error.permissions) return false;
    throw error;
  }
}
/**
 * The places of the list that must be hidden from the next command, after the ones this process found through a link were added
 * to it (`remember`), and the report. `stores` are the credential stores below each of `homes`; `folder` is Omega's own folder.
 */
export function linuxLinkedStores(input: {
  readonly homes: readonly string[];
  readonly stores: readonly string[];
  readonly folder: string;
  /** Where the program lies that sets up every command: no place in it, or above it, is hidden for the list's sake. */
  readonly nodeFolder: string | undefined;
  readonly root: string;
  readonly remember: boolean;
}): {
  readonly places: readonly string[];
  readonly closed?: LinuxPathLookup["closed"];
  readonly report?: LinuxLinkedStoresReport;
} {
  const file = path.join(input.folder, LINUX_LINKED_STORES_FILE);
  const realHomes = input.homes.map((home) => lookUpLinuxPath(home).real ?? home);
  const keep = [input.root, input.folder, ...input.homes, ...realHomes];
  const { nodeFolder } = input;
  const mayBeHidden = (place: string): boolean =>
    mayBeRemembered(place, keep) &&
    (nodeFolder === undefined || (!contains(place, nodeFolder) && !contains(nodeFolder, place)));
  const behindLinks = new Set<string>();
  input.homes.forEach((home, index) => {
    for (const store of input.stores)
      for (const place of linuxStorePlaces(path.join(home, store)))
        if (place !== path.join(realHomes[index]!, store) && mayBeHidden(place))
          behindLinks.add(place);
  });
  const list = readList(file, keep);
  const unlisted = [...behindLinks].filter((place) => !list.places.includes(place));
  // PATH counts only for what is new: a project may put folders on it, and must not uncover a place on the list with one.
  const programs = unlisted.length > 0 ? programFolders() : [];
  const missing = unlisted.filter((place) => !programs.some((folder) => contains(place, folder)));
  const added = missing.slice(0, MAX_PLACES - list.places.length);
  let problem = list.problem;
  if (missing.length > 0 && list.unread !== true) {
    if (added.length > 0)
      problem =
        (input.remember ? addToList(file, added, list.cutOff === true) : writeProblem(file)) ??
        problem;
    if (missing.length > added.length) problem ??= `is full (${MAX_PLACES} places)`;
    // A command would have added them: it could not, as on a full disk, or the link is new.
    if (added.length > 0 && !input.remember && list.exists)
      problem ??= `lacks ${added.length} ${added.length === 1 ? "place" : "places"} that a link leads to now`;
  }
  const there = list.places.filter((place) => mustBeHidden(place, mayBeHidden));
  const linked = new Set<string | undefined>();
  if (there.length > 0)
    for (const home of input.homes)
      for (const store of input.stores) linked.add(lookUpLinuxPath(path.join(home, store)).real);
  const unlinked = there.filter((place) => !linked.has(place));
  return {
    places: there,
    ...(list.closed === undefined ? {} : { closed: list.closed }),
    ...(unlinked.length > 0 || problem !== undefined
      ? { report: { file, unlinked, ...(problem === undefined ? {} : { problem }) } }
      : {}),
  };
}
