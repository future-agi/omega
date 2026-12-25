/**
 * @module windows-paths
 *
 * The other names a folder on a drive has on Windows: Git Bash writes `C:\work` as `/c/work`, the bash of WSL as `/mnt/c/work`,
 * and the shares every Windows computer has as `\\localhost\c$\work`. All of it is decided from the text: nothing here asks the
 * disk or another computer.
 */
import { hostname, networkInterfaces } from "node:os";
import path from "node:path";
import { withoutDevicePrefix } from "./disk-paths.js";
import { regExpTest } from "./own-fields.js";

/** One way to read a path: `folder` is a place on a drive, and the names from `from` on lead on from there. */
export interface DriveReading {
  /** Ends with a `\`. */
  readonly folder: string;
  readonly from: number;
  /** The folder as the path writes it, with a `/` at its end. */
  readonly written: string;
}

export interface DriveReadings {
  readonly readings: readonly DriveReading[];
  /** Where the path ends when a name behind it can lead to a drive: `/`, `/mnt`, `/proc/cygdrive`. A next relative path starts there. */
  readonly outside?: string;
}

/** What stands before the letter of a drive: `/c`, `/mnt/c` (WSL), `/cygdrive/c` and `/proc/cygdrive/c`. */
const ABOVE_DRIVES: ReadonlySet<string> = new Set(["", "mnt", "cygdrive", "proc/cygdrive"]);
const TOWARDS_DRIVES: ReadonlySet<string> = new Set([...ABOVE_DRIVES, "proc"]);
/** The names of WSL's own files as a share: `\\wsl.localhost\Ubuntu\mnt\c`. */
const WSL_SHARES: ReadonlySet<string> = new Set(["wsl$", "wsl.localhost"]);
/** So many readings of one path are followed: each drive that a `..` leaves again is one more. */
const MAX_READINGS = 64;

const isLetter = (name: string): boolean => regExpTest(/^[a-z]$/i, name);
const isUp = (name: string | undefined): boolean => name === "..";

/** The folders on a drive that the names `at` lead to. */
function foldersAt(
  at: readonly (string | undefined)[],
  isShare: boolean,
  temp: readonly string[],
): readonly string[] {
  const last = at.at(-1);
  if (last === undefined || at.length > 4 || at.includes(undefined)) return [];
  const above = at.slice(0, -1).join("/").toLowerCase();
  if (isShare) {
    if (at.length === 2 && regExpTest(/^[a-z]\$$/i, last)) return [`${last[0]!.toUpperCase()}:\\`];
    const inWsl = at.length === 4 && WSL_SHARES.has(at[0]!.toLowerCase());
    return inWsl && at[2]!.toLowerCase() === "mnt" && isLetter(last)
      ? [`${last.toUpperCase()}:\\`]
      : [];
  }
  if (isLetter(last) && ABOVE_DRIVES.has(above)) return [`${last.toUpperCase()}:\\`];
  if (at.length > 1) return [];
  // `file:///C:/work` is read as `/C:/work`; Git Bash has the person's folder for temporary files at `/tmp`.
  if (regExpTest(/^[a-z]:$/i, last)) return [`${last.toUpperCase()}\\`];
  return last.toLowerCase() === "tmp" ? temp : [];
}

/**
 * How `names` leads to a drive, from `/` or, for a share, from its server on. An undefined name is one that only a pattern gives.
 * `overflow` past {@link MAX_READINGS}.
 */
