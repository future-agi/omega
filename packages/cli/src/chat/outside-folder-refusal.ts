import { lstatSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  isPathInsideRoot,
  type LocalSandbox,
  lookupSpelling,
  type ToolApprovalRequest,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { realExistingPrefix } from "./approval-write-scope.js";
import { LIES_OUTSIDE, ONE_FOLDER_ONLY } from "./own-folder-refusal.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { hasHiddenApprovalText } from "./terminal-text-sanitizer.js";

/** The arguments of Omega's own file tools that name a file they change. */
const FILES_OF: Readonly<Record<string, readonly string[]>> = {
  file_write: ["path"],
  edit_file: ["path"],
  file_delete: ["path"],
  file_move: ["from", "to"],
};

/**
 * The refusal of a change to a file that lies neither in the open folder nor in a folder added with `/add-dir --write`.
 * The file tools refuse it whatever anybody answers, so the gate says this sentence and asks nothing. Undefined when a yes
 * can work, or when nothing is known about the place.
 */
export function outsideFolderRefusal(
  request: ToolApprovalRequest,
  tool: string | undefined,
  sandbox: LocalSandbox,
): string | undefined {
  if (tool === undefined || !(sandbox instanceof ReadRootSandbox)) return undefined;
  const openFolder = sandbox.primaryRoot;
  const roots = sandbox.fileToolWriteRoots();
  const opens = (root: string, file: string, real: string): boolean =>
    isPathInsideRoot(root, file) && isPathInsideRoot(realFolder(root), real);
  const files: { readonly file: string; readonly real: string }[] = [];
  for (const name of Object.hasOwn(FILES_OF, tool) ? FILES_OF[tool]! : []) {
    const named = ownField(request.arguments, name);
    if (typeof named !== "string" || named.trim() === "") continue;
    const file = path.resolve(openFolder, named);
    let real: string;
    try {
      if (isOnAnotherComputer(file, roots))
        return `${namedAs(file, file)}${LIES_OUTSIDE}${openFolder}), so this cannot work there and Omega did not ask. ${BY_HAND}`;
      real = realExistingPrefix(file) ?? file;
    } catch {
      return undefined; // unknown is no refusal: the tool says what is wrong
    }
    files.push({ file, real });
    if (roots.some((root) => opens(root, file, real))) continue;
    const isOpenByItsRealPath = roots.some((root) => isPathInsideRoot(realFolder(root), real));
    const helps = isOpenByItsRealPath
      ? "Omega can change it there under its real path."
      : lookupSpelling(real, roots) === undefined
        ? BY_HAND
        : whatHelps(real, openFolder);
    return `${namedAs(file, real)}${LIES_OUTSIDE}${openFolder}), so this cannot work there and Omega did not ask. ${helps}`;
  }
  // The tool for moves and copies works in one folder at a time, also where both are open for changes.
  if (
    files.length < 2 ||
    roots.some((root) => files.every(({ file, real }) => opens(root, file, real)))
  )
    return undefined;
  const two = files.every(({ file }) => canBeShown(file))
    ? files.map(({ file }) => `"${file}"`).join(" and ")
    : "these two files";
  return `${ONE_FOLDER_ONLY}, and ${two} lie in two, so Omega did not ask. It can write the new file and delete the old one instead.`;
}

const BY_HAND = "If you want it changed, change it yourself.";

/**
 * Whether a path names another computer or goes through a link that leads to one, by the text of the path and of its links:
 * a path on another computer is not looked at before a yes. `opened`: folders the person opened, whose shares are in use.
 */
function isOnAnotherComputer(file: string, opened: readonly string[]): boolean {
  if (lookupSpelling(file, opened) === undefined) return true;
  if (process.platform !== "win32") return false; // there every path is on this computer
  let at = path.parse(file).root;
  let names = file.slice(at.length).split(path.sep);
  for (let links = 0; names.length > 0; ) {
    const next = path.join(at, names.shift()!);
    const found = lstatSync(next, { throwIfNoEntry: false });
    if (found === undefined) return false;
    if (!found.isSymbolicLink()) {
      at = next;
      continue;
    }
    // Some links give their target as the system writes it, with `\??\` in front, which path.resolve does not know.
    const named = readlinkSync(next);
    const target = path.resolve(
      at,
      named.startsWith("\\??\\") ? `\\\\?\\${named.slice(4)}` : named,
    );
    links += 1;
    if (links > 40 || lookupSpelling(target, opened) === undefined) return true;
    at = path.parse(target).root;
    names = [...target.slice(at.length).split(path.sep), ...names];
  }
  return false;
}

/** The longest path that is shown. The model chooses it, and it stands in a sentence of Omega. */
const SHOWN_CHARS = 200;

/** Whether a path can stand between quotes in a sentence without looking like a part of the sentence. */
const canBeShown = (place: string): boolean =>
  place.length <= SHOWN_CHARS &&
  !/["\p{C}\p{Zl}\p{Zp}]/u.test(place) &&
  !hasHiddenApprovalText([place]);

/** The file, and where a link on the way leads. */
function namedAs(file: string, real: string): string {
  if (!canBeShown(file) || !canBeShown(real))
    return "A file whose name is too long or has unusual characters";
  return file === real ? `"${file}"` : `"${file}" leads to "${real}" and`;
}

/**
 * `/add-dir --write` opens a whole folder for every later change in this chat, and the model chose the path. So it is
 * named only for an ordinary folder, by its real place, and elsewhere the person changes the file by hand.
 */
function whatHelps(real: string, openFolder: string): string {
  let folder = path.dirname(real);
  while (!isFolder(folder) && folder !== path.dirname(folder)) folder = path.dirname(folder);
  if (isChangedByHand(real, folder)) return BY_HAND;
  if (isPathInsideRoot(folder, realFolder(openFolder)) || !canBeShown(folder))
    return "To work on it, open Omega in its folder.";
  return `To allow changes in that folder for this chat, type /add-dir --write ${folder}. Or open Omega there.`;
}

/** `/var/folders` holds the temporary folders of macOS. */
const SYSTEM_FOLDER =
  /^(?:\/(?:private\/)?(?:etc|usr|bin|sbin|lib\w*|boot|dev|proc|sys|var(?!\/folders\/)|root|opt|System|Library|Applications)(?:\/|$)|[a-z]:[\\/](?:Windows|Program Files|ProgramData)\b)/iu;
/** Whole disks, and the folders that hold the home folders or are one. */
const TOP_FOLDER =
  /^(?:\/|\/(?:Volumes|mnt|home|Users)(?:\/[^/]+)?|\/media(?:\/[^/]+){0,2}|[a-z]:[\\/]?|[a-z]:[\\/]Users(?:[\\/][^\\/]+)?)$/iu;
/** What a person keeps programs and settings in, in the home folder. */
const HOME_FOLDER_OF_PROGRAMS = /^(?:Library|Applications|bin)$/iu;
/** Folders of settings, and folders whose files start by themselves. */
const STARTS_ALONE = /^(?:AppData|Startup|StartupItems|LaunchAgents|LaunchDaemons)$/iu;

function isChangedByHand(real: string, folder: string): boolean {
  const home = realFolder(homedir());
  const inHome = isPathInsideRoot(home, real) ? path.relative(home, real).split(path.sep) : [];
  return (
    folder === home ||
    TOP_FOLDER.test(folder) ||
    SYSTEM_FOLDER.test(real) ||
    HOME_FOLDER_OF_PROGRAMS.test(inHome[0] ?? "") ||
    real
      .split(/[\\/]/u)
      .some((part) => STARTS_ALONE.test(part) || (part.startsWith(".") && part.length > 1))
  );
}

function isFolder(place: string): boolean {
  return statSync(place, { throwIfNoEntry: false })?.isDirectory() === true;
}

function realFolder(folder: string): string {
  try {
    return realExistingPrefix(path.resolve(folder)) ?? folder;
  } catch {
    return folder;
  }
}
