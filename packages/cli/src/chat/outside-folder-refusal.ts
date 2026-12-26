import { lstatSync, readlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  isPathInsideRoot,
  LocalSandbox,
  lookupSpelling,
  type ToolApprovalRequest,
} from "@omega/core";
import { ownField } from "../own-fields.js";
import { realExistingPrefix } from "./approval-write-scope.js";
import { HOLDS_SECRETS } from "./looking-commands.js";
import { LIES_OUTSIDE, ONE_FOLDER_ONLY } from "./own-folder-refusal.js";
import { ReadRootSandbox } from "./read-root-sandbox.js";
import { chatForbiddenPaths } from "./sandbox-policy.js";
import { hasHiddenApprovalText } from "./terminal-text-sanitizer.js";

/** The arguments of Omega's own file tools that name a file they change. */
export const FILES_OF: Readonly<Record<string, readonly string[]>> = {
  file_write: ["path"],
  edit_file: ["path"],
  file_delete: ["path"],
  file_move: ["from", "to"],
};

/**
 * The refusal of a change to a file that lies neither in the open folder nor in a folder added with `/add-dir --write`.
 * The file tools refuse it whatever anybody answers. The gate says this sentence, unless a person can say yes to exactly
 * this file (outside-file-yes.ts). Undefined when the tools take the place, or when nothing is known about it.
 */
export function outsideFolderRefusal(
  request: ToolApprovalRequest,
  tool: string | undefined,
  sandbox: LocalSandbox,
  /** An agent in the background asks: it works in the open folder or in a copy of it, and has no `/add-dir` of its own. */
  inBackground = false,
): string | undefined {
  const isChat = sandbox instanceof ReadRootSandbox;
  if (tool === undefined || !(isChat || (inBackground && sandbox instanceof LocalSandbox)))
    return undefined;
  const openFolder = isChat ? sandbox.primaryRoot : sandbox.root;
  const roots = isChat ? sandbox.fileToolWriteRoots() : [openFolder];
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
      // Inside the folder the tool says what is wrong. Outside no yes can help, wherever the link was meant to lead.
      return isChat && !roots.some((root) => isPathInsideRoot(root, file))
        ? `${namedAs(file, file)}${LIES_OUTSIDE}${openFolder}), so this cannot work there and Omega did not ask. It is a link that leads nowhere, or one that cannot be read.`
        : undefined;
    }
    files.push({ file, real });
    if (roots.some((root) => opens(root, file, real))) continue;
    const isOpenByItsRealPath = roots.some((root) => isPathInsideRoot(realFolder(root), real));
    if (inBackground && !isOpenByItsRealPath)
      return `${namedAs(file, real)}${LIES_OUTSIDE}${openFolder}), so an agent in the background cannot change it and Omega did not ask.`;
    const helps = isOpenByItsRealPath
      ? "Omega can change it there under its real path."
      : canBeShown(file) && canBeShown(real) && lookupSpelling(real, roots) !== undefined
        ? whatHelps(real, openFolder)
        : BY_HAND; // no command for a file that the person cannot see here, or that is not here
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
  return `${ONE_FOLDER_ONLY}, and ${two} lie in two, so Omega did not ask. A text file it can write anew and then delete the old one; any other file you move yourself, or open Omega in a folder that holds both.`;
}

const BY_HAND = "If you want it changed, change it yourself.";

/**
 * Whether a path names another computer or goes through a link that leads to one, by the text of the path and of its links:
 * a path on another computer is not looked at before a yes. `opened`: folders the person opened, whose shares are in use.
 */