export function driveReadings(
  names: readonly (string | undefined)[],
  isShare: boolean,
  temp: readonly string[],
): DriveReadings | "overflow" {
  const readings: DriveReading[] = [];
  const at: (string | undefined)[] = [];
  let onDrive = 0; // how many names lead to the drive the path is on
  for (const [index, name] of names.entries()) {
    if (name === "" || name === ".") continue;
    if (isUp(name)) {
      at.pop();
      if (at.length < onDrive) onDrive = 0;
      continue;
    }
    at.push(name);
    if (onDrive > 0) continue;
    if (name?.toLowerCase() === "root" && at.length === 3 && at[0]?.toLowerCase() === "proc") {
      at.length = 0; // `/proc/self/root` is `/` once more
      continue;
    }
    const folders = foldersAt(at, isShare, temp);
    if (folders.length === 0) continue;
    onDrive = at.length;
    const written = `${isShare ? "//" : "/"}${at.join("/")}/`;
    for (const folder of folders) {
      if (readings.length >= MAX_READINGS) return "overflow";
      readings.push({
        folder: folder.endsWith("\\") ? folder : `${folder}\\`,
        from: index + 1,
        written,
      });
    }
  }
  const end = isShare || onDrive > 0 || at.length > 2 ? undefined : at.join("/").toLowerCase();
  const isOutside = end !== undefined && !at.includes(undefined) && TOWARDS_DRIVES.has(end);
  return { readings, ...(isOutside ? { outside: `/${end}` } : {}) };
}

/** Whether the `..` of a path lead past what it starts with. */
function leavesDrive(names: readonly string[]): boolean {
  let below = 0;
  for (const name of names) {
    if (name === "..") below -= 1;
    else if (name !== "" && name !== ".") below += 1;
    if (below < 0) return true;
  }
  return false;
}

/** The letter of the drive a full path starts with. */
const driveOf = (text: string): string | undefined => /^([a-z]):(?=[\\/]|$)/i.exec(text)?.[1];

export interface WindowsSpellings {
  /** The same path as one on a drive, its `..` kept. */
  readonly places: readonly string[];
  /** See {@link DriveReadings.outside}. */
  readonly outside: readonly string[];
  /** It names a share or a disk of this computer, and which folder that is cannot be told from the text. */
  readonly ownShare: boolean;
}

/** A path that names nothing else. */
export const NOTHING_ELSE: WindowsSpellings = { places: [], outside: [], ownShare: false };

/**
 * A path without what may stand before its drive or its share: `\\\\?\\`, `\\\\.\\` and `\\??\\`. Git Bash gets one `\\` for each two in
 * a line that a Windows program hands it, so four at the start are two.
 */
function withoutDevice(given: string): string {
  const text = given.startsWith("\\\\\\\\") ? given.replaceAll("\\\\", "\\") : given;
  if (regExpTest(/^[\\/]{1,2}\?\?[\\/]/, text))
    return text.replace(/^[\\/]{1,2}\?\?[\\/]+(?:UNC[\\/])?/i, (start) =>
      /unc/i.test(start) ? "\\\\" : "",
    );
  return regExpTest(/^[\\/]{2}[?.][\\/]/, text)
    ? withoutDevicePrefix(text.replaceAll("/", "\\"))
    : text;
}

/**
 * A disk of this computer by a name of the system, such as `\\\\?\\Volume{…}`, `\\\\?\\BootPartition` or `\\\\.\\PhysicalDrive0`: a disk by such a
 * name alone, and any device with a path behind it but a drive, another computer, a pipe or a mail slot.
 */
