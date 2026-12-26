import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { lookupSpelling, normalizePathForContainment } from "@omega/core";
import { regExpExec, regExpReplace, regExpTest } from "../own-fields.js";
import { tellRepositoryOnDisk } from "./repository-on-disk.js";

/**
 * Where `target` lies on another computer, by its name or by a link on its way that leads there; undefined when all of it is
 * here. A link is read and not followed: Windows signs in there with the person's name as soon as somebody asks about a path
 * behind it, and nobody has said yes yet. `opened`: folders the person opened, whose shares are in use.
 */
export function placeElsewhere(target: string, opened: readonly string[] = []): string | undefined {
  if (process.platform !== "win32") return undefined; // there every path is on this computer
  const now = performance.now();
  const key = [target, ...opened].join("\0");
  const known = recent.get(key);
  if (known !== undefined && now < known.until) return known.place;
  if (recent.size >= 1_000) recent.clear();
  const place = lookForPlace(target, opened);
  recent.set(key, { place, until: now + RECENT_MS });
  return place;
}

/** So long an answer counts: one line can name the same path thousands of times. */
const RECENT_MS = 100;
const recent = new Map<string, { readonly place: string | undefined; readonly until: number }>();

function lookForPlace(target: string, opened: readonly string[]): string | undefined {
  const placeOf = (one: string): string | undefined => {
    const place = normalizePathForContainment(one, "win32", opened);
    return lookupSpelling(place, opened) === undefined ? place : undefined;
  };
  if (lookupSpelling(target, opened) === undefined) return placeOf(target);
  let at = path.parse(target).root;
  const names = target.slice(at.length).split(/[\\/]+/);
  for (let count = 0; count < names.length; count += 1) {
    at = path.join(at, names[count]!);
    const kind = kindOf(at);
    if (kind === "none") return undefined; // nothing lies below it either
    const place = kind === "link" ? placeOf(at) : undefined;
    if (place !== undefined) return path.join(place, ...names.slice(count + 1));
  }
  return undefined;
}

/** What Windows adds to the name of a program when it looks for one. */
const ENDINGS = ["", ".cmd", ".exe", ".bat", ".com"];

/**
 * Where the program that `named` starts in `folder` lies on another computer. Undefined when it is here, or on the share that
 * `folder` itself lies on, and for a bare name, which the shell looks up in `PATH`.
 */
export function programElsewhere(named: string, folder: string): string | undefined {
  if (process.platform !== "win32" || !regExpTest(/[\\/]/, named)) return undefined;
  // Git Bash names the folder of a drive `/c`.
  const file = path.resolve(folder, regExpReplace(named, /^\/([a-z])(?=\/)/i, "$1:"));
  const there = placeElsewhere(path.dirname(file), [folder]);
  if (there !== undefined) return path.join(there, path.basename(file));
  const link = ENDINGS.map((ending) => file + ending).find((each) => kindOf(each) === "link");
  return link === undefined ? undefined : placeElsewhere(link, [folder]);
}

const GOES_TO =
  /(?<![^\s;&|({])(?:cd|chdir|pushd)\s+(?:--\s+|\/d\s+)?("[^"]*"|'[^']*'|[^\s;&|)}]+)/gi;
/** The folders that a line goes to with `cd`, from `start`: what `cat notes/x` means in `cd web && cat notes/x`. */
export function foldersOfLine(line: string, start: string): readonly string[] {
  const folders = new Set<string>();
  let last = start;
  for (const [, word = ""] of line.matchAll(GOES_TO)) {
    const named = regExpReplace(word, /^["']|["']$/g, "");
    folders.add(path.resolve(start, named));
    last = path.resolve(last, named);
    folders.add(last);
  }
  folders.delete(start);
  return [...folders];
}

/** What has this name, itself and not what a link there leads to. */
function kindOf(place: string): "link" | "none" | "other" {
  try {
    const found = lstatSync(place, { throwIfNoEntry: false });
    return found === undefined ? "none" : found.isSymbolicLink() ? "link" : "other";
  } catch {
    return "other";
  }
}

/** What git reads to say where a repository is and which branch is in use. Each can be a link. */
const READ_FIRST =
  "HEAD commondir config config.worktree objects packed-refs refs refs/heads".split(" ");

/**
 * The repository around `folder` as its files say it, for the places where Omega asks git before the person has trusted the
 * folder. Undefined where git can be asked: that is everywhere but on Windows, and there wherever nothing in the repository
 * could lead git to another computer. A setting can include other files, so git is not asked about one that does.
 */
export function repositoryByText(
  folder: string,
): { readonly top?: string; readonly branch?: string } | undefined {
  if (process.platform !== "win32") return undefined;
  const isAway = (place: string): boolean => placeElsewhere(place, [folder]) !== undefined;
  let top = path.resolve(folder);
  while (!isAway(path.join(top, ".git")) && !isThere(path.join(top, ".git"))) {
    if (path.dirname(top) === top) return undefined;
    top = path.dirname(top);
  }
  const git = path.join(top, ".git");
  if (isAway(git)) return {};
  const named = regExpExec(/^gitdir:\s*(.*)$/m, textOf(git))?.[1]?.trim();
  const own = path.resolve(top, named ?? ".git");
  if (isAway(own) || isAway(path.join(own, "commondir"))) return { top };
  const common = path.resolve(own, textOf(path.join(own, "commondir")).trim() || ".");
  const parts = [own, common].flatMap((dir) => READ_FIRST.map((name) => path.join(dir, name)));
  if (isAway(common) || parts.some(isAway)) return { top };
  const head = textOf(path.join(own, "HEAD")).trim();
  const ref = regExpExec(/^ref:\s*(\S+)$/, head)?.[1];
  const settings = [path.join(common, "config"), path.join(own, "config.worktree")].map(textOf);
  const isPlain = !settings.some((text) => regExpTest(/\[\s*include|^\s*worktree\s*=/im, text));
  if (isPlain && (ref === undefined || !isAway(path.join(common, ref)))) return undefined;
  const branch =
    ref !== undefined
      ? regExpExec(/^refs\/heads\/(.+)$/, ref)?.[1]
      : head === ""
        ? undefined
        : `detached@${head.slice(0, 7)}`;
  return { top, ...(branch === undefined ? {} : { branch }) };
}

const isThere = (place: string): boolean => kindOf(place) !== "none";
function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return ""; // not there, or a folder
  }
}

tellRepositoryOnDisk(repositoryByText);
