/**
 * @module disk-paths
 *
 * Which paths a check may ask the disk about. A path that names another computer (`\\server\share`, `//server/share`,
 * `\\?\UNC\...`) is decided from its text: only the command itself, once it may run, goes there. The same holds behind a link
 * that leads there: the link is read, and nobody asks about a path behind it. The one exception is a share a workspace was opened
 * on. On macOS and Linux every path is on this computer.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { regExpExec, regExpTest } from "./own-fields.js";

/** The shares, as `server\share`, that workspaces were opened on. */
const workspaceShares = new Set<string>();

/** Two slashes and then something else: how Windows starts a path to another computer or to a device. */
const NETWORK_OR_DEVICE = /^[\\/]{2}(?![\\/])/;

/** `\??\` at the start of a path names a device too, also when a drive was put before it. No file can have such a name. */
const DEVICE = /^(?:[A-Za-z]:)?[\\/]+\?\?(?:[\\/]|$)/;

/** A drive path. */
const DRIVE = /^[A-Za-z]:\\/;

/** What may stand before a drive or before `UNC\server\share`. */
const DEVICE_PREFIX =
  /^\\\\[?.]\\(?:GLOBALROOT\\)?(?:(?:GLOBAL|GLOBAL\?\?|DosDevices|\?\?)\\)?(?:UNC\\|(?=[A-Z]:\\))/i;

/** A disk of this computer by another name than its drive letter. */
const LOCAL_DISK =
  /^\\\\[?.]\\(?:(?:GLOBALROOT\\)?(?:Device|GLOBAL|GLOBAL\?\?|DosDevices|\?\?)\\)?(?:Volume\{[0-9a-f-]+\}|HarddiskVolume\d+|Harddisk\d+\\?Partition\d+)\\/i;

/** A Windows path without the `\\?\` or `\\.\` before its drive or its `UNC\server\share`. Takes and gives backslashes. */
export function withoutDevicePrefix(value: string): string {
  const prefix = DEVICE_PREFIX.exec(value)?.[0];
  if (prefix === undefined) return value;
  const rest = value.slice(prefix.length);
  return regExpTest(DRIVE, rest) ? rest : `\\\\${rest}`;
}

/** The `server\share` of a Windows path on another computer. */
function shareOf(value: string): string | undefined {
  const plain = withoutDevicePrefix(value.replaceAll("/", "\\"));
  return /^\\\\([^\\?.][^\\]*\\+[^\\]+)/.exec(plain)?.[1]?.replace(/\\+/, "\\").toLowerCase();
}

/**
 * How to ask the disk about `absolute`: as it is, a drive path without its `\\?\`, or `undefined` for a path that must not be
 * looked up, because it names another computer or a device. `opened`: folders in use already, whose shares may be looked up.
 */
export function lookupSpelling(
  absolute: string,
  opened: readonly string[] = [],
): string | undefined {
  if (process.platform !== "win32") return absolute;
  if (regExpTest(DEVICE, absolute)) return undefined;
  if (!regExpTest(NETWORK_OR_DEVICE, absolute)) return absolute;
  const normal = path.win32.normalize(absolute);
  const plain = withoutDevicePrefix(normal);
  if (regExpTest(DRIVE, plain)) return plain;
  if (regExpTest(LOCAL_DISK, normal)) return absolute;
  const share = shareOf(absolute);
  if (share === undefined) return undefined;
  return workspaceShares.has(share) || opened.some((folder) => shareOf(folder) === share)
    ? absolute
    : undefined;
}

/** So many links Windows follows on the way of one path. Nobody gets behind the next one. */
const MOST_LINKS = 63;

/** The way of a path that leaves this computer: the place it leads to, unless a link on it cannot be read. */
export interface WayOut {
  readonly place: string | undefined;
}

/**
 * Where a path of this computer goes when a link on its way leads to another one, by the text of the links: Windows follows a
 * link as soon as somebody asks about a path behind it. Undefined when all of the way is here.
 */
export function wayOut(
  absolute: string,
  lookup: (place: string) => string | undefined = lookupSpelling,
  platform: NodeJS.Platform = process.platform,
): WayOut | undefined {
  if (platform !== "win32") return undefined;
  let [at, names] = fromTheDisk(path.normalize(absolute));
  for (let links = 0; names.length > 0; ) {
    const next = path.join(at, names.shift()!);
    const text = textOfLink(next);
    if (text === GONE) return undefined;
    if (text === undefined) {
      at = next;
      continue;
    }
    links += 1;
    if (text === UNREADABLE || links > MOST_LINKS) return { place: undefined };
    const target = path.resolve(at, deviceSpelling(text));
    if (lookup(target) === undefined) return { place: path.join(target, ...names) };
    const [disk, first] = fromTheDisk(target);
    at = disk;
    names = [...first, ...names];
  }
  return undefined;
}

/**
 * Folders that no link led to when they were opened, in small letters: the open folders and the person's own. Nobody asks about
 * the way to them again, because every path of a check goes through one.
 */
const straight = new Set<string>();
let mostNames = 0;
function isStraight(folder: string): void {
  straight.add(folder.toLowerCase());
  mostNames = Math.max(mostNames, folder.split(path.sep).length);
}
let isHomeKnown = false;
function knowHome(): void {
  isHomeKnown = true;
  const home = path.normalize(homedir());
  try {
    if (lookupSpelling(home) === home && realpathSync.native(home) === home) isStraight(home);
  } catch {
    // no such folder
  }
}