const OWN_DISK =
  /^(?:[\\/]{2}(?:[\\/]{2})?[?.]|[\\/]{1,2}\?\?)[\\/]{1,2}(?:(?:Volume\{|Harddisk|PhysicalDrive)|(?!(?:[a-z]:|unc|pipe|mailslot)[\\/])[^\\/]+[\\/]+[^\\/])/i;

/** The path in a `file:` address (`file:///C:/a%20b`, `file://localhost/tmp/x`), as it stands there and with its `%20` read. */
export function pathsOfAddress(word: string): string[] {
  const named = /(?:^|[=@])fileb?:(?:\/\/(?:localhost(?=\/))?)?(.+)/isu.exec(word)?.[1];
  if (named === undefined) return [];
  try {
    const read = decodeURIComponent(named);
    return read === named ? [named] : [named, read];
  } catch {
    return [named]; // a `%` that is no code
  }
}

/**
 * What a full path also names on Windows. For one that is on a drive already these are the places its `..` lead to: past the drive
 * (`C:/work/../../d/x` is `/d/x` for Git Bash), and from a folder of Git Bash's own (`C:/usr/../d/x`, after `cd /usr`). `temp`:
 * the folders for temporary files.
 */
export function windowsSpellings(
  given: string,
  temp: readonly string[],
): WindowsSpellings | "overflow" {
  if (driveOf(given) !== undefined && !given.includes("..")) return NOTHING_ELSE;
  const text = withoutDevice(given);
  const drive = driveOf(text);
  const isShare = regExpTest(/^[\\/]{2}[^\\/]/, text);
  if (drive === undefined && !regExpTest(/^[\\/]/, text)) return NOTHING_ELSE;
  const names = text.split(/[\\/]/);
  const places: string[] = [];
  const outside: string[] = [];
  const below = names.slice(1);
  // A path on a drive is under `/c` in Git Bash and under `/mnt/c` in WSL. The first reading is then the path itself.
  if (drive !== undefined && text !== given) places.push(text);
  const starts: { readonly start: readonly string[]; readonly own: number }[] = [];
  if (drive === undefined) starts.push({ start: names, own: 0 });
  else {
    if (names.includes("..")) starts.push({ start: below, own: 0 });
    if (leavesDrive(below))
      starts.push(
        { start: [drive, ...below], own: 1 },
        { start: ["mnt", drive, ...below], own: 1 },
      );
  }
  for (const { start, own } of starts) {
    const found = driveReadings(start, isShare, temp);
    if (found === "overflow") return found;
    for (const { folder, from } of found.readings.slice(own))
      places.push(`${folder}${start.slice(from).join("\\")}`);
    if (found.outside !== undefined && !outside.includes(found.outside))
      outside.push(found.outside);
  }
  const [server, share] = names.filter((name) => name !== "");
  const ownShare =
    regExpTest(OWN_DISK, given) ||
    (isShare && places.length === 0 && share !== undefined && isThisComputer(server ?? ""));
  return { places: [...new Set(places)], outside, ownShare };
}

/** A path under Git Bash's or WSL's name for a drive, or under a drive's own share, as Windows writes it; any other as it is. */
export function nativeSpelling(given: string): string {
  if (process.platform !== "win32" || driveOf(given) !== undefined) return given;
  const found = windowsSpellings(given, []);
  return found === "overflow" ? given : (found.places[0] ?? given);
}

/** How long the name and the addresses of this computer are remembered, in milliseconds: a line may name thousands of servers. */
const ADDRESSES_KEPT = 5_000;
let addresses:
  | { readonly known: ReadonlySet<string>; readonly own: string; readonly until: number }
  | undefined;

function ownNames(): { readonly known: ReadonlySet<string>; readonly own: string } {
  const now = performance.now();
  if (addresses === undefined || addresses.until < now) {
    const all = Object.values(networkInterfaces()).flatMap((each) => each ?? []);
    const known = new Set(all.map(({ address }) => address.toLowerCase()));
    addresses = { known, own: hostname().toLowerCase(), until: now + ADDRESSES_KEPT };
  }
  return addresses;
}

/** Whether a server's name is one of this computer's own. */
export function isThisComputer(server: string): boolean {
  const name = server.replace(/@.*$/, "").toLowerCase();
  if (name === "localhost" || regExpTest(/^127(?:\.\d+){1,3}$/, name)) return true;
  const { known, own } = ownNames();
  if (own !== "" && (name === own || name.startsWith(`${own}.`))) return true;
  const literal = name.replace(/\.ipv6-literal\.net$/, "").replaceAll("-", ":");
  return known.has(name) || known.has(literal);
}

/** The folders for temporary files, which Git Bash has at `/tmp`: Omega's own and those the command is given. */
export function temporaryFolders(
  env: Readonly<Record<string, string | undefined>>,
  own: string,
): string[] {
  const given = [env.TEMP, env.TMP, env.TMPDIR, own].map((folder) => folder ?? "");
  return [...new Set(given.filter((folder) => driveOf(folder) !== undefined))];
}

/** A path as {@link path.win32} joins it, with `/` between its names. */
export const withSlashes = (value: string): string => value.split(path.win32.sep).join("/");