export function isOnAnotherComputer(file: string, opened: readonly string[]): boolean {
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
export const canBeShown = (place: string): boolean =>
  place.length <= SHOWN_CHARS &&
  !/["\p{C}\p{Zl}\p{Zp}]/u.test(place) &&
  !hasHiddenApprovalText([place]);

/** Two spellings of one path without a link between them: macOS and Windows find a name also by other capital letters. */
export function isSameName(one: string, other: string): boolean {
  if (one === other) return true;
  if (process.platform !== "win32" && process.platform !== "darwin") return false;
  const plain = (name: string): string => name.normalize("NFC").toLowerCase();
  return plain(one) === plain(other);
}

/** The file, and where a link on the way leads. */
export function namedAs(file: string, real: string): string {
  if (!canBeShown(file) || !canBeShown(real))
    return "A file whose name is too long or has unusual characters";
  return isSameName(file, real) ? `"${real}"` : `"${file}" leads to "${real}" and`;
}

/**
 * `/add-dir --write` opens a whole folder for every later change in this chat, and the model chose the path. So it is
 * named only for an ordinary folder, by its real place, and elsewhere the person changes the file by hand.
 */
export function whatHelps(real: string, openFolder: string): string {
  let folder = path.dirname(real);
  while (!isFolder(folder) && folder !== path.dirname(folder)) folder = path.dirname(folder);
  if (folder === realFolder(homedir()) || TOP_FOLDER.test(folder) || isChangedByHand(real))
    return BY_HAND;
  if (isPathInsideRoot(folder, realFolder(openFolder)) || !canBeShown(folder))
    return "To work on it, open Omega in its folder.";
  return `To allow changes in that folder for this chat, type /add-dir --write ${folder}. Or open Omega there.`;
}

/** `/var/folders` holds the temporary folders of macOS. */
const SYSTEM_FOLDER =
  /^(?:\/(?:private\/)?(?:etc|usr|bin|sbin|lib\w*|boot|dev|proc|sys|run(?!\/media\/)|nix|snap|var(?!\/folders\/)|root|opt|System|Library|Applications)(?:\/|$)|(?:[a-z]:[\\/]|\/mnt\/[a-z]\/)(?:Windows|Program Files|ProgramData)\b)/iu;
/** Whole disks, and the folders that hold the home folders or are one. */
const TOP_FOLDER =
  /^(?:\/|\/(?:Volumes|mnt|home|Users)(?:\/[^/]+)?|\/media(?:\/[^/]+){0,2}|[a-z]:[\\/]?|[a-z]:[\\/]Users(?:[\\/][^\\/]+)?)$/iu;
/** Where the home folder of a person lies, and that person's name. Some of these places are system folders otherwise. */
const HOME_OF =
  /^(?:\/(?:var\/|usr\/)?home\/([^/]+)|\/Users\/([^/]+)|\/(root)|[a-z]:[\\/]Users[\\/]([^\\/]+))(?=[\\/]|$)/iu;
/** What a person keeps programs and settings in, in the home folder. */
const HOME_FOLDER_OF_PROGRAMS = /^(?:Library|Applications|bin)$/iu;
/** Folders of settings, of keys, and those whose files start by themselves. */
const CLOSED_FOLDER =
  /^(?:AppData|Startup|StartupItems|LaunchAgents|LaunchDaemons|WindowsPowerShell|secrets)$/iu;

/** Whether a yes to one file can be about the file `real`, which was named `file`. */
export function mayBeAskedAbout(file: string, real: string): boolean {
  const folder = path.dirname(real);
  const home = realFolder(homedir());
  return (
    isFolder(folder) &&
    canBeShown(file) &&
    canBeShown(real) &&
    (folder === home || !TOP_FOLDER.test(folder)) &&
    // `/dev/fd/3` and `/proc/self/cwd/a.txt` stand for files elsewhere.
    !(SYSTEM_FOLDER.test(file) && !inHomeOf(file, homedir())) &&
    !(process.platform === "win32" && ODD_ON_WINDOWS.test(file)) &&
    !isChangedByHand(real)
  );
}

/** Another computer, a hidden stream (`a.txt:b`), a short name (`PROGRA~1`), a name that Windows reads as another one. */
const ODD_ON_WINDOWS =
  /^[\\/]{2}|^.{2,}:|~\d|[. ](?:[\\/]|$)|(?:^|[\\/])(?:con|prn|aux|nul|com\d|lpt\d)(?:[.\\/]|$)/iu;

/**
 * One list for both questions: which files Omega never changes outside the open folder, whatever anybody answers, and for
 * which it names no command that would open their folder.
 */
export function isChangedByHand(real: string): boolean {
  const home = realFolder(homedir());
  const inHome = isPathInsideRoot(home, real) ? path.relative(home, real).split(path.sep) : [];
  const parts = real.split(/[\\/]/u);
  return (
    (SYSTEM_FOLDER.test(real) && !inHomeOf(real, home)) ||
    isOfAnotherPerson(real, home) ||
    HOME_FOLDER_OF_PROGRAMS.test(inHome[0] ?? "") ||
    parts.some(
      (part, at) =>
        CLOSED_FOLDER.test(part) ||
        (part.startsWith(".") && part.length > 1) ||
        /^_g?vimrc$/iu.test(part) || // .vimrc and .gvimrc as Windows has them
        (/^PowerShell$/iu.test(part) && /^Documents$/iu.test(parts[at - 1] ?? "")),
    ) ||
    HOLDS_SECRETS.test(parts.join("/")) ||
    chatForbiddenPaths().some(
      (place) => path.isAbsolute(place) && isPathInsideRoot(realFolder(place), real),
    ) ||
    startsPrograms(real, home)
  );
}

/** `home` is a place where home folders lie, and `place` lies in it. */
const inHomeOf = (place: string, home: string): boolean =>
  HOME_OF.exec(home)?.[0] === home && isPathInsideRoot(home, place);

function isOfAnotherPerson(real: string, home: string): boolean {
  const found = HOME_OF.exec(real);
  const name = found?.slice(1).find((one) => one !== undefined);
  return name !== undefined && !/^(?:Shared|Public)$/iu.test(name) && !isPathInsideRoot(home, real);
}

/** Programs are started from its folder (PATH). */
function startsPrograms(real: string, home: string): boolean {
  return (process.env["PATH"] ?? "").split(path.delimiter).some((entry) => {
    if (!path.isAbsolute(entry)) return false;
    const folder = realFolder(entry);
    return isPathInsideRoot(folder, real) && !isPathInsideRoot(folder, home);
  });
}

function isFolder(place: string): boolean {
  return statSync(place, { throwIfNoEntry: false })?.isDirectory() === true;
}

export function realFolder(folder: string): string {
  try {
    return realExistingPrefix(path.resolve(folder)) ?? folder;
  } catch {
    return folder;
  }
}
