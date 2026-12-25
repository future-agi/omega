/**
 * @module disk-paths
 *
 * Which paths a check may ask the disk about. A path that names another computer (`\\server\share`, `//server/share`,
 * `\\?\UNC\...`) is decided from its text: only the command itself, once it may run, goes there. The one exception is a share
 * a workspace was opened on. On macOS and Linux every path is on this computer.
 */
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import path from "node:path";
import { regExpTest } from "./own-fields.js";

/** The shares, as `server\share`, that workspaces were opened on. */
const workspaceShares = new Set<string>();

/** Two slashes and then something else: how Windows starts a path to another computer or to a device. */
const NETWORK_OR_DEVICE = /^[\\/]{2}(?![\\/])/;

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
  if (process.platform !== "win32" || !regExpTest(NETWORK_OR_DEVICE, absolute)) return absolute;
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

/**
 * Whether `absolute` lies on this computer, by its text and by the text of each link on its way. Windows follows a link to
 * another computer as soon as somebody asks about a path behind it.
 */
export function isOnThisComputer(
  absolute: string,
  lookup: (place: string) => string | undefined = lookupSpelling,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (lookup(absolute) !== absolute) return false;
  if (platform !== "win32") return true;
  let at = path.parse(absolute).root;
  let names = absolute.slice(at.length).split(path.sep);
  try {
    for (let links = 0; names.length > 0; ) {
      const next = path.join(at, names.shift()!);
      const found = lstatSync(next, { throwIfNoEntry: false });
      if (found === undefined) return true;
      if (!found.isSymbolicLink()) {
        at = next;
        continue;
      }
      const target = path.resolve(at, deviceSpelling(readlinkSync(next)));
      links += 1;
      if (links > 40 || lookup(target) === undefined) return false;
      at = path.parse(target).root;
      names = [...target.slice(at.length).split(path.sep), ...names];
    }
  } catch {
    return false; // what cannot be read is not followed
  }
  return true;
}
/** The target of a link can begin with `\??\`, which is `\\?\` in the words of Windows itself. */
const deviceSpelling = (target: string): string =>
  target.startsWith("\\??\\") ? `\\\\?\\${target.slice(4)}` : target;

/** `ask` about a path, in its {@link lookupSpelling}; rejects without asking when there is none. */
export async function askDisk<T>(
  absolute: string,
  ask: (spelling: string) => Promise<T>,
): Promise<T> {
  const spelling = lookupSpelling(absolute);
  if (spelling === undefined) throw new Error("A path on another computer is not looked up.");
  return ask(spelling);
}

/** Notes the share a workspace is on, also behind a drive letter, so that paths on it are looked up as anywhere else. */
export function openWorkspaceAt(root: string): void {
  if (process.platform !== "win32") return;
  const spellings = [root];
  try {
    spellings.push(realpathSync.native(root));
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