/** The disk that a path starts at, or a folder on the way that is {@link straight}, and the names below it. */
function fromTheDisk(place: string): [from: string, names: string[]] {
  if (!isHomeKnown) knowHome();
  const disk = regExpExec(LOCAL_DISK, place)?.[0] ?? path.parse(place).root;
  const names = place
    .slice(disk.length)
    .split(path.sep)
    .filter((name) => name !== "");
  let from = disk;
  let below = 0;
  for (let at = disk, count = 1; count <= Math.min(names.length, mostNames); count += 1) {
    at = path.join(at, names[count - 1]!);
    if (straight.has(at.toLowerCase())) [from, below] = [at, count];
  }
  return [from, names.slice(below)];
}

const GONE = Symbol("nothing has this name");
const UNREADABLE = Symbol("a link that cannot be read");
/** What stands in the link at `place`; undefined for anything that is no link, and for what says nothing of itself. */
function textOfLink(place: string): string | typeof GONE | typeof UNREADABLE | undefined {
  try {
    const found = lstatSync(place, { throwIfNoEntry: false });
    if (found === undefined) return GONE;
    if (!found.isSymbolicLink()) return undefined;
  } catch {
    return undefined;
  }
  try {
    return readlinkSync(place);
  } catch {
    return UNREADABLE;
  }
}

/** Whether `absolute` lies on this computer, by its text and by the text of each link on its way. */
export function isOnThisComputer(
  absolute: string,
  lookup: (place: string) => string | undefined = lookupSpelling,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return lookup(absolute) === absolute && wayOut(absolute, lookup, platform) === undefined;
}
/** The target of a link can begin with `\??\`, which is `\\?\` in the words of Windows itself. */
const deviceSpelling = (target: string): string =>
  target.startsWith("\\??\\") ? `\\\\?\\${target.slice(4)}` : target;

/** So long a way counts as it was: one line can name the same path thousands of times. Only the way; the question is asked anew. */
const RECENT_MS = 100;
const recent = new Map<string, { readonly out: WayOut | undefined; readonly until: number }>();
function recentWayOut(spelling: string): WayOut | undefined {
  if (process.platform !== "win32") return undefined;
  const now = performance.now();
  const known = recent.get(spelling);
  if (known !== undefined && now < known.until) return known.out;
  if (recent.size >= 1_000) recent.clear();
  const out = wayOut(spelling);
  recent.set(spelling, { out, until: now + RECENT_MS });
  return out;
}

/**
 * `ask` about a path, in its {@link lookupSpelling}; rejects without asking when there is none. `away` answers for a path that
 * goes to another computer through a link, from the place it leads to; without it such a path rejects too.
 */
export async function askDisk<T>(
  absolute: string,
  ask: (spelling: string) => Promise<T>,
  away?: (place: string) => T,
): Promise<T> {
  const spelling = lookupSpelling(absolute);
  const out = spelling === undefined ? undefined : recentWayOut(spelling);
  if (out?.place !== undefined && away !== undefined) return away(out.place);
  if (spelling === undefined || out !== undefined)
    throw new Error("A path on another computer is not looked up.");
  return ask(spelling);
}

/**
 * Notes the share a workspace is on, also behind a drive letter, so that paths on it are looked up as anywhere else, and that no
 * link led to it.
 */
export function openWorkspaceAt(root: string): void {
  if (process.platform !== "win32") return;
  const spellings = [root];
  try {
    const real = realpathSync.native(root);
    spellings.push(real);
    if (real === path.normalize(root)) isStraight(real);
  } catch {
    // a folder that is not there yet
  }
  for (const spelling of spellings) {
    const share = regExpTest(NETWORK_OR_DEVICE, spelling) ? shareOf(spelling) : undefined;
    if (share !== undefined) workspaceShares.add(share);
  }
}

/**
 * `//server/share` with two names Windows allows: a server has letters, digits, `.`, `-` and `_` (and may say `@SSL` or a port);
 * a share has none of `" / \ [ ] : | < > + = ; , * ?`. Also any path with `\\?\` or `\\.\` before it.
 */
const SHARE_PATH =
  /^[\\/]{2}(?:[?.][\\/]|[\p{L}\p{N}._-]+(?:@SSL)?(?:@\d+)?[\\/]+[^"\\/[\]:|<>+=;,*?]+(?:[\\/]|$))/iu;

/** Whether a word names `//server/share` on Windows, and is not an expression such as `//{print}` or `//,/x/p`. */
export function namesShare(word: string): boolean {
  return process.platform === "win32" && regExpTest(SHARE_PATH, word);
}

/**
 * A path with each name as most Windows programs open it: without `\\?\` before the drive, dots and spaces at the end of a
 * name and `::$DATA` or `::$INDEX_ALLOCATION` behind it. A name of dots only stays (`./...`), and so does every path on other
 * systems.
 */
export function openedSpelling(value: string): string {
  if (process.platform !== "win32") return value;
  const names = withoutDevicePrefix(value.replaceAll("/", "\\")).split("\\");
  return names.map((name, at) => openedName(name, at === 0)).join("\\");
}

function openedName(name: string, first: boolean): string {
  const start = first && regExpTest(/^[A-Za-z]:/, name) ? 2 : 0; // `C:a.txt` is a path too, from the folder in use on that drive
  let end = name.indexOf(":$", start) === -1 ? name.length : name.indexOf(":", start);
  while (end > start && (name[end - 1] === "." || name[end - 1] === " ")) end -= 1;
  return end === start ? name : name.slice(0, end);
}
