/**
 * @module git-store
 *
 * Where git keeps the repository of a folder: in its `.git` folder, or in the one that a `.git` file names, as in a linked
 * worktree, in a submodule and after `git init --separate-git-dir`. Read from the files themselves; git is not started.
 */
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { isOnThisComputer } from "./disk-paths.js";

export interface GitStore {
  /** What belongs to this folder alone: `HEAD`, the index, a merge that is not finished. */
  readonly own: string;
  /** What all folders of the repository have in common: the settings, the branches, the objects, the hooks. */
  readonly common: string;
  /** The repository lies elsewhere, and `.git` is no folder here. */
  readonly isApart: boolean;
  /** Its way back leads to this folder. Else git would change the repository of another one from here. */
  readonly isOurs: boolean;
  /** It has no way back at all: only the file `.git` says that it belongs to this folder. */
  readonly isOnlyNamed: boolean;
  /** It holds no files of this folder, only the worktrees below it do: `git clone --bare` with a `.git` file beside it. */
  readonly isBare: boolean;
}

/** Whether a path, and every link on the way, stays on this computer. */
type IsHere = (target: string) => boolean;

/** The repository of the folder `root`. Undefined when there is none, or when it lies on another computer: nothing is read there. */
export function storeOf(root: string, isHere: IsHere = isOnThisComputer): GitStore | undefined {
  const name = path.join(root, ".git");
  if (!isHere(name)) return undefined;
  const found = lstatSync(name, { throwIfNoEntry: false });
  if (found === undefined) return undefined;
  const here = { own: name, common: name, isOnlyNamed: false, isBare: false };
  if (found.isDirectory()) {
    // Git follows such a file in here too, and nothing leads back from there.
    const shared = path.join(name, "commondir");
    if (!isHere(shared)) return undefined;
    const link = withoutEnd(textOf(shared, isHere));
    if (link === "") return { ...here, isApart: false, isOurs: true };
    if (isUnclear(link)) return undefined;
    const common = path.resolve(name, link);
    return isHere(common) ? { ...here, common, isApart: false, isOurs: false } : undefined;
  }
  const elsewhere = { ...here, isApart: true, isOurs: false };
  const to = found.isFile()
    ? /^gitdir: ([^\n]+?)[\r\n]*$/.exec(textOf(name, isHere))?.[1]
    : undefined;
  if (to === undefined) return elsewhere;
  if (isUnclear(to)) return undefined;
  const own = path.resolve(root, to);
  const shared = path.join(own, "commondir");
  if (!isHere(own) || !isHere(shared)) return undefined;
  const link = withoutEnd(textOf(shared, isHere));
  if (isUnclear(link)) return undefined;
  const common = link === "" ? own : path.resolve(own, link);
  if (!isHere(common)) return undefined;
  const settings = textOf(path.join(own, "config"), isHere);
  const isBare =
    link === "" && saysBare(settings, textOf(path.join(own, "config.worktree"), isHere));
  const back = link === "" ? wayBack(own, root, isHere) : isWorktreeOf(common, own, root, isHere);
  const isOurs = back !== false && !isBare;
  return { own, common, isApart: true, isOurs, isOnlyNamed: back === undefined, isBare };
}

/** A linked worktree: its `gitdir` file leads here, and it lies among the worktrees of the repository that it names. */
function isWorktreeOf(common: string, own: string, root: string, isHere: IsHere): boolean {
  const back = textOf(path.join(own, "gitdir"), isHere).trim();
  if (back === "" || !isSame(path.resolve(own, back), path.join(root, ".git"), isHere))
    return false;
  const all = path.dirname(realpathSync(own));
  return path.basename(all) === "worktrees" && isSame(path.dirname(all), common, isHere);
}
const YES = /^(?:true|yes|on|1)$/i;
/** A row of a settings file that can be read in one way only: a section by itself, or a name and its value to the end of the row. */
const PLAIN_ROW =
  /^\s*(?:$|[#;]|\[[\w.-]+(?:\s+"[^"\\[\]]*")?\]\s*$|[a-z][a-z0-9-]*\s*(?:$|=\s*$|=.*[^\\]$))/i;
/**
 * Whether the settings say `bare`, and nothing in them could give the repository files of its own after all: no other folder, no
 * other file, no row that git could read another way. `more`: the settings for its own folder alone, which git reads behind them.
 */
function saysBare(settings: string, more: string): boolean {
  const isPlain = (text: string): boolean =>
    coreSetting(text, "worktree") === undefined &&
    text.split(/\r?\n/).every((row) => PLAIN_ROW.test(row) && !/^\s*\[include/i.test(row));
  const isSaid = YES.test(coreSetting(settings, "bare") ?? "");
  return (
    isSaid && YES.test(coreSetting(more, "bare") ?? "yes") && isPlain(settings) && isPlain(more)
  );
}
/** What `[core]` says in the text of a settings file: the last value counts, as for git. */
function coreSetting(settings: string, name: string): string | undefined {
  let section = "";
  let value: string | undefined;
  for (const row of settings.split(/\r?\n/)) {
    const [, header, rest = row] = /^\s*\[\s*([^\]]*?)\s*\](.*)$/.exec(row) ?? [];
    if (header !== undefined) section = header.toLowerCase();
    const [, key, sign, text = ""] = /^\s*([a-z][a-z0-9-]*)\s*(=?)\s*(.*?)\s*$/i.exec(rest) ?? [];
    if (section !== "core" || key?.toLowerCase() !== name) continue;
    value = sign === "" ? "true" : text.replace(/^"(.*)"$/, "$1");
  }
  return value;
}
/** A submodule has the setting `core.worktree`. A store by itself has none: undefined, unless it is the one of another folder. */
function wayBack(own: string, root: string, isHere: IsHere): boolean | undefined {
  const settings = textOf(path.join(own, "config"), isHere);
  if (settings === "") return false;
  const folder = coreSetting(settings, "worktree");
  if (folder !== undefined) return isSame(path.resolve(own, folder), root, isHere);
  return path.basename(own) === ".git" ? false : undefined;
}
/** Whether both are the same file or folder on the disk, however they are written: `c:` and `C:`, a short name, other capitals. */
export function isSame(one: string, other: string, isHere: IsHere = isOnThisComputer): boolean {
  if (!isHere(one) || !isHere(other)) return false;
  try {
    if (realpathSync.native(one) === realpathSync.native(other)) return true;
    const [first, second] = [one, other].map((place) => statSync(place, { bigint: true }));
    return first!.ino !== 0n && first!.ino === second!.ino && first!.dev === second!.dev;
  } catch {
    return false;
  }
}
/**
 * Bytes that are no UTF-8, for which git on Windows takes other signs, or a NUL, where git stops reading: nobody can say here which
 * folder is meant.
 */
const isUnclear = (text: string): boolean =>
  process.platform === "win32" && /[\0\uFFFD]/.test(text);
/** Git takes nothing else away, so a blank there belongs to the name. */
const withoutEnd = (text: string): string => text.replace(/[\r\n]+$/, "");
/** The text of a small file, and none for one that is not there. `UNREAD` for anything else: it stands for no way and no setting. */
function textOf(file: string, isHere: IsHere): string {
  if (!isHere(file)) return UNREAD;
  try {
    const found = statSync(file);
    return !found.isFile() || found.size > 1_000_000 ? UNREAD : readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : UNREAD;
  }
}
const UNREAD = "?";
