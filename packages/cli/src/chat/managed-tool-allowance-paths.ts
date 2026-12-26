/**
 * Whether every file and folder in the words of a command call is an ordinary workspace path. A `tools.allow` rule
 * (managed-tool-allowance.ts) covers a call only when it is. That the words show every path the call uses is for the
 * lists of known commands and options to say (managed-tool-allowance-programs.ts).
 *
 * It reads widely, because the worst outcome is a card: any part of a word that could be a path is read as one, from every
 * folder the call could be in. The protected paths are the ones chat's sandbox refuses (sandbox-policy.ts), which reads a
 * line more narrowly because a match there is final. It does not open the files a call names, and it cannot know what a
 * program does on its own, such as a package's install script.
 */
import { existsSync, lstatSync, realpathSync } from "node:fs";
import path from "node:path";
import { lookupSpelling } from "@omega/core";
import { chatForbiddenPaths } from "./sandbox-policy.js";

/** An address on another machine. Its slashes and marks name nothing on this one, but a program may save a file by its name. */
const REMOTE_ADDRESS = /\b(?:https?|ssh|git|ftps?):\/\/[^/,\s][^,\s]*/giu;
/** How many folders a call may name (each could be where it starts, as in `git -C sub`), and how many paths, before it is asked about. */
const MAX_START_FOLDERS = 8;
const MAX_PATHS_IN_CALL = 200;
/** Settings that `curl` and `wget` read on their own: a later download would do what a saved one says. */
const DOWNLOAD_SETTINGS: ReadonlySet<string> = new Set(
  ".curlrc _curlrc curlrc .wgetrc wgetrc .netrc _netrc".split(" "),
);
const OUTPUT_DEVICES: ReadonlySet<string> = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

/**
 * Whether a word of a call may name a path that is outside the workspace or protected.
 *
 * @param commands - The text of every command in the call, words joined by single spaces.
 * @param workspace - The workspace folder; with none, no path can be placed.
 * @param cwd - The folder the call starts in, when it is not the workspace folder.
 */
export function usesPathNoRuleCovers(
  commands: readonly string[],
  workspace: string | undefined,
  cwd: string | undefined,
): boolean {
  if (workspace === undefined) return true;
  let root: string;
  try {
    root = realpathSync(workspace);
  } catch {
    return true;
  }
  const paths = new Set<string>();
  for (const word of new Set(commands.flatMap((command) => command.split(" ")))) {
    if (/(?:^|[^.])\.\.(?:[^.]|$)/u.test(word) || /(?:^|[=:])~/u.test(word)) return true;
    const parts = pathsInWord(word);
    if (parts === undefined) return true;
    for (const part of parts) paths.add(part);
  }
  for (const device of OUTPUT_DEVICES) paths.delete(device);
  if (paths.size > MAX_PATHS_IN_CALL) return true;
  const isProtected = protectedPathCheck(root);
  // Every folder the call names could be where a later path starts, and a folder named after it could be inside it.
  const folders = new Set([path.resolve(root, cwd ?? ".")]);
  for (const from of folders) {
    for (const name of paths) {
      const target = path.resolve(from, name);
      const place = placeOnDisk(target);
      if (place === undefined || !isInside(root, place)) return true;
      if (isProtected(place) || [target, place].some(isDownloadSettings)) return true;
      if (isFolder(place)) folders.add(place);
      if (folders.size > MAX_START_FOLDERS + 1) return true;
    }
  }
  return false;
}

/**
 * The word, and each part of it that could be a path of its own: after a mark, between two marks, after a short option, and
 * after a slash, because a download is saved under the end of its address. Undefined for a word with an encoded character,
 * which each program reads in its own way.
 */
function pathsInWord(word: string): string[] | undefined {
  const parts: string[] = [];
  const local = word.replace(REMOTE_ADDRESS, (address) => {
    parts.push(...pathsInAddress(address));
    return "";
  });
  if (local.includes("%") || parts.includes("")) return undefined;
  parts.push(local, ...local.split(/[^\p{L}\p{N}_./-]+/u));
  for (const mark of local.matchAll(/[^\p{L}\p{N}_.-]/gu)) parts.push(textAfter(local, mark));
  const shortOption = /^-[A-Za-z0-9#:]+/u.exec(local)?.[0].length ?? 0;
  for (let at = 2; at <= shortOption; at += 1) parts.push(local.slice(at));
  return parts.filter((part) => part !== "");
}

/**
 * What an address could name on this machine: a file or folder saved under a name in it, and a path after `@` or `<`, where
 * the address was only a label. An empty part stands for an address that cannot be read.
 */
function pathsInAddress(address: string): string[] {
  let decoded: string;
  try {
    decoded = decodeURIComponent(address);
  } catch {
    return [""];
  }
  const parts = [address, ...decoded.split(/[^\p{L}\p{N}_.-]+/u)];
  for (const label of address.matchAll(/[@<]/gu)) parts.push(address.slice(label.index + 1));
  return parts.filter((part) => part !== "");
}

/** What follows a mark in a word. After a slash it is the rest of that path, never one from the top of the disk. */
function textAfter(word: string, mark: RegExpExecArray): string {
  const rest = word.slice(mark.index + 1);
  return mark[0] === "/" ? rest.replace(/^\/+/u, "") : rest;
}

/** Case and look-alike letters are one name on some disks, so names are compared without either. */
function foldedName(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

/**
 * The check for a place on the disk (links already followed) that chat's sandbox protects: the five names in the workspace,
 * the home credential stores and Omega's own folder. A protected path that is a link protects its target too. The same
 * name in a subfolder counts because {@link pathsInWord} reads what follows each slash as a path of its own.
 */
function protectedPathCheck(root: string): (place: string) => boolean {
  const entries = chatForbiddenPaths(root)
    .map((entry) => path.resolve(root, entry))
    .flatMap((entry) => [entry, placeOnDisk(entry) ?? entry])
    .map(foldedName);
  return (place) => entries.some((entry) => isInside(entry, foldedName(place)));
}

function isDownloadSettings(place: string): boolean {
  return DOWNLOAD_SETTINGS.has(foldedName(path.basename(place)));
}

function isInside(folder: string, target: string): boolean {
  const inside = path.relative(folder, target);
  return inside !== ".." && !inside.startsWith(`..${path.sep}`) && !path.isAbsolute(inside);
}

function isFolder(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Where the target is once links are followed; for one that does not exist yet, below its nearest folder that does.
 * Undefined behind a link whose target is missing: a program that writes to it creates the target, wherever that is.
 * Undefined too for a path on another computer, which is not looked up.
 */
function placeOnDisk(target: string): string | undefined {
  if (lookupSpelling(target) === undefined) return undefined;
  let nearest = path.parse(target).root;
  const names = target.slice(nearest.length).split(path.sep);
  let found = 0;
  for (; found < names.length; found += 1) {
    const next = path.join(nearest, names[found]!);
    if (isBrokenLink(next)) return undefined;
    if (!existsSync(next)) break;
    nearest = next;
  }
  return path.join(realpathSync(nearest), ...names.slice(found));
}

function isBrokenLink(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink() && !existsSync(target);
  } catch {
    return false;
  }
}
